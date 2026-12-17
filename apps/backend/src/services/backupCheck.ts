import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import readline from 'readline';
import path from 'path';
import fs from 'fs/promises';

// Checks a backup right after it is written: the archive opens, the SQL dump inside is complete
// and holds the main tables, and the file is not suspiciously smaller than the one before.
// It does not restore anything; it catches a cut-off or empty dump on the day it happens.

const execFileAsync = promisify(execFile);

// Tables without which a restore would be useless
export const KEY_TABLES = ['users', 'customers', 'facilities', 'contracts', 'reviews', 'invoices', 'settings'] as const;

// A backup under this share of the previous one's size is flagged
export const SIZE_DROP_RATIO = 0.5;

const DUMP_COMPLETE_MARKER = '-- PostgreSQL database dump complete';

export type BackupWarning =
  | { code: 'sql_missing' }
  | { code: 'dump_incomplete' }
  | { code: 'tables_missing'; tables: string[] }
  | { code: 'uploads_missing' }
  | { code: 'size_drop'; size: number; previousSize: number }
  | { code: 'rows_gone'; tables: string[] }
  | { code: 'check_failed'; message: string };

export interface DumpSummary {
  // Every table the dump creates, without schema prefix
  tables: string[];
  // Data rows per table in the dump's COPY blocks
  rowCounts: Record<string, number>;
  // pg_dump writes its closing comment last, so a cut-off dump lacks it
  complete: boolean;
}

export interface BackupCheckInput {
  archiveEntries: string[];
  sqlFilename: string;
  dump: DumpSummary | null;
  // Whether an uploads folder existed and so should be in the archive
  expectUploads: boolean;
  size: number;
  previousSize: number | null;
  previousRowCounts: Record<string, number> | null;
}

export interface BackupCheckResult {
  file: string;
  checkedAt: string;
  size: number;
  previousSize: number | null;
  tableCount: number;
  // Rows of the key tables, kept to compare against the next backup
  rowCounts: Record<string, number>;
  ok: boolean;
  warnings: BackupWarning[];
}

const tableName = (raw: string) => raw.replace(/"/g, '').split('.').pop()!;

// Reads a plain-format pg_dump line by line
export async function summarizeDump(lines: AsyncIterable<string> | Iterable<string>): Promise<DumpSummary> {
  const tables = new Set<string>();
  const rowCounts: Record<string, number> = {};
  let copying: string | null = null;
  let complete = false;

  for await (const line of lines) {
    if (copying !== null) {
      if (line === '\\.') copying = null;
      else rowCounts[copying]++;
      continue;
    }
    const create = /^CREATE TABLE ((?:"[^"]+"|\w+)(?:\.(?:"[^"]+"|\w+))?) \(/.exec(line);
    if (create) { tables.add(tableName(create[1])); continue; }
    const copy = /^COPY ((?:"[^"]+"|\w+)(?:\.(?:"[^"]+"|\w+))?) .*FROM stdin;$/.exec(line);
    if (copy) {
      copying = tableName(copy[1]);
      rowCounts[copying] = rowCounts[copying] ?? 0;
      continue;
    }
    if (line.startsWith(DUMP_COMPLETE_MARKER)) complete = true;
  }
  return { tables: [...tables], rowCounts, complete };
}

