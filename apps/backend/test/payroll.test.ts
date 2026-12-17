import { describe, expect, it, vi } from 'vitest';
import type { PayrollAllowances } from '@servio/shared';

vi.mock('../src/db', () => ({ db: {} }));

import { aggregateMonth, allowanceFor, type PayrollContext, type PayrollDay } from '../src/extensions/projects/payroll';
import type { KimaiTimesheet } from '../src/extensions/projects/kimai';

const H = 3600;

// Kimai activities used below
const WORK = 10;
const VACATION = 20;
const SITE_VISIT = 30; // info column: counted as work, also shown on its own
const SICK = 40;

function context(over: Partial<PayrollContext> = {}): PayrollContext {
  return {
    settings: {
      absenceActivities: [{ activityId: VACATION, type: 'vacation' }, { activityId: SICK, type: 'sick_employer' }],
      excludedUserIds: [3],
      hoursPerDay: 8,
      infoActivityIds: [SITE_VISIT],
    },
    allowances: {
      mealRate: 7.96,
      minHoursForDay: 4,
      employees: [
        { kimaiUserId: 1, travelPerDay: 5.4, meal: true },
        { kimaiUserId: 2, travelPerDay: 3.333, meal: false },
      ],
      manualEmployees: [{ firstName: 'Cene', lastName: 'Ročni' }],
    },
    activeUsers: [
      { id: 1, name: 'Ana' },
      { id: 2, name: 'Bor' },
      { id: 3, name: 'API user' },
      { id: 4, name: 'Žan' },
    ],
    infoColumns: [{ activityId: SITE_VISIT, name: 'Teren' }],
    types: ['vacation', 'sick_employer'],
    ...over,
  };
}

let nextId = 1;
const entry = (user: number, begin: string, hours: number, activity: number = WORK, asObject = true): KimaiTimesheet => ({
  id: nextId++,
  begin,
  duration: hours * H,
  user: asObject ? { id: user, alias: null, username: `user${user}` } : user,
  activity: { id: activity, name: `a${activity}` },
});

// November 2026: starts on a Sunday, 30 days, 21 working days
const NOVEMBER = [
  // Ana: two real work days, one short day, a vacation day, entries outside the month
  entry(1, '2026-11-02T07:00:00+0100', 8),
  entry(1, '2026-11-03T07:00:00+0100', 3),
  entry(1, '2026-11-04T07:00:00+0100', 8, VACATION),
  entry(1, '2026-11-05T07:00:00+0100', 4),
  entry(1, '2026-11-05T12:00:00+0100', 4, SITE_VISIT),
  entry(1, '2026-10-31T07:00:00+0100', 8),
  entry(1, '2026-12-01T07:00:00+0100', 8),
  // Bor: user as a plain id, one day; a late entry that belongs to the 30th in its own time zone
  entry(2, '2026-11-02T06:00:00+0100', 6, WORK, false),
  entry(2, '2026-11-30T23:30:00+0100', 0.5, WORK, false),
  // Excluded API user
  entry(3, '2026-11-02T07:00:00+0100', 8),
  // Someone no longer active in Kimai, but with hours this month
  entry(9, '2026-11-10T07:00:00+0100', 7.5, SICK),
];

