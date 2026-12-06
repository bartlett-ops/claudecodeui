import { autoResumesDb, sessionsDb } from '@/modules/database/index.js';
import type { AutoResumeRow } from '@/modules/database/index.js';
import { claudeSettingsAutoContinueService } from '@/modules/providers/index.js';
import { chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { ChatUsageLimitHit } from '@/shared/types.js';

/** Wait after the reported reset, so the resume does not land before the limit has actually lifted. */
const RESUME_SLACK_MS = 5_000;
/** Longest real limit window (7 days) plus an hour; a reset later than this is not trusted. */
const MAX_RESUME_AHEAD_MS = 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;
/** Consecutive attempts allowed before giving up. */
const MAX_ATTEMPTS = 3;
/** How long a due resume may wait for a busy session before giving up. */
const MAX_BUSY_WAIT_MS = 60 * 60 * 1000;
/** How long a resumed run may stay silent before it is treated as not having responded. */
const NO_RESPONSE_TIMEOUT_MS = 120_000;
/** Sent first, so the resumed session does not start near its context limit. */
const COMPACT_MESSAGE = '/compact';
/** Pause between the compaction ending and `continue` being sent. */
const CONTINUE_DELAY_MS = 5_000;
const RESUME_MESSAGE = 'continue';

/**
 * Hit recordings still in progress, per session. A resumed run that hits the
 * limit again reports it while the run is going, but recording it awaits a
 * settings-file read, so it can still be in flight when the run settles. The
 * attempt waits for these before it decides the outcome; otherwise it would
 * mark its row done and the new hit would restart the attempt count at one.
 */
const hitsInFlight = new Map<string, Set<Promise<unknown>>>();

function trackHit<T>(sessionId: string, recording: Promise<T>): Promise<T> {
  let pending = hitsInFlight.get(sessionId);
  if (!pending) {
    pending = new Set();
    hitsInFlight.set(sessionId, pending);
  }
  const tracked: Promise<unknown> = recording.catch(() => undefined);
  pending.add(tracked);
  void tracked.finally(() => {
    pending.delete(tracked);
    if (pending.size === 0 && hitsInFlight.get(sessionId) === pending) {
      hitsInFlight.delete(sessionId);
    }
  });
  return recording;
}

async function settleHitsInFlight(sessionId: string): Promise<void> {
  const pending = hitsInFlight.get(sessionId);
  if (pending) {
    await Promise.all(pending);
  }
}

function readOptions(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether the session has to keep waiting. Deliberately the same one-line check
 * as the scheduled-messages dispatcher's `isSessionBusy`: importing that helper
 * would create a module cycle, because the dispatcher calls this module's pass.
 * Background work counts as busy because a new turn would stop it.
 */
function isSessionBusy(sessionId: string, runtime: ProviderRuntimeGateway): boolean {
  return chatRunRegistry.isProcessing(sessionId) || runtime.hasBackgroundWork(sessionId);
}

async function recordHit(hit: ChatUsageLimitHit, now: Date): Promise<AutoResumeRow | null> {
  const setting = await claudeSettingsAutoContinueService.read();
  if (!setting.enabled || typeof hit.userId !== 'number') {
    return null;
  }
  if (!sessionsDb.getSessionById(hit.sessionId)) {
    return null;
  }

  // Everything below is synchronous, so no other hit or attempt for this
  // session can change its live row between the read and the replace.
  const base = { userId: hit.userId, sessionId: hit.sessionId, options: hit.options };
  if (hit.resetsAtMs === null) {
    return autoResumesDb.replaceActive({
      ...base,
      resumeAt: now,
      attempts: 0,
      failureReason: 'The limit was hit but its reset time was not reported.',
    });
  }

  // A hit while an attempt is sending is that attempt failing on the limit
  // again; any other hit (a user turn, or a pending resume not yet sent)
  // starts the count over.
  const active = autoResumesDb.getActiveForSession(hit.sessionId);
  const attempts = active?.status === 'sending' ? active.attempts + 1 : 1;
  if (attempts > MAX_ATTEMPTS) {
    return autoResumesDb.replaceActive({
      ...base,
      resumeAt: now,
      attempts: MAX_ATTEMPTS,
      failureReason: `Gave up after ${MAX_ATTEMPTS} attempts; the limit was hit again.`,
    });
  }

  const resumeAtMs = hit.resetsAtMs + RESUME_SLACK_MS;
  if (resumeAtMs > now.getTime() + MAX_RESUME_AHEAD_MS) {
    // Recorded at `now`: the reported time may not even be a valid date.
    return autoResumesDb.replaceActive({
      ...base,
      resumeAt: now,
      attempts,
      failureReason: 'The reset time is too far away.',
    });
  }

  return autoResumesDb.replaceActive({ ...base, resumeAt: new Date(resumeAtMs), attempts });
}

/**
 * Records a usage-limit stop as a pending resume, or as a failed one when it
 * cannot be scheduled. Returns `null` when nothing is recorded (auto-continue
 * off, no numeric user, unknown session).
 *
 * Consumer: this module's `initializeAutoResume` (the registry's usage-limit
 * handler); exported for the module's tests.
 */
export function recordUsageLimitHit(hit: ChatUsageLimitHit, now: Date = new Date()): Promise<AutoResumeRow | null> {
  return trackHit(hit.sessionId, recordHit(hit, now));
}

type ResumeTurnOutcome = {
  /** Whether the turn reached the provider at all. */
  started: boolean;
  /** Why the turn failed, or `null` when it completed cleanly. */
  failure: string | null;
  /** The run stayed silent and was aborted by the watchdog. */
  noResponse: boolean;
};

/**
 * Sends one message of a resume to the session and waits for its run to end,
 * aborting it if it stays silent for `NO_RESPONSE_TIMEOUT_MS`.
 */
async function sendResumeTurn(
  row: AutoResumeRow,
  content: string,
  runtime: ProviderRuntimeGateway,
): Promise<ResumeTurnOutcome> {
  const sessionId = row.session_id;
  let noResponse = false;

  // Armed before the send: the run is registered synchronously inside it, and
  // the send only settles once the run has ended.
  const timer = setTimeout(() => {
    const run = chatRunRegistry.getRun(sessionId);
    if (!run || run.status !== 'running' || run.lastSeq !== 0) {
      return;
    }
    noResponse = true;
    void runtime.abort(run.provider, sessionId)
      .then((aborted) => {
        // Same as `chat.abort`: emit the terminal `complete` on the run's
        // behalf so watching clients see it end.
        chatRunRegistry.completeRunIfCurrent(run, { exitCode: aborted ? 0 : 1, aborted: true });
      })
      .catch((error: unknown) => {
        console.error('[AutoResume] Abort of a silent resume failed', { sessionId, error: errorMessage(error) });
      });
  }, NO_RESPONSE_TIMEOUT_MS);
  timer.unref?.();

  try {
    const turn = runDetachedChatTurn(
      {
        sessionId,
        userId: row.user_id,
        content,
        options: readOptions(row.options),
        // Not user activity: must not cancel the resume it belongs to. No
        // interruptActiveRun — the dispatcher only gets here when idle.
        origin: 'auto-resume',
      },
      { runtime },
    );
    // Without interruptActiveRun the run is registered synchronously inside
    // the call, so when the turn started this is the resume's own run. Held
    // here because the registry may evict or replace it once the turn ends.
    const run = chatRunRegistry.getRun(sessionId);
    const result = await turn;
    // A runtime reports a failed turn as an `error` message and resolves.
    return {
      started: result.started,
      failure: result.started
        ? result.error ?? run?.writer.getEmittedError() ?? null
        : result.error ?? 'The session was unavailable when this was due.',
      noResponse,
    };
  } catch (error) {
    return { started: false, failure: errorMessage(error), noResponse };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the claimed row is still this attempt's to resolve. A row that was
 * replaced (a new limit hit) or otherwise resolved meanwhile is left alone.
 */
function isStillSending(row: AutoResumeRow): boolean {
  const current = autoResumesDb.getLatestForSession(row.session_id);
  return current?.id === row.id && current.status === 'sending';
}

/**
 * Resumes a claimed (`sending`) row: sends `/compact` so the session restarts
 * with a small context, waits `continueDelayMs`, then sends `continue`, and
 * records the outcome. A compaction that fails for any reason other than a new
 * limit hit or silence does not stop the `continue`: picking the work back up is
 * the point, compacting only helps it.
 *
 * Consumer: this module's `dispatchDueAutoResumes`; exported so tests can drive
 * one attempt and await it (and shorten the delay).
 */
export async function attemptResume(
  row: AutoResumeRow,
  runtime: ProviderRuntimeGateway,
  continueDelayMs: number = CONTINUE_DELAY_MS,
): Promise<void> {
  const sessionId = row.session_id;

  const compact = await sendResumeTurn(row, COMPACT_MESSAGE, runtime);
  // A new limit hit reported by the compaction may still be being recorded.
  await settleHitsInFlight(sessionId);
  if (!isStillSending(row)) {
    return;
  }
  if (!compact.started) {
    autoResumesDb.markFailed(row.id, compact.failure ?? 'The session was unavailable when this was due.');
    return;
  }
  if (compact.noResponse) {
    autoResumesDb.markFailed(row.id, 'No response while compacting.');
    return;
  }
  if (compact.failure) {
    console.warn('[AutoResume] Compacting before the resume failed; continuing anyway', {
      sessionId,
      error: compact.failure,
    });
  }

  // Gives the compaction time to settle before the next turn is queued.
  await new Promise<void>((resolve) => { setTimeout(resolve, continueDelayMs); });

  // No await between these checks and the writes below them.
  if (!isStillSending(row)) {
    return;
  }
  if (isSessionBusy(sessionId, runtime)) {
    // The user started their own turn during the pause: they have taken over,
    // and the compaction already happened.
    autoResumesDb.markDone(row.id);
    return;
  }

  const resume = await sendResumeTurn(row, RESUME_MESSAGE, runtime);
  await settleHitsInFlight(sessionId);
  if (!isStillSending(row)) {
    return;
  }
  if (resume.noResponse) {
    autoResumesDb.markFailed(row.id, 'No response after resuming.');
  } else if (resume.failure) {
    autoResumesDb.markFailed(row.id, resume.failure);
  } else {
    autoResumesDb.markDone(row.id);
  }
}

/**
 * Starts every due resume whose session is idle. A busy session is re-checked
 * on the next pass, and given up on after an hour. Returns the number started;
 * the attempts themselves are not awaited.
 *
 * Consumer: the scheduled-messages dispatcher, which runs this on its poll so
 * there is one timer for both.
 */
export async function dispatchDueAutoResumes(runtime: ProviderRuntimeGateway, now: Date = new Date()): Promise<number> {
  let started = 0;
  const due = autoResumesDb.listDue(now);
  if (due.length === 0) {
    return 0;
  }

  // Re-checked when resumes come due: the user may have switched auto-continue
  // off (outside this app) since the hit was recorded.
  const setting = await claudeSettingsAutoContinueService.read();
  if (!setting.enabled) {
    for (const row of due) {
      autoResumesDb.cancelPendingForSession(row.session_id);
    }
    return 0;
  }

  for (const row of due) {
    if (isSessionBusy(row.session_id, runtime)) {
      autoResumesDb.touchBusy(row.id, now);
      const busySince = row.busy_since ? new Date(row.busy_since).getTime() : now.getTime();
      if (now.getTime() - busySince > MAX_BUSY_WAIT_MS) {
        autoResumesDb.markFailed(row.id, 'The session stayed busy.');
      }
      continue;
    }

    // The claim is the guard against two attempts for one session.
    if (!autoResumesDb.claim(row.id)) {
      continue;
    }
    started += 1;
    void attemptResume(row, runtime).catch((error: unknown) => {
      console.error('[AutoResume] Resume attempt failed', { sessionId: row.session_id, error: errorMessage(error) });
    });
  }

  return started;
}

/**
 * Cancels the session's pending resume; one already sending is left to finish.
 * Returns the number cancelled.
 *
 * Consumer: exported for the module's tests.
 */
export function cancelPendingAutoResume(sessionId: string): number {
  return autoResumesDb.cancelPendingForSession(sessionId);
}

/**
 * Cancels every pending resume on the server. Returns the number cancelled.
 *
 * Consumer: the auto-resume routes, when the user switches auto-continue off.
 */
export function cancelAllPendingAutoResumes(): number {
  return autoResumesDb.cancelAllPending();
}

/**
 * Dismisses the session's auto-resume: cancels a pending resume and clears a
 * failed one so its notice goes away. Returns the number of rows changed.
 *
 * Consumer: the auto-resume routes, for the composer's cancel and dismiss
 * action; also this module's `initializeAutoResume` (the user-run observer: a
 * user's own message means they have moved on).
 */
export function dismissAutoResume(sessionId: string): number {
  return autoResumesDb.cancelPendingForSession(sessionId) + autoResumesDb.dismissFailedForSession(sessionId);
}

/**
 * What the session's composer shows: a pending resume (when it fires and how
 * many attempts it is), and the reason the latest one failed, if it did.
 *
 * Consumer: the auto-resume routes, for the composer's toggle and failure notice.
 */
export function getAutoResumeStatus(sessionId: string): {
  pending: { resumeAt: string; attempts: number } | null;
  failure: { reason: string } | null;
} {
  const active = autoResumesDb.getActiveForSession(sessionId);
  const latest = autoResumesDb.getLatestForSession(sessionId);
  return {
    pending: active?.status === 'pending' ? { resumeAt: active.resume_at, attempts: active.attempts } : null,
    failure: latest?.status === 'failed' ? { reason: latest.failure_reason ?? 'The resume failed.' } : null,
  };
}

/**
 * Recovers rows a previous process left sending, then connects the chat run
 * registry: usage-limit stops are recorded, and a user's own run cancels the
 * session's pending resume and dismisses a failed one. Needs the database to be initialized.
 *
 * Consumer: the server composition root (server/index.ts), at startup.
 */
export function initializeAutoResume(): void {
  autoResumesDb.failAllSending('The server restarted while resuming.');

  chatRunRegistry.setUsageLimitHandler((hit) => {
    void recordUsageLimitHit(hit).catch((error: unknown) => {
      console.error('[AutoResume] Recording a usage-limit stop failed', {
        sessionId: hit.sessionId,
        error: errorMessage(error),
      });
    });
  });
  chatRunRegistry.setUserRunObserver((sessionId) => {
    // The user continued by hand: a pending resume is moot and a failure
    // notice is stale.
    dismissAutoResume(sessionId);
  });
}
