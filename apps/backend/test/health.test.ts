import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/db', () => ({ db: {} }));

import { evaluateBackupHealth, evaluateDisk, jobLevel, maxBackupAgeHours, summarize, worst } from '../src/services/health';
import { listJobs, registerJob, reportJobError, resetJobsForTests, trackJob } from '../src/services/jobStatus';
import type { BackupCheckResult, BackupStatus } from '../src/services/backupCheck';

const NOW = new Date('2026-12-17T08:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

const check = (over: Partial<BackupCheckResult> = {}): BackupCheckResult => ({
  file: 'backup_2026-12-17_02-00-00.tar.gz', checkedAt: hoursAgo(6).toISOString(), size: 1000, previousSize: 1000,
  tableCount: 20, rowCounts: {}, ok: true, warnings: [], ...over,
});

const okStatus: BackupStatus = {
  lastAttemptAt: hoursAgo(6).toISOString(),
  lastSuccessAt: hoursAgo(5.9).toISOString(),
  lastError: null,
  lastCheck: check(),
};
const newest = { file: 'backup_2026-12-17_02-00-00.tar.gz', at: hoursAgo(6), size: 1000 };

describe('backup health', () => {
  const evaluate = (over: Partial<Parameters<typeof evaluateBackupHealth>[0]> = {}) =>
    evaluateBackupHealth({ enabled: true, schedule: '0 2 * * *', toNas: false, status: okStatus, newest, now: NOW, ...over });

  it('is ok for a recent, checked backup', () => {
    expect(evaluate()).toEqual({ status: 'ok', problems: [] });
  });

  it('is an error when the last backup failed', () => {
    const status = { ...okStatus, lastAttemptAt: hoursAgo(1).toISOString(), lastError: 'pg_dump: connection refused' };
    expect(evaluate({ status })).toEqual({ status: 'error', problems: ['health.backup.lastFailed'] });
  });

  it('is an error when there is no backup at all', () => {
    expect(evaluate({ newest: null, status: { ...okStatus, lastCheck: null } }).problems).toEqual(['health.backup.none']);
  });

  it('is an error when the newest daily backup is more than a day old', () => {
    expect(evaluate({ newest: { ...newest, at: hoursAgo(27) } }).problems).toEqual(['health.backup.tooOld']);
    expect(evaluate({ newest: { ...newest, at: hoursAgo(25) } }).status).toBe('ok');
  });

  it('allows a week for a weekly schedule', () => {
    expect(evaluate({ schedule: '0 2 * * 0', newest: { ...newest, at: hoursAgo(6 * 24) } }).status).toBe('ok');
  });

  it('warns when the check of the newest backup found problems', () => {
    const status = { ...okStatus, lastCheck: check({ ok: false, warnings: [{ code: 'dump_incomplete' }] }) };
    expect(evaluate({ status })).toEqual({ status: 'warning', problems: ['health.backup.checkFailed'] });
  });

  it('ignores a failed check of an older file', () => {
    const status = { ...okStatus, lastCheck: check({ ok: false, file: 'backup_2026-12-16_02-00-00.tar.gz' }) };
    expect(evaluate({ status }).status).toBe('ok');
  });

  it('warns when the NAS copy failed', () => {
    const status = { ...okStatus, lastNasError: 'NT_STATUS_LOGON_FAILURE' };
    expect(evaluate({ toNas: true, status }).problems).toEqual(['health.backup.nasFailed']);
    expect(evaluate({ toNas: false, status }).status).toBe('ok');
  });

  it('warns when automatic backups are off', () => {
    expect(evaluate({ enabled: false, newest: null }).problems).toEqual(['health.backup.disabled']);
  });
});

describe('backup age limit', () => {
  it('reads the schedule', () => {
    expect(maxBackupAgeHours('0 2 * * *')).toBe(26);
    expect(maxBackupAgeHours('0 2 * * 1-5')).toBe(170);
    expect(maxBackupAgeHours('0 3 1 * *')).toBe(770);
    expect(maxBackupAgeHours(null)).toBe(26);
  });
});

describe('disk space', () => {
  const GB = 1024 ** 3;
  it('is ok with plenty free', () => expect(evaluateDisk(50 * GB, 200 * GB)).toBe('ok'));
  it('warns under 10% or 5 GB', () => {
    expect(evaluateDisk(15 * GB, 200 * GB)).toBe('warning');
    expect(evaluateDisk(4 * GB, 20 * GB)).toBe('warning');
  });
  it('is an error under 3% or 1 GB', () => {
    expect(evaluateDisk(0.5 * GB, 10 * GB)).toBe('error');
    expect(evaluateDisk(20 * GB, 1000 * GB)).toBe('error');
  });
});

describe('worst level', () => {
  it('ranks error over warning over ok, and ignores disabled', () => {
    expect(worst(['ok', 'disabled', 'warning'])).toBe('warning');
    expect(worst(['warning', 'error', 'ok'])).toBe('error');
    expect(worst(['disabled'])).toBe('ok');
  });
});

describe('job tracking', () => {
  beforeEach(() => resetJobsForTests());

  const get = (name: string) => listJobs().find((j) => j.name === name)!;

  it('shows a job that has not run yet', () => {
    registerJob('digest', '0 7 * * *');
    expect(get('digest')).toMatchObject({ schedule: '0 7 * * *', lastOk: null, lastStartedAt: null });
    expect(jobLevel(get('digest'))).toBe('disabled');
  });

  it('records a successful run', async () => {
    expect(await trackJob('digest', async () => 42)).toBe(42);
    expect(get('digest')).toMatchObject({ lastOk: true, lastError: null, running: false });
    expect(get('digest').lastSuccessAt).not.toBeNull();
    expect(jobLevel(get('digest'))).toBe('ok');
  });

  it('records and rethrows a failure', async () => {
    await expect(trackJob('digest', async () => { throw new Error('SMTP down'); })).rejects.toThrow('SMTP down');
    expect(get('digest')).toMatchObject({ lastOk: false, lastError: 'SMTP down' });
    expect(jobLevel(get('digest'))).toBe('error');
  });

  it('a later success clears the error state but keeps the last message', async () => {
    await trackJob('digest', async () => { throw new Error('SMTP down'); }).catch(() => {});
    await trackJob('digest', async () => {});
    expect(get('digest')).toMatchObject({ lastOk: true, lastError: 'SMTP down' });
  });

  it('marks a run failed when the job reports an error it handled itself', async () => {
    await trackJob('pm_kimai_sync', async () => { reportJobError('pm_kimai_sync', 'Kimai unreachable'); });
    expect(get('pm_kimai_sync')).toMatchObject({ lastOk: false, lastError: 'Kimai unreachable' });
    await trackJob('pm_kimai_sync', async () => {});
    expect(get('pm_kimai_sync').lastOk).toBe(true);
  });
});

describe('top bar summary', () => {
  const okBackup = { status: 'ok' as const, problems: [] };
  const job = (name: string, lastOk: boolean | null, lastError: string | null = null) => ({
    name, schedule: '', lastStartedAt: null, lastFinishedAt: null, lastDurationMs: null, lastOk,
    lastSuccessAt: null, lastError, lastErrorAt: null, running: false, status: jobLevel({ lastOk } as never),
  });
  const checks = [
    { key: 'database', status: 'ok' as const },
    { key: 'kimai', status: 'disabled' as const },
  ];

  it('is ok with nothing to report', () => {
    expect(summarize({ checks, checkedAt: hoursAgo(0.1).toISOString(), backup: okBackup, jobs: [job('digest', true)], now: NOW }))
      .toEqual({ overall: 'ok', checkedAt: hoursAgo(0.1).toISOString(), problems: [] });
  });

  it('lists failing connections, backup problems and failing jobs, worst level overall', () => {
    const s = summarize({
      checks: [...checks, { key: 'smb', status: 'error', message: 'NT_STATUS_LOGON_FAILURE' }],
      checkedAt: hoursAgo(0.1).toISOString(),
      backup: { status: 'warning', problems: ['health.backup.nasFailed'] },
      jobs: [job('digest', true), job('pm_kimai_sync', false, 'Kimai unreachable'), job('escalation', null)],
      now: NOW,
    });
    expect(s.overall).toBe('error');
    expect(s.problems).toEqual([
      { kind: 'check', key: 'smb', status: 'error', message: 'NT_STATUS_LOGON_FAILURE' },
      { kind: 'backup', status: 'warning', problems: ['health.backup.nasFailed'] },
      { kind: 'job', name: 'pm_kimai_sync', message: 'Kimai unreachable' },
    ]);
  });

  it('warns when the background check has stopped running', () => {
    const s = summarize({ checks, checkedAt: hoursAgo(1).toISOString(), backup: okBackup, jobs: [], now: NOW });
    expect(s).toMatchObject({ overall: 'warning', problems: [{ kind: 'stale' }] });
  });

  it('does not warn before the first background check', () => {
    expect(summarize({ checks: null, checkedAt: null, backup: okBackup, jobs: [], now: NOW }).overall).toBe('ok');
  });
});