describe('payroll month', () => {
  const report = aggregateMonth(context(), NOVEMBER, 2026, 11);
  const byName = (name: string) => report.employees.find((e) => e.name === name)!;

  it('counts working days and the month working hours (fond ur)', () => {
    expect(report.workingDays).toBe(21);
    expect(report.expectedSeconds).toBe(21 * 8 * H);
  });

  it('lists every active employee, keeps people with hours who are no longer active, leaves out excluded ones', () => {
    expect(report.employees.map((e) => e.name)).toEqual(['Ana', 'Bor', 'user9', 'Žan']);
    expect(byName('Žan').totalSeconds).toBe(0);
  });

  it('splits work and absences and ignores entries outside the month', () => {
    const ana = byName('Ana');
    expect(ana.totals.work).toBe((8 + 3 + 4 + 4) * H);
    expect(ana.totals.vacation).toBe(8 * H);
    expect(ana.totalSeconds).toBe(27 * H);
    expect(byName('user9').totals.sick_employer).toBe(7.5 * H);
  });

  it('shows info activities in their own column without counting them twice', () => {
    const ana = byName('Ana');
    expect(ana.info).toEqual([4 * H]);
    const nov5 = ana.days[4];
    expect(nov5.date).toBe('2026-11-05');
    expect(nov5.seconds.work).toBe(8 * H);
    expect(nov5.info).toEqual([4 * H]);
  });

  it('books an entry on the day of its own local start time', () => {
    const bor = byName('Bor');
    expect(bor.days[29].date).toBe('2026-11-30');
    expect(bor.days[29].seconds.work).toBe(0.5 * H);
  });

  it('pays travel and meals only for days with enough work', () => {
    // Ana: 2 Nov (8 h) and 5 Nov (8 h); 3 Nov is too short, 4 Nov is vacation
    expect(byName('Ana').allowance).toEqual({
      workDays: 2, travelPerDay: 5.4, travel: 10.8, meal: true, mealDays: 2, mealAmount: 15.92, total: 26.72,
    });
    // Bor: no meal allowance; amounts are rounded to cents
    expect(byName('Bor').allowance).toMatchObject({ workDays: 1, travel: 3.33, mealDays: 0, mealAmount: 0, total: 3.33 });
    // No own settings: no travel, meal by default
    expect(byName('user9').allowance).toMatchObject({ workDays: 0, travel: 0, meal: true, total: 0 });
  });

  it('carries the manual employees and the rates into the report', () => {
    expect(report.manualEmployees).toEqual(['Cene Ročni']);
    expect(report.rates).toEqual({ mealRate: 7.96, minHoursForDay: 4 });
    expect(report.usersFromEntriesOnly).toBe(false);
  });

  it('falls back to people with entries when Kimai refused the user list', () => {
    const r = aggregateMonth(context({ activeUsers: null }), NOVEMBER, 2026, 11);
    expect(r.usersFromEntriesOnly).toBe(true);
    expect(r.employees.map((e) => e.kimaiUserId).sort()).toEqual([1, 2, 9]);
  });

  it('has 20 working days in February 2026 and 22 in March 2026', () => {
    expect(aggregateMonth(context(), [], 2026, 2).workingDays).toBe(20);
    expect(aggregateMonth(context(), [], 2026, 3).workingDays).toBe(22);
  });
});

describe('payroll allowance', () => {
  const rates: PayrollAllowances = { mealRate: 7.96, minHoursForDay: 4, employees: [], manualEmployees: [] };
  const day = (workHours: number, vacationHours = 0): PayrollDay => ({
    date: '2026-11-02', weekday: 1, info: [],
    seconds: { work: workHours * H, vacation: vacationHours * H, sick_employer: 0, sick_zzzs: 0, holiday: 0, special_leave: 0, unpaid: 0, other: 0 },
  });

  it('counts a day with exactly the minimum hours', () => {
    expect(allowanceFor([day(4)], rates, undefined).workDays).toBe(1);
    expect(allowanceFor([day(3.99)], rates, undefined).workDays).toBe(0);
  });

  it('does not count absence hours towards a work day', () => {
    expect(allowanceFor([day(2, 6)], rates, undefined).workDays).toBe(0);
  });

  it('with a minimum of 0 still needs some work on the day', () => {
    const zero = { ...rates, minHoursForDay: 0 };
    expect(allowanceFor([day(0), day(0.5)], zero, undefined).workDays).toBe(1);
  });

  it('rounds the totals to cents', () => {
    const a = allowanceFor(Array.from({ length: 21 }, () => day(8)), rates, { kimaiUserId: 1, travelPerDay: 4.567, meal: true });
    expect(a.travel).toBe(95.91);
    expect(a.mealAmount).toBe(167.16);
    expect(a.total).toBe(263.07);
  });
});