export function evaluateBackup(input: BackupCheckInput): BackupWarning[] {
  const warnings: BackupWarning[] = [];
  const { dump } = input;

  if (!input.archiveEntries.some((e) => e.replace(/^\.\//, '') === input.sqlFilename) || !dump) {
    warnings.push({ code: 'sql_missing' });
  } else {
    if (!dump.complete) warnings.push({ code: 'dump_incomplete' });
    const missing = KEY_TABLES.filter((t) => !dump.tables.includes(t));
    if (missing.length > 0) warnings.push({ code: 'tables_missing', tables: missing });

    // A key table that had data last time and is empty now
    if (input.previousRowCounts) {
      const gone = KEY_TABLES.filter((t) => (input.previousRowCounts![t] ?? 0) > 0 && (dump.rowCounts[t] ?? 0) === 0 && dump.tables.includes(t));
      if (gone.length > 0) warnings.push({ code: 'rows_gone', tables: gone });
    }
  }

  if (input.expectUploads && !input.archiveEntries.some((e) => /^(\.\/)?uploads(\/|$)/.test(e))) {
    warnings.push({ code: 'uploads_missing' });
  }

  if (input.previousSize && input.size < input.previousSize * SIZE_DROP_RATIO) {
    warnings.push({ code: 'size_drop', size: input.size, previousSize: input.previousSize });
  }

  return warnings;
}

export function describeWarning(w: BackupWarning): string {
  switch (w.code) {
    case 'sql_missing': return 'The archive has no readable database dump.';
    case 'dump_incomplete': return 'The database dump is cut off (no end marker).';
    case 'tables_missing': return `Tables missing from the dump: ${w.tables.join(', ')}.`;
    case 'uploads_missing': return 'The uploads folder is missing from the archive.';
    case 'size_drop': return `The backup is much smaller than the previous one (${Math.round(w.size / 1024)} KB vs ${Math.round(w.previousSize / 1024)} KB).`;
    case 'rows_gone': return `Tables that had data before are now empty: ${w.tables.join(', ')}.`;
    case 'check_failed': return `The backup could not be checked: ${w.message}`;
  }
}

// tar runs inside the archive's folder with a relative name: GNU tar reads "C:\..." as a remote host
const tarIn = (bundlePath: string) => ({ cwd: path.dirname(bundlePath), file: path.basename(bundlePath) });

async function listArchive(bundlePath: string): Promise<string[]> {
  const { cwd, file } = tarIn(bundlePath);
  const { stdout } = await execFileAsync('tar', ['-tzf', file], { cwd, maxBuffer: 256 * 1024 * 1024 });
  return stdout.split(/\r?\n/).filter(Boolean);
}

// Streams the SQL file out of the archive, so a large dump never sits in memory
function readDumpFromArchive(bundlePath: string, sqlFilename: string): Promise<DumpSummary> {
  return new Promise((resolve, reject) => {
    const { cwd, file } = tarIn(bundlePath);
    const tar = spawn('tar', ['-xzOf', file, sqlFilename], { cwd });
    let stderr = '';
    tar.stderr.on('data', (d) => { stderr += d; });
    tar.on('error', reject);
    const lines = readline.createInterface({ input: tar.stdout, crlfDelay: Infinity });
    const summary = summarizeDump(lines);
    tar.on('close', (code) => {
      if (code !== 0) reject(new Error(`tar exited with ${code}: ${stderr.trim()}`));
      else summary.then(resolve, reject);
    });
  });
}

const keyRows = (counts: Record<string, number>) =>
  Object.fromEntries(KEY_TABLES.map((t) => [t, counts[t] ?? 0]));

export async function checkBackup(opts: {
  bundlePath: string;
  sqlFilename: string;
  expectUploads: boolean;
  previous: { size: number; rowCounts: Record<string, number> | null } | null;
}): Promise<BackupCheckResult> {
  const { size } = await fs.stat(opts.bundlePath);
  const archiveEntries = await listArchive(opts.bundlePath);
  const hasSql = archiveEntries.some((e) => e.replace(/^\.\//, '') === opts.sqlFilename);
  const dump = hasSql ? await readDumpFromArchive(opts.bundlePath, opts.sqlFilename) : null;

  const warnings = evaluateBackup({
    archiveEntries,
    sqlFilename: opts.sqlFilename,
    dump,
    expectUploads: opts.expectUploads,
    size,
    previousSize: opts.previous?.size ?? null,
    previousRowCounts: opts.previous?.rowCounts ?? null,
  });

  return {
    file: path.basename(opts.bundlePath),
    checkedAt: new Date().toISOString(),
    size,
    previousSize: opts.previous?.size ?? null,
    tableCount: dump?.tables.length ?? 0,
    rowCounts: keyRows(dump?.rowCounts ?? {}),
    ok: warnings.length === 0,
    warnings,
  };
}

// --- Last result, kept next to the backups so it survives a restart ---

export interface BackupStatus {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastCheck: BackupCheckResult | null;
  // Copy to the NAS, when switched on
  lastNasCopyAt?: string | null;
  lastNasError?: string | null;
}

const STATUS_FILE = 'backup-status.json';

export async function readBackupStatus(backupPath: string): Promise<BackupStatus> {
  try {
    return JSON.parse(await fs.readFile(path.join(backupPath, STATUS_FILE), 'utf8')) as BackupStatus;
  } catch {
    return { lastAttemptAt: null, lastSuccessAt: null, lastError: null, lastCheck: null };
  }
}

export async function writeBackupStatus(backupPath: string, update: Partial<BackupStatus>): Promise<void> {
  const current = await readBackupStatus(backupPath);
  await fs.mkdir(backupPath, { recursive: true });
  await fs.writeFile(path.join(backupPath, STATUS_FILE), JSON.stringify({ ...current, ...update }, null, 2));
}
