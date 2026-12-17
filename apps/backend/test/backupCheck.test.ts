import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  KEY_TABLES,
  checkBackup,
  evaluateBackup,
  readBackupStatus,
  summarizeDump,
  writeBackupStatus,
  type BackupCheckInput,
  type DumpSummary,
} from '../src/services/backupCheck';

const execFileAsync = promisify(execFile);

// A small plain-format dump shaped like pg_dump's output
function dumpText({ complete = true, tables = [...KEY_TABLES] as string[], emptyTables = [] as string[] } = {}) {
  const parts = ['--', '-- PostgreSQL database dump', '--', 'SET statement_timeout = 0;'];
  for (const t of tables) {
    const name = t === 'users' ? 'public."users"' : `public.${t}`;
    parts.push(`DROP TABLE IF EXISTS ${name};`, `CREATE TABLE ${name} (`, '    id uuid NOT NULL', ');');
  }
  for (const t of tables) {
    parts.push(`COPY public.${t} (id, name) FROM stdin;`);
    if (!emptyTables.includes(t)) parts.push(`1\t${t} one`, `2\tCREATE TABLE inside data (${t})`);
    parts.push('\\.');
  }
  if (complete) parts.push('--', '-- PostgreSQL database dump complete', '--');
  return parts.join('\n') + '\n';
}

describe('summarizeDump', () => {
  it('finds tables, row counts and the end marker', async () => {
    const s = await summarizeDump(dumpText().split('\n'));
    expect(s.tables.sort()).toEqual([...KEY_TABLES].sort());
    expect(s.rowCounts.contracts).toBe(2);
    expect(s.complete).toBe(true);
  });

  it('does not mistake data rows for table definitions', async () => {
    const s = await summarizeDump(dumpText({ tables: ['contracts'] }).split('\n'));
    expect(s.tables).toEqual(['contracts']);
  });

  it('notices a dump that was cut off', async () => {
    const s = await summarizeDump(dumpText({ complete: false }).split('\n'));
    expect(s.complete).toBe(false);
  });
});

describe('evaluateBackup', () => {
  const goodDump: DumpSummary = {
    tables: [...KEY_TABLES, 'audit_logs'],
    rowCounts: Object.fromEntries(KEY_TABLES.map((t) => [t, 5])),
    complete: true,
  };
  const base: BackupCheckInput = {
    archiveEntries: ['backup_x.sql', 'uploads/', 'uploads/logo.png'],
    sqlFilename: 'backup_x.sql',
    dump: goodDump,
    expectUploads: true,
    size: 1_000_000,
    previousSize: 900_000,
    previousRowCounts: Object.fromEntries(KEY_TABLES.map((t) => [t, 5])),
  };
  const codes = (input: Partial<BackupCheckInput>) => evaluateBackup({ ...base, ...input }).map((w) => w.code);

  it('passes a good backup', () => {
    expect(evaluateBackup(base)).toEqual([]);
  });

  it('accepts archive entries listed with a ./ prefix', () => {
    expect(codes({ archiveEntries: ['./backup_x.sql', './uploads/a.png'] })).toEqual([]);
  });

  it('flags a missing dump', () => {
    expect(codes({ archiveEntries: ['uploads/'], dump: null })).toEqual(['sql_missing']);
  });

  it('flags a cut-off dump and missing key tables', () => {
    const w = evaluateBackup({ ...base, dump: { ...goodDump, complete: false, tables: ['users', 'settings'] } });
    expect(w[0]).toEqual({ code: 'dump_incomplete' });
    expect(w[1]).toEqual({ code: 'tables_missing', tables: ['customers', 'facilities', 'contracts', 'reviews', 'invoices'] });
  });

  it('flags missing uploads only when there were uploads to back up', () => {
    expect(codes({ archiveEntries: ['backup_x.sql'] })).toEqual(['uploads_missing']);
    expect(codes({ archiveEntries: ['backup_x.sql'], expectUploads: false })).toEqual([]);
  });

  it('flags a backup under half the size of the previous one', () => {
    expect(codes({ size: 400_000, previousSize: 1_000_000 })).toEqual(['size_drop']);
    expect(codes({ size: 500_000, previousSize: 1_000_000 })).toEqual([]);
    expect(codes({ size: 10, previousSize: null })).toEqual([]);
  });

  it('flags key tables that had rows before and are empty now', () => {
    const w = evaluateBackup({ ...base, dump: { ...goodDump, rowCounts: { ...goodDump.rowCounts, invoices: 0 } } });
    expect(w).toEqual([{ code: 'rows_gone', tables: ['invoices'] }]);
  });

  it('does not flag a table that was empty before too', () => {
    expect(codes({
      previousRowCounts: { ...base.previousRowCounts!, invoices: 0 },
      dump: { ...goodDump, rowCounts: { ...goodDump.rowCounts, invoices: 0 } },
    })).toEqual([]);
  });
});

describe('checkBackup on a real archive', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'servio-backup-test-'));
    await fs.mkdir(path.join(dir, 'uploads'));
    await fs.writeFile(path.join(dir, 'uploads', 'logo.png'), 'png');
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  // Built the same way as backup.ts: the SQL file and the uploads folder side by side
  async function makeArchive(name: string, sql: string, withUploads = true) {
    const sqlName = `${name}.sql`;
    await fs.writeFile(path.join(dir, sqlName), sql);
    const bundle = path.join(dir, `${name}.tar.gz`);
    // Relative paths: GNU tar would read "C:\..." as a remote host
    const args = ['-czf', `${name}.tar.gz`, sqlName];
    if (withUploads) args.push('uploads');
    await execFileAsync('tar', args, { cwd: dir });
    await fs.unlink(path.join(dir, sqlName));
    return { bundle, sqlName };
  }

  it('passes a complete backup', async () => {
    const { bundle, sqlName } = await makeArchive('backup_good', dumpText());
    const r = await checkBackup({ bundlePath: bundle, sqlFilename: sqlName, expectUploads: true, previous: null });
    expect(r.warnings).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.tableCount).toBe(KEY_TABLES.length);
    expect(r.rowCounts.users).toBe(2);
    expect(r.file).toBe('backup_good.tar.gz');
  });

  it('catches a cut-off dump with an empty table', async () => {
    const { bundle, sqlName } = await makeArchive('backup_bad', dumpText({ complete: false, emptyTables: ['contracts'] }), false);
    const r = await checkBackup({
      bundlePath: bundle,
      sqlFilename: sqlName,
      expectUploads: true,
      previous: { size: 10_000_000, rowCounts: { contracts: 40 } },
    });
    expect(r.ok).toBe(false);
    expect(r.warnings.map((w) => w.code)).toEqual(['dump_incomplete', 'rows_gone', 'uploads_missing', 'size_drop']);
  });

  it('keeps the status between runs', async () => {
    await writeBackupStatus(dir, { lastAttemptAt: '2026-12-01T02:00:00.000Z', lastError: 'disk full' });
    await writeBackupStatus(dir, { lastSuccessAt: '2026-12-02T02:00:05.000Z', lastError: null });
    const s = await readBackupStatus(dir);
    expect(s).toMatchObject({ lastAttemptAt: '2026-12-01T02:00:00.000Z', lastSuccessAt: '2026-12-02T02:00:05.000Z', lastError: null });
  });

  it('reads an empty status when there is none yet', async () => {
    expect(await readBackupStatus(path.join(dir, 'nothing-here'))).toEqual({
      lastAttemptAt: null, lastSuccessAt: null, lastError: null, lastCheck: null,
    });
  });
});
