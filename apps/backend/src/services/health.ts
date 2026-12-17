import fs from 'fs/promises';
import path from 'path';
import { sql } from 'drizzle-orm';
import { db } from '../db';
import { testSmbConnection } from './smb';
import { verifySmtpConnection } from './email';
import { testImapConnection } from './imap';
import { backupDir } from './backup';
import { readBackupStatus, type BackupStatus, type BackupWarning } from './backupCheck';
import { listJobs, type JobRun } from './jobStatus';
import { getUpdateStatus } from './update';

// Everything the admin needs to see at a glance whether Servio is healthy.
// Connections are tested live each time the page is opened.

export type HealthLevel = 'ok' | 'warning' | 'error' | 'disabled';

export interface HealthCheck {
  key: string;
  status: HealthLevel;
  // Untranslated detail, usually an error message from the other side
  message?: string | null;
  // Facts shown next to the check (version, size, dates…)
  info?: Record<string, string | number | boolean | null>;
  durationMs?: number;
}

export interface SystemStatus {
  checkedAt: string;
  overall: HealthLevel;
  checks: HealthCheck[];
  backup: BackupHealth;
  jobs: (JobRun & { status: HealthLevel })[];
  app: { version: string | null; uptimeSeconds: number; nodeVersion: string; memoryMb: number };
}

const CHECK_TIMEOUT_MS = 10_000;

async function timed(key: string, fn: () => Promise<Omit<HealthCheck, 'key' | 'durationMs'>>): Promise<HealthCheck> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`No answer within ${CHECK_TIMEOUT_MS / 1000} s`)), CHECK_TIMEOUT_MS);
    });
    const result = await Promise.race([fn(), timeout]);
    return { key, ...result, durationMs: Date.now() - started };
  } catch (err) {
    return { key, status: 'error', message: err instanceof Error ? err.message : String(err), durationMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

const fromTest = (r: { success: boolean; error?: string } | null): Omit<HealthCheck, 'key' | 'durationMs'> =>
  r === null ? { status: 'disabled' } : r.success ? { status: 'ok' } : { status: 'error', message: r.error ?? null };

// --- Backup ---

export interface BackupHealth {
  status: HealthLevel;
  // Translation keys of what is wrong, most serious first
  problems: string[];
  enabled: boolean;
  schedule: string | null;
  toNas: boolean;
  newestFile: string | null;
  newestAt: string | null;
  newestSize: number | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastNasCopyAt: string | null;
  lastNasError: string | null;
  checkOk: boolean | null;
  checkedFile: string | null;
  checkedAt: string | null;
  warnings: BackupWarning[];
  rowCounts: Record<string, number> | null;
}

// How old the newest backup may get before it is flagged: a day and a bit for a daily schedule,
// a week and a bit when the schedule only runs on certain days of the week or month
export function maxBackupAgeHours(schedule: string | null): number {
  const fields = (schedule ?? '').trim().split(/\s+/);
  if (fields.length < 5) return 26;
  const [, , dayOfMonth, month, dayOfWeek] = fields;
  if (dayOfMonth !== '*' || month !== '*') return 32 * 24 + 2;
  if (dayOfWeek !== '*') return 7 * 24 + 2;
  return 26;
}

export function evaluateBackupHealth(input: {
  enabled: boolean;
  schedule: string | null;
  toNas: boolean;
  status: BackupStatus;
  newest: { file: string; at: Date; size: number } | null;
  now: Date;
}): Pick<BackupHealth, 'status' | 'problems'> {
  const { status, newest, now } = input;
  const errors: string[] = [];
  const warnings: string[] = [];

  const lastFailed = !!status.lastError && (!status.lastSuccessAt || (status.lastAttemptAt ?? '') > status.lastSuccessAt);
  if (lastFailed) errors.push('health.backup.lastFailed');

  if (input.enabled) {
    if (!newest) errors.push('health.backup.none');
    else if ((now.getTime() - newest.at.getTime()) / 3_600_000 > maxBackupAgeHours(input.schedule)) errors.push('health.backup.tooOld');
  }

  // The check refers to the newest backup only when it was made for that file
  if (status.lastCheck && !status.lastCheck.ok && (!newest || status.lastCheck.file === newest.file)) {
    warnings.push('health.backup.checkFailed');
  }
  if (input.toNas && status.lastNasError) warnings.push('health.backup.nasFailed');
  if (!input.enabled) warnings.push('health.backup.disabled');

  return {
    status: errors.length > 0 ? 'error' : warnings.length > 0 ? 'warning' : 'ok',
    problems: [...errors, ...warnings],
  };
}

const BACKUP_NAME = /^backup_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})\.tar\.gz$/;

async function newestBackup(dir: string): Promise<{ file: string; at: Date; size: number } | null> {
  const files = (await fs.readdir(dir).catch(() => [] as string[])).filter((f) => BACKUP_NAME.test(f)).sort();
  const file = files.at(-1);
  if (!file) return null;
  const stat = await fs.stat(path.join(dir, file));
  // The name holds the server's local time; the file time is the real moment it was written
  return { file, at: stat.mtime, size: stat.size };
}

