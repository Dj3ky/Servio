import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/db', () => ({ db: {} }));

import { selectExpiredBackups } from '../src/services/backup';

const name = (date: string, time = '02-00-00') => `backup_${date}_${time}.tar.gz`;

// One backup a day from 1 Jan to 31 Mar 2026, newest last
const daily: string[] = [];
for (let d = new Date(Date.UTC(2026, 0, 1)); d <= new Date(Date.UTC(2026, 2, 31)); d.setUTCDate(d.getUTCDate() + 1)) {
  daily.push(name(d.toISOString().slice(0, 10)));
}

describe('backup retention', () => {
  it('keeps the newest N backups and one per month before them', () => {
    const expired = new Set(selectExpiredBackups(daily, { keepRecent: 7, keepMonthly: 12 }));
    const kept = daily.filter((f) => !expired.has(f));
    expect(kept).toEqual([
      // newest of each earlier month (the list is walked newest first)
      name('2026-01-31'),
      name('2026-02-28'),
      name('2026-03-24'),
      // the 7 most recent
      ...['25', '26', '27', '28', '29', '30', '31'].map((d) => name(`2026-03-${d}`)),
    ]);
  });

  it('limits the number of monthly backups', () => {
    const expired = new Set(selectExpiredBackups(daily, { keepRecent: 3, keepMonthly: 1 }));
    expect(daily.filter((f) => !expired.has(f))).toEqual([
      name('2026-03-28'), name('2026-03-29'), name('2026-03-30'), name('2026-03-31'),
    ]);
  });

  it('orders several backups on one day by their time', () => {
    const files = [name('2026-03-31', '02-00-00'), name('2026-03-31', '14-30-00'), name('2026-03-31', '09-15-00')];
    expect(selectExpiredBackups(files, { keepRecent: 1, keepMonthly: 0 }).sort()).toEqual([
      name('2026-03-31', '02-00-00'), name('2026-03-31', '09-15-00'),
    ]);
  });

  it('never touches files that are not Servio backups', () => {
    const files = ['notes.txt', 'backup-status.json', 'pre_restore.sql', 'backup_broken.tar.gz', ...daily];
    const expired = selectExpiredBackups(files, { keepRecent: 1, keepMonthly: 0 });
    expect(expired).not.toContain('notes.txt');
    expect(expired).not.toContain('backup-status.json');
    expect(expired).not.toContain('pre_restore.sql');
    expect(expired).not.toContain('backup_broken.tar.gz');
    expect(expired).toHaveLength(daily.length - 1);
  });

  it('keeps everything when there are fewer backups than the limit', () => {
    expect(selectExpiredBackups(daily.slice(0, 5), { keepRecent: 30, keepMonthly: 12 })).toEqual([]);
  });
});
