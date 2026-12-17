import { EventEmitter } from 'events';

// Last run of every background job, for the system status page.
// Kept in memory: after a restart a job shows "not run yet" until its next run.

// Emits 'changed' when something the status indicator shows may have changed:
// a job starting to fail or recovering, a backup finishing
export const statusEvents = new EventEmitter();

export interface JobRun {
  name: string;
  // Cron expression of when it runs
  schedule: string;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  // Outcome of the last finished run; null before the first one
  lastOk: boolean | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  running: boolean;
}

const jobs = new Map<string, JobRun & { runFailed: boolean }>();

export function registerJob(name: string, schedule: string): void {
  const existing = jobs.get(name);
  if (existing) { existing.schedule = schedule; return; }
  jobs.set(name, {
    name, schedule,
    lastStartedAt: null, lastFinishedAt: null, lastDurationMs: null, lastOk: null,
    lastSuccessAt: null, lastError: null, lastErrorAt: null, running: false, runFailed: false,
  });
}

function job(name: string) {
  if (!jobs.has(name)) registerJob(name, '');
  return jobs.get(name)!;
}

// Runs fn and records the outcome; the error is rethrown so callers keep their own handling
export async function trackJob<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const j = job(name);
  const before = j.lastOk;
  const started = Date.now();
  j.running = true;
  j.runFailed = false;
  j.lastStartedAt = new Date(started).toISOString();
  try {
    const result = await fn();
    if (!j.runFailed) {
      j.lastOk = true;
      j.lastSuccessAt = new Date().toISOString();
    }
    return result;
  } catch (err) {
    fail(j, err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    j.running = false;
    j.lastFinishedAt = new Date().toISOString();
    j.lastDurationMs = Date.now() - started;
    if (j.lastOk !== before) statusEvents.emit('changed');
  }
}

function fail(j: JobRun & { runFailed: boolean }, message: string) {
  j.runFailed = true;
  j.lastOk = false;
  j.lastError = message;
  j.lastErrorAt = new Date().toISOString();
}

// For a job that handles a failure itself instead of throwing: marks the current run as failed
export function reportJobError(name: string, message: string): void {
  fail(job(name), message);
}

export function listJobs(): JobRun[] {
  return [...jobs.values()].map(({ runFailed: _, ...j }) => ({ ...j }));
}

export function resetJobsForTests(): void {
  jobs.clear();
}