async function backupHealth(): Promise<BackupHealth> {
  const s = await db.query.settings.findFirst();
  const dir = await backupDir();
  const [status, newest] = await Promise.all([readBackupStatus(dir), newestBackup(dir)]);
  const enabled = !!s?.backupEnabled;
  const toNas = !!s?.backupToNas;
  const verdict = evaluateBackupHealth({ enabled, schedule: s?.backupSchedule ?? null, toNas, status, newest, now: new Date() });
  return {
    ...verdict,
    enabled,
    schedule: s?.backupSchedule ?? null,
    toNas,
    newestFile: newest?.file ?? null,
    newestAt: newest?.at.toISOString() ?? null,
    newestSize: newest?.size ?? null,
    lastAttemptAt: status.lastAttemptAt,
    lastSuccessAt: status.lastSuccessAt,
    lastError: status.lastError,
    lastNasCopyAt: status.lastNasCopyAt ?? null,
    lastNasError: status.lastNasError ?? null,
    checkOk: status.lastCheck?.ok ?? null,
    checkedFile: status.lastCheck?.file ?? null,
    checkedAt: status.lastCheck?.checkedAt ?? null,
    warnings: status.lastCheck?.warnings ?? [],
    rowCounts: status.lastCheck?.rowCounts ?? null,
  };
}

// --- Disk ---

export function evaluateDisk(freeBytes: number, totalBytes: number): HealthLevel {
  const GB = 1024 ** 3;
  const share = totalBytes > 0 ? freeBytes / totalBytes : 1;
  if (freeBytes < 1 * GB || share < 0.03) return 'error';
  if (freeBytes < 5 * GB || share < 0.10) return 'warning';
  return 'ok';
}

async function diskCheck(): Promise<Omit<HealthCheck, 'key' | 'durationMs'>> {
  const dir = await backupDir();
  await fs.mkdir(dir, { recursive: true });
  const st = await fs.statfs(dir);
  const free = st.bavail * st.bsize;
  const total = st.blocks * st.bsize;
  return { status: evaluateDisk(free, total), info: { path: dir, freeBytes: free, totalBytes: total } };
}

// --- Jobs ---

export function jobLevel(job: JobRun): HealthLevel {
  if (job.lastOk === false) return 'error';
  if (job.lastOk === null) return 'disabled';
  return 'ok';
}

// --- All ---

const rank: Record<HealthLevel, number> = { disabled: 0, ok: 1, warning: 2, error: 3 };
export const worst = (levels: HealthLevel[]): HealthLevel =>
  levels.reduce<HealthLevel>((w, l) => (rank[l] > rank[w] ? l : w), 'ok');

export async function getSystemStatus(): Promise<SystemStatus> {
  const { isProjectsExtensionEnabled } = await import('../extensions/projects');
  const pmEnabled = await isProjectsExtensionEnabled().catch(() => false);

  const checks = await Promise.all([
    timed('database', async () => {
      const [row] = (await db.execute(sql`select version() as version, pg_database_size(current_database())::bigint as size`)).rows as { version: string; size: string }[];
      return { status: 'ok', info: { version: row.version.split(' ').slice(0, 2).join(' '), sizeBytes: Number(row.size) } };
    }),
    timed('smtp', async () => fromTest(await verifySmtpConnection())),
    timed('imap', async () => fromTest(await testImapConnection())),
    timed('smb', async () => {
      const s = await db.query.settings.findFirst();
      if (!s?.smbHost) return { status: 'disabled' };
      return { ...fromTest(await testSmbConnection()), info: { host: s.smbHost, share: s.smbShare } };
    }),
    timed('kimai', async () => {
      if (!pmEnabled) return { status: 'disabled' };
      const { loadKimaiConnection, getKimaiVersion } = await import('../extensions/projects/kimai');
      const connection = await loadKimaiConnection();
      if (!connection) return { status: 'disabled' };
      const v = await getKimaiVersion(connection);
      return { status: 'ok', info: { url: connection.url, version: v.version } };
    }),
    timed('disk', diskCheck),
  ]);

  const backup = await backupHealth().catch((err): BackupHealth => ({
    status: 'error', problems: ['health.backup.unreadable'], enabled: false, schedule: null, toNas: false,
    newestFile: null, newestAt: null, newestSize: null, lastAttemptAt: null, lastSuccessAt: null,
    lastError: err instanceof Error ? err.message : String(err), lastNasCopyAt: null, lastNasError: null,
    checkOk: null, checkedFile: null, checkedAt: null, warnings: [], rowCounts: null,
  }));

  const jobs = listJobs()
    .filter((j) => pmEnabled || !j.name.startsWith('pm_'))
    .map((j) => ({ ...j, status: jobLevel(j) }));

  const update = getUpdateStatus();
  return {
    checkedAt: new Date().toISOString(),
    overall: worst([...checks.map((c) => c.status), backup.status, ...jobs.map((j) => j.status)]),
    checks,
    backup,
    jobs,
    app: {
      version: update.currentCommit ?? null,
      uptimeSeconds: Math.round(process.uptime()),
      nodeVersion: process.version,
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    },
  };
}
