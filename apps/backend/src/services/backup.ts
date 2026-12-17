import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs/promises';
import cron from 'node-cron';
import { db } from '../db';
import { createAuditLog } from '../utils/audit';
import { notifySystem } from './notify';
import { saveToSmb, listSmbFiles, deleteFromSmb } from './smb';
import { checkBackup, describeWarning, readBackupStatus, writeBackupStatus, type BackupCheckResult } from './backupCheck';
import { registerJob, statusEvents, trackJob } from './jobStatus';

const execFileAsync = promisify(execFile);

const NAS_COPY_ATTEMPTS = 3;
const NAS_RETRY_DELAY_MS = 30000;

async function notifyBackupFailed(title: string, message: string): Promise<void> {
  try {
    await notifySystem({ type: 'backup_failed', title, message, entityType: null, entityId: null });
  } catch {}
}

export function localTimestamp(): string {
  const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const parts = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false, timeZone: tz,
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}_${get('hour')}-${get('minute')}-${get('second')}`;
}

interface BackupRetention {
  keepRecent: number;
  keepMonthly: number;
}

// Keep the N most recent backups, plus one per calendar month for the M months before that.
// Returns the file names that fall outside the policy.
export function selectExpiredBackups(files: string[], { keepRecent, keepMonthly }: BackupRetention): string[] {
  const backups = files
    .filter(f => f.startsWith('backup_') && f.endsWith('.tar.gz'))
    .map(f => {
      const m = f.match(/^backup_(\d{4}-\d{2}-\d{2})_/);
      return m ? { file: f, date: new Date(m[1]) } : null;
    })
    .filter((b): b is { file: string; date: Date } => b !== null && !isNaN(b.date.getTime()))
    .sort((a, b) => b.file.localeCompare(a.file)); // newest first — the name's timestamp also orders backups within a day

  const keep = new Set<string>();

  // Always keep the N most recent
  backups.slice(0, keepRecent).forEach(b => keep.add(b.file));

  // For older ones keep one per calendar month (up to keepMonthly months)
  const seenMonths = new Set<string>();
  for (const b of backups.slice(keepRecent)) {
    const month = `${b.date.getFullYear()}-${String(b.date.getMonth() + 1).padStart(2, '0')}`;
    if (!seenMonths.has(month) && seenMonths.size < keepMonthly) {
      seenMonths.add(month);
      keep.add(b.file);
    }
  }

  return backups.filter(b => !keep.has(b.file)).map(b => b.file);
}

async function applyRetentionPolicy(backupPath: string, retention: BackupRetention): Promise<void> {
  const files = await fs.readdir(backupPath).catch(() => [] as string[]);
  for (const file of selectExpiredBackups(files, retention)) {
    await fs.unlink(path.join(backupPath, file)).catch(() => {});
    console.log('[backup] Retention: deleted', file);
  }
}

async function applyNasRetentionPolicy(nasDir: string, retention: BackupRetention): Promise<void> {
  const files = await listSmbFiles(nasDir, 'backup_*.tar.gz');
  for (const file of selectExpiredBackups(files, retention)) {
    try {
      await deleteFromSmb(`${nasDir}/${file}`);
      console.log('[backup] NAS retention: deleted', file);
    } catch (err) {
      console.error('[backup] NAS retention: failed to delete', file, err);
    }
  }
}

export async function backupDir(): Promise<string> {
  const s = await db.query.settings.findFirst();
  return path.resolve(s?.backupPath ?? './backups');
}

// Every backup, scheduled or manual, records its outcome for the system status page
export async function createBackup(): Promise<string> {
  const backupPath = await backupDir();
  const attemptAt = new Date().toISOString();
  try {
    const file = await runBackup();
    await writeBackupStatus(backupPath, { lastAttemptAt: attemptAt, lastSuccessAt: new Date().toISOString(), lastError: null }).catch(() => {});
    return file;
  } catch (err) {
    await writeBackupStatus(backupPath, { lastAttemptAt: attemptAt, lastError: err instanceof Error ? err.message : String(err) }).catch(() => {});
    throw err;
  } finally {
    statusEvents.emit('changed');
  }
}

// Checks the archive just written; a problem is reported but never fails the backup itself
async function verifyBackup(backupPath: string, bundleFilePath: string, sqlFilename: string, expectUploads: boolean): Promise<void> {
  const status = await readBackupStatus(backupPath);
  const previous = status.lastCheck ? { size: status.lastCheck.size, rowCounts: status.lastCheck.rowCounts } : null;
  let result: BackupCheckResult;
  try {
    result = await checkBackup({ bundlePath: bundleFilePath, sqlFilename, expectUploads, previous });
  } catch (err) {
    const size = await fs.stat(bundleFilePath).then((st) => st.size).catch(() => 0);
    result = {
      file: path.basename(bundleFilePath),
      checkedAt: new Date().toISOString(),
      size,
      previousSize: previous?.size ?? null,
      tableCount: 0,
      // Keep the last good counts, so the next check still has something to compare with
      rowCounts: previous?.rowCounts ?? {},
      ok: false,
      warnings: [{ code: 'check_failed', message: err instanceof Error ? err.message : String(err) }],
    };
  }
  await writeBackupStatus(backupPath, { lastCheck: result });

  if (!result.ok) {
    console.warn('[backup] Check found problems:', result.warnings.map(describeWarning).join(' '));
    await notifyBackupFailed('Backup Check Warning', `${result.file}: ${result.warnings.map(describeWarning).join(' ')}`);
  } else {
    console.log(`[backup] Check OK: ${result.tableCount} tables, ${result.size} bytes`);
  }
}

async function runBackup(): Promise<string> {
  const s = await db.query.settings.findFirst();
  const backupPath = path.resolve(s?.backupPath ?? './backups');
  const retention: BackupRetention = { keepRecent: s?.backupKeepRecent ?? 30, keepMonthly: s?.backupKeepMonthly ?? 12 };

  await fs.mkdir(backupPath, { recursive: true });

  const timestamp = localTimestamp();
  const sqlFilename = `backup_${timestamp}.sql`;
  const bundleFilename = `backup_${timestamp}.tar.gz`;
  const sqlFilePath = path.join(backupPath, sqlFilename);
  const bundleFilePath = path.join(backupPath, bundleFilename);

  const dbUrl = new URL(process.env.DATABASE_URL!);
  const host = dbUrl.hostname;
  const port = dbUrl.port || '5432';
  const database = dbUrl.pathname.slice(1);
  const username = dbUrl.username;
  const env = { ...process.env, PGPASSWORD: dbUrl.password };

  // Step 1: dump DB to a plain SQL file inside the backup dir.
  // --clean --if-exists: emit DROP TABLE IF EXISTS before each CREATE TABLE so the
  // SQL can be restored cleanly onto a server that was already seeded.
  // --no-owner --no-acl: skip ownership and privilege statements that differ
  // between servers and would cause psql errors on restore.
  await execFileAsync('pg_dump', [
    '-h', host, '-p', port, '-U', username,
    '-F', 'p',
    '--clean', '--if-exists',
    '--no-owner', '--no-acl',
    '-f', sqlFilePath,
    database,
  ], { env });

  // Step 2: bundle SQL + uploads into a single archive
  const tarArgs = ['-czf', bundleFilePath, '-C', backupPath, sqlFilename];
  const uploadsDir = path.resolve('./uploads');
  let hasUploads = false;
  try {
    await fs.access(uploadsDir);
    tarArgs.push('-C', path.dirname(uploadsDir), path.basename(uploadsDir));
    hasUploads = true;
  } catch {
    // uploads dir absent — bundle SQL only
  }
  await execFileAsync('tar', tarArgs);

  // Step 3: remove the loose SQL file — it now lives inside the bundle
  await fs.unlink(sqlFilePath).catch(() => {});

  // Step 4: check the archive before it is copied anywhere
  await verifyBackup(backupPath, bundleFilePath, sqlFilename, hasUploads);

  await createAuditLog({ action: 'create_backup', payload: { filename: bundleFilename } });

  if (s?.backupToNas) {
    const nasDir = (s.backupNasPath || 'Backups').replace(/\/+$/, '');
    const remotePath = `${nasDir}/${bundleFilename}`;
    try {
      const buffer = await fs.readFile(bundleFilePath);
      // A sleeping NAS (typical during the night) can take a while to spin up, so retry.
      for (let attempt = 1; ; attempt++) {
        try {
          await saveToSmb(remotePath, buffer);
          break;
        } catch (err) {
          if (attempt >= NAS_COPY_ATTEMPTS) throw err;
          console.warn(`[backup] NAS copy attempt ${attempt} failed, retrying in ${NAS_RETRY_DELAY_MS / 1000}s:`, err);
          await new Promise((r) => setTimeout(r, NAS_RETRY_DELAY_MS));
        }
      }
      console.log('[backup] Backup copied to NAS:', remotePath);
      await writeBackupStatus(backupPath, { lastNasCopyAt: new Date().toISOString(), lastNasError: null }).catch(() => {});
    } catch (err) {
      console.error('[backup] Failed to copy backup to NAS:', err);
      await writeBackupStatus(backupPath, { lastNasError: err instanceof Error ? err.message : String(err) }).catch(() => {});
      await notifyBackupFailed(
        'Backup NAS Copy Failed',
        `${bundleFilename} was saved locally but could not be copied to the NAS: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      await applyNasRetentionPolicy(nasDir, retention);
    } catch (err) {
      console.error('[backup] NAS retention failed:', err);
    }
  }

  await applyRetentionPolicy(backupPath, retention);

  return bundleFilePath;
}

let currentBackupTask: cron.ScheduledTask | null = null;

export async function rescheduleBackup(): Promise<void> {
  if (currentBackupTask) {
    currentBackupTask.stop();
    currentBackupTask = null;
  }

  const s = await db.query.settings.findFirst();
  if (!s?.backupEnabled || !s.backupSchedule) {
    console.log('[backup] Scheduled backup disabled or no schedule set.');
    return;
  }

  if (!cron.validate(s.backupSchedule)) {
    console.error('[backup] Invalid cron schedule:', s.backupSchedule);
    return;
  }

  const tz = process.env.TZ;
  const options = tz ? { timezone: tz } : {};

  registerJob('backup', s.backupSchedule);
  currentBackupTask = cron.schedule(s.backupSchedule, async () => {
    console.log('[backup] Running scheduled backup...');
    try {
      const file = await trackJob('backup', createBackup);
      console.log('[backup] Backup created:', file);
    } catch (err) {
      console.error('[backup] Backup failed:', err);
      await notifyBackupFailed('Backup Failed', err instanceof Error ? err.message : 'Unknown error');
    }
  }, options);

  console.log(`[backup] Scheduled backup: ${s.backupSchedule}${tz ? ` (timezone: ${tz})` : ' (system timezone)'}`);
}

export function startBackupScheduler(): void {
  rescheduleBackup().catch(console.error);
}
