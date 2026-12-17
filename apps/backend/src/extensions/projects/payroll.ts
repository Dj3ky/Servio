import ExcelJS from 'exceljs';
import puppeteer from 'puppeteer';
import {
  PAYROLL_DEFAULT_ALLOWANCES,
  PAYROLL_DEFAULT_SETTINGS,
  payrollAbsenceTypes,
  payrollAllowancesSchema,
  payrollSettingsSchema,
  type PayrollAbsenceType,
  type PayrollAllowances,
  type PayrollSettings,
} from '@servio/shared';
import { db } from '../../db';
import { pmKimaiConfig } from './schema';
import {
  KimaiError,
  listKimaiActivities,
  listKimaiTimesheetsBetween,
  listKimaiUsers,
  requireKimaiConnection,
  type KimaiConnection,
  type KimaiTimesheet,
} from './kimai';
import { escapeHtml as h } from './projectSheet';

// Monthly hours per employee for the accountant's payroll: work, each kind of absence, and the
// month's working hours (fond ur). Read straight from Kimai, because the copy Servio keeps only
// holds linked projects, while work on any project and absences all count here.

export type PayrollTotals = { work: number } & Record<PayrollAbsenceType, number>;

export interface PayrollDay {
  date: string;
  // 0 = Sunday ... 6 = Saturday
  weekday: number;
  seconds: PayrollTotals;
  // Seconds per info column (report.infoColumns order); already counted in `seconds`
  info: number[];
}

export interface PayrollAllowance {
  // Days with at least the minimum hours of work; absence hours don't count
  workDays: number;
  travelPerDay: number;
  travel: number;
  meal: boolean;
  mealDays: number;
  mealAmount: number;
  total: number;
}

export interface PayrollEmployee {
  kimaiUserId: number;
  name: string;
  totals: PayrollTotals;
  totalSeconds: number;
  info: number[];
  days: PayrollDay[];
  allowance: PayrollAllowance;
}

export interface PayrollReport {
  year: number;
  month: number;
  hoursPerDay: number;
  workingDays: number;
  expectedSeconds: number;
  // Absence kinds that have activities assigned, in report column order
  types: PayrollAbsenceType[];
  // Activities shown for information only; their hours are also in work or an absence
  infoColumns: { activityId: number; name: string }[];
  employees: PayrollEmployee[];
  rates: { mealRate: number; minHoursForDay: number };
  // People not in Kimai ("First Last"): the exports get an empty table for each, to fill in by hand
  manualEmployees: string[];
  // Kimai refused the user list, so employees without entries this month may be missing
  usersFromEntriesOnly: boolean;
}

const pad = (n: number) => String(n).padStart(2, '0');
const isoDay = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

const emptyTotals = (): PayrollTotals =>
  Object.fromEntries([['work', 0], ...payrollAbsenceTypes.map((t) => [t, 0])]) as PayrollTotals;

const sumTotals = (t: PayrollTotals) => Object.values(t).reduce((a, b) => a + b, 0);

export async function loadPayrollSettings(): Promise<PayrollSettings> {
  const [row] = await db.select({ payrollConfig: pmKimaiConfig.payrollConfig }).from(pmKimaiConfig).limit(1);
  const parsed = payrollSettingsSchema.safeParse(row?.payrollConfig);
  return parsed.success ? parsed.data : PAYROLL_DEFAULT_SETTINGS;
}

export async function loadPayrollAllowances(): Promise<PayrollAllowances> {
  const [row] = await db.select({ payrollAllowances: pmKimaiConfig.payrollAllowances }).from(pmKimaiConfig).limit(1);
  const parsed = payrollAllowancesSchema.safeParse(row?.payrollAllowances);
  if (parsed.success) return parsed.data;
  return fromKmAllowances(row?.payrollAllowances) ?? PAYROLL_DEFAULT_ALLOWANCES;
}

const cents = (v: number) => Math.round(v * 100) / 100;

// The first version paid travel as km per day × a price per km; turned into the same amount per day
function fromKmAllowances(value: unknown): PayrollAllowances | null {
  const old = value as { kmRate?: unknown; mealRate?: unknown; minHoursForDay?: unknown; employees?: unknown } | null;
  if (!old || typeof old.kmRate !== 'number' || !Array.isArray(old.employees)) return null;
  const parsed = payrollAllowancesSchema.safeParse({
    mealRate: old.mealRate,
    minHoursForDay: old.minHoursForDay,
    employees: (old.employees as { kimaiUserId?: unknown; kmPerDay?: unknown; meal?: unknown }[]).map((e) => ({
      kimaiUserId: e.kimaiUserId,
      travelPerDay: cents(Number(e.kmPerDay ?? 0) * (old.kmRate as number)),
      meal: e.meal,
    })),
  });
  return parsed.success ? parsed.data : null;
}

export function allowanceFor(days: PayrollDay[], rates: PayrollAllowances, own: PayrollAllowances['employees'][number] | undefined): PayrollAllowance {
  const minSeconds = rates.minHoursForDay * 3600;
  const workDays = days.filter((d) => d.seconds.work > 0 && d.seconds.work >= minSeconds).length;
  const travelPerDay = own?.travelPerDay ?? 0;
  const meal = own?.meal ?? true;
  const travel = cents(workDays * travelPerDay);
  const mealDays = meal ? workDays : 0;
  const mealAmount = cents(mealDays * rates.mealRate);
  return { workDays, travelPerDay, travel, meal, mealDays, mealAmount, total: cents(travel + mealAmount) };
}

// Settings and Kimai lists shared by every month of a report
export interface PayrollContext {
  settings: PayrollSettings;
  allowances: PayrollAllowances;
  // null: Kimai refused the user list
  activeUsers: { id: number; name: string }[] | null;
  infoColumns: { activityId: number; name: string }[];
  types: PayrollAbsenceType[];
}

async function loadPayrollContext(connection: KimaiConnection): Promise<PayrollContext> {
  const [settings, allowances] = await Promise.all([loadPayrollSettings(), loadPayrollAllowances()]);
  // Current names for the info columns, also when an activity has no entries in the period.
  // A project activity is named by its project only; a global activity has no project, so it keeps its own name.
  const infoIds = settings.infoActivityIds;
  const activityNames = infoIds.length > 0
    ? new Map((await listKimaiActivities(connection)).map((a) => [a.id, a.parentTitle || a.name]))
    : new Map<number, string>();
  let activeUsers: { id: number; name: string }[] | null = null;
  try {
    activeUsers = (await listKimaiUsers(connection)).map((u) => ({ id: u.id, name: u.alias || u.username }));
  } catch (err) {
    if (!(err instanceof KimaiError) || err.code !== 'errors.kimai_forbidden') throw err;
  }
  const usedTypes = new Set(settings.absenceActivities.map((a) => a.type));
  return {
    settings,
    allowances,
    activeUsers,
    infoColumns: infoIds.map((id) => ({ activityId: id, name: activityNames.get(id) ?? `#${id}` })),
    types: payrollAbsenceTypes.filter((t) => usedTypes.has(t)),
  };
}

// Everyone's finished entries for these days; a day either side, because Kimai filters in the token
// user's time zone while each entry carries its own, and the day an entry counts on is taken from its own start
function readTimesheets(connection: KimaiConnection, firstDay: Date, lastDay: Date) {
  const before = new Date(firstDay.getTime() - 86_400_000);
  const after = new Date(lastDay.getTime() + 86_400_000);
  return listKimaiTimesheetsBetween(connection, isoDay(before), isoDay(after));
}

const isWeekday = (d: Date) => d.getUTCDay() !== 0 && d.getUTCDay() !== 6;

export async function buildPayrollReport(year: number, month: number): Promise<PayrollReport> {
  const connection = await requireKimaiConnection();
  const ctx = await loadPayrollContext(connection);
  const timesheets = await readTimesheets(connection, new Date(Date.UTC(year, month - 1, 1)), new Date(Date.UTC(year, month, 0)));
  return aggregateMonth(ctx, timesheets, year, month);
}

export function aggregateMonth(ctx: PayrollContext, timesheets: KimaiTimesheet[], year: number, month: number): PayrollReport {
  const { settings, allowances, activeUsers, infoColumns } = ctx;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthDays = Array.from({ length: daysInMonth }, (_, i) => new Date(Date.UTC(year, month - 1, i + 1)));
  const workingDays = monthDays.filter(isWeekday).length;
  const monthPrefix = `${year}-${pad(month)}-`;

  const infoIds = infoColumns.map((c) => c.activityId);
  const infoIndex = new Map(infoIds.map((id, i) => [id, i]));
  const absenceOf = new Map(settings.absenceActivities.map((a) => [a.activityId, a.type]));
  const excluded = new Set(settings.excludedUserIds);

  const employees = new Map<number, PayrollEmployee>();
  const employee = (id: number, name: string) => {
    let e = employees.get(id);
    if (!e) {
      e = {
        kimaiUserId: id,
        name,
        totals: emptyTotals(),
        totalSeconds: 0,
        info: infoIds.map(() => 0),
        days: monthDays.map((d) => ({ date: isoDay(d), weekday: d.getUTCDay(), seconds: emptyTotals(), info: infoIds.map(() => 0) })),
        allowance: allowanceFor([], allowances, undefined),
      };
      employees.set(id, e);
    }
    return e;
  };

  // Everyone active shows up, also with no entries, so nobody is forgotten
  for (const u of activeUsers ?? []) if (!excluded.has(u.id)) employee(u.id, u.name);

  for (const t of timesheets) {
    // The day as booked in Kimai, from the local time at the start of "2026-11-04T08:00:00+0100"
    const date = t.begin.slice(0, 10);
    if (!date.startsWith(monthPrefix)) continue;
    const userId = typeof t.user === 'object' ? t.user.id : t.user;
    if (excluded.has(userId)) continue;
    // Also people deactivated since: their hours this month still have to be paid
    const name = typeof t.user === 'object' ? t.user.alias || t.user.username || `#${userId}` : `#${userId}`;
    const e = employee(userId, name);

    const activityId = typeof t.activity === 'object' ? t.activity?.id : t.activity;
    const kind = (activityId !== undefined && activityId !== null && absenceOf.get(activityId)) || 'work';
    const seconds = t.duration ?? 0;
    const day = e.days[Number(date.slice(8, 10)) - 1];
    day.seconds[kind] += seconds;
    e.totals[kind] += seconds;
    e.totalSeconds += seconds;

    // Shown separately as well, without changing any total
    const info = activityId !== undefined && activityId !== null ? infoIndex.get(activityId) : undefined;
    if (info !== undefined) {
      day.info[info] += seconds;
      e.info[info] += seconds;
    }
  }

  const ownAllowance = new Map(allowances.employees.map((a) => [a.kimaiUserId, a]));
  for (const e of employees.values()) e.allowance = allowanceFor(e.days, allowances, ownAllowance.get(e.kimaiUserId));

  return {
    rates: { mealRate: allowances.mealRate, minHoursForDay: allowances.minHoursForDay },
    manualEmployees: allowances.manualEmployees.map((m) => `${m.firstName} ${m.lastName}`),
    infoColumns,
    year,
    month,
    hoursPerDay: settings.hoursPerDay,
    workingDays,
    expectedSeconds: workingDays * settings.hoursPerDay * 3600,
    types: ctx.types,
    employees: [...employees.values()].sort((a, b) => a.name.localeCompare(b.name, 'sl')),
    usersFromEntriesOnly: activeUsers === null,
  };
}

// --- Year: each employee month by month, to follow the difference to the working hours ---

export interface PayrollYearMonth {
  month: number;
  workingDays: number;
  expectedSeconds: number;
  // The current month only counts working days up to today
  partial: boolean;
}

export interface PayrollYearEmployee {
  kimaiUserId: number;
  name: string;
  // One per entry of PayrollYearReport.months. expectedSeconds is 0 before someone's first month with hours
  // and, for people no longer active in Kimai, after their last one.
  months: { totals: PayrollTotals; info: number[]; totalSeconds: number; expectedSeconds: number }[];
  totalSeconds: number;
  expectedSeconds: number;
}

export interface PayrollYearReport {
  year: number;
  hoursPerDay: number;
  // Months up to today; empty for a future year
  months: PayrollYearMonth[];
  types: PayrollAbsenceType[];
  infoColumns: { activityId: number; name: string }[];
  employees: PayrollYearEmployee[];
  usersFromEntriesOnly: boolean;
}

export async function buildPayrollYear(year: number): Promise<PayrollYearReport> {
  const connection = await requireKimaiConnection();
  const ctx = await loadPayrollContext(connection);

  const now = new Date();
  const today = isoDay(new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())));
  const lastMonth = year < now.getFullYear() ? 12 : year === now.getFullYear() ? now.getMonth() + 1 : 0;
  const hoursPerDay = ctx.settings.hoursPerDay;

  // One read for the whole year, then split by month
  const timesheets = lastMonth > 0
    ? await readTimesheets(connection, new Date(Date.UTC(year, 0, 1)), new Date(Date.UTC(year, lastMonth, 0)))
    : [];

  const months: PayrollYearMonth[] = [];
  const employees = new Map<number, PayrollYearEmployee>();
  const empty = () => ({ totals: emptyTotals(), info: ctx.infoColumns.map(() => 0), totalSeconds: 0, expectedSeconds: 0 });

  for (let month = 1; month <= lastMonth; month++) {
    const report = aggregateMonth(ctx, timesheets, year, month);
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const counted = Array.from({ length: daysInMonth }, (_, i) => new Date(Date.UTC(year, month - 1, i + 1)))
      .filter((d) => isoDay(d) <= today);
    const workingDays = counted.filter(isWeekday).length;
    const expectedSeconds = workingDays * hoursPerDay * 3600;
    months.push({ month, workingDays, expectedSeconds, partial: counted.length < daysInMonth });

    for (const e of report.employees) {
      let y = employees.get(e.kimaiUserId);
      if (!y) {
        // Months before this person's first entry still count, so the yearly difference stays comparable
        y = { kimaiUserId: e.kimaiUserId, name: e.name, months: months.slice(0, -1).map(empty), totalSeconds: 0, expectedSeconds: 0 };
        employees.set(e.kimaiUserId, y);
      }
      y.months.push({ totals: e.totals, info: e.info, totalSeconds: e.totalSeconds, expectedSeconds: 0 });
      y.totalSeconds += e.totalSeconds;
    }
    // Someone with entries earlier in the year but none (and no longer active) this month
    for (const y of employees.values()) if (y.months.length < months.length) y.months.push(empty());
  }

  // Working hours count from someone's first month with hours (joined during the year) and, if they are
  // no longer active in Kimai, up to their last one (left). Without any hours, every month counts, so it shows.
  const active = ctx.activeUsers ? new Set(ctx.activeUsers.map((u) => u.id)) : null;
  for (const y of employees.values()) {
    const withHours = y.months.map((m, i) => (m.totalSeconds > 0 ? i : -1)).filter((i) => i >= 0);
    const first = withHours.length > 0 ? withHours[0] : 0;
    const stillActive = !active || active.has(y.kimaiUserId);
    const last = withHours.length > 0 && !stillActive ? withHours[withHours.length - 1] : months.length - 1;
    y.months.forEach((m, i) => { m.expectedSeconds = i >= first && i <= last ? months[i].expectedSeconds : 0; });
    y.expectedSeconds = y.months.reduce((s, m) => s + m.expectedSeconds, 0);
  }

  return {
    year,
    hoursPerDay,
    months,
    types: ctx.types,
    infoColumns: ctx.infoColumns,
    employees: [...employees.values()].sort((a, b) => a.name.localeCompare(b.name, 'sl')),
    usersFromEntriesOnly: ctx.activeUsers === null,
  };
}

// --- Text ---

const i18n = {
  sl: {
    title: 'Obračun ur',
    period: 'Obdobje',
    generated: 'Prebrano iz Kimai',
    employee: 'Zaposleni',
    work: 'Delo',
    total: 'Skupaj',
    expected: 'Fond ur',
    difference: 'Razlika',
    date: 'Datum',
    day: 'Dan',
    summary: 'Povzetek',
    allEmployees: 'Skupaj vsi',
    workingDays: 'Delovni dnevi',
    hoursNote: 'Ure so v decimalnih urah (7,50 = 7 h 30 min). Fond ur = delovni dnevi (pon–pet) × {h} h. Razlika = skupaj − fond ur (pozitivno: nadure, negativno: manjkajoče ure).',
    usersNote: 'Kimai ni dovolil branja seznama uporabnikov, zato so prikazani le zaposleni z vnosi v tem mesecu.',
    allowances: 'Povračila stroškov',
    workDays: 'Dni dela',
    workDaysRule: 'Dan dela = dan z najmanj {h} h dela (odsotnosti se ne štejejo).',
    travel: 'Prevoz na delo',
    meal: 'Prehrana med delom',
    infoNote: 'Stolpci {names} so le v vednost: te ure so že vštete v delo ali odsotnost in ne spremenijo nobenega seštevka.',
    allowancesTotal: 'Skupaj povračila',
    manualTitle: 'Ročno vpisani zaposleni',
    manualHint: 'Ni v Kimai: ure vpišite ročno.',
    signature: 'Podpis',
    yearTitle: 'Letni pregled ur',
    year: 'Leto',
    month: 'Mesec',
    cumulative: 'Skupna razlika',
    yearTotal: 'Leto skupaj',
    differenceByMonth: 'Razlika do fonda ur po mesecih',
    untilToday: 'do danes',
    yearNote: 'Ure so v decimalnih urah. Fond ur = delovni dnevi (pon–pet) × {h} h; za tekoči mesec le do danes. Razlika = skupaj − fond ur (pozitivno: nadure, negativno: manjkajoče ure). Skupna razlika = seštevek razlik od začetka leta.',
    noMeal: 'ni upravičen',
    days: 'dni',
    weekdays: ['ned', 'pon', 'tor', 'sre', 'čet', 'pet', 'sob'],
    months: ['januar', 'februar', 'marec', 'april', 'maj', 'junij', 'julij', 'avgust', 'september', 'oktober', 'november', 'december'],
    types: {
      vacation: 'Letni dopust',
      sick_employer: 'Bolniška (delodajalec)',
      sick_zzzs: 'Bolniška (ZZZS)',
      holiday: 'Praznik',
      special_leave: 'Izredni dopust',
      unpaid: 'Neplačana odsotnost',
      other: 'Druga odsotnost',
    } as Record<PayrollAbsenceType, string>,
  },
  en: {
    title: 'Payroll hours',
    period: 'Period',
    generated: 'Read from Kimai',
    employee: 'Employee',
    work: 'Work',
    total: 'Total',
    expected: 'Working hours',
    difference: 'Difference',
    date: 'Date',
    day: 'Day',
    summary: 'Summary',
    allEmployees: 'All employees',
    workingDays: 'Working days',
    hoursNote: 'Hours are decimal (7.50 = 7 h 30 min). Working hours = working days (Mon–Fri) × {h} h. Difference = total − working hours (positive: overtime, negative: missing hours).',
    usersNote: 'Kimai did not allow reading its user list, so only employees with entries this month are shown.',
    allowances: 'Expense allowances',
    workDays: 'Work days',
    workDaysRule: 'Work day = a day with at least {h} h of work (absences don\'t count).',
    travel: 'Travel to work',
    meal: 'Meal allowance',
    infoNote: 'The columns {names} are for information only: these hours are already counted in work or an absence and change no total.',
    allowancesTotal: 'Total allowances',
    manualTitle: 'Employees filled in by hand',
    manualHint: 'Not in Kimai: fill in the hours by hand.',
    signature: 'Signature',
    yearTitle: 'Yearly hours overview',
    year: 'Year',
    month: 'Month',
    cumulative: 'Running difference',
    yearTotal: 'Year total',
    differenceByMonth: 'Difference to working hours by month',
    untilToday: 'until today',
    yearNote: 'Hours are decimal. Working hours = working days (Mon–Fri) × {h} h; for the current month only until today. Difference = total − working hours (positive: overtime, negative: missing hours). Running difference = sum of differences since the start of the year.',
    noMeal: 'not entitled',
    days: 'days',
    weekdays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
    months: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
    types: {
      vacation: 'Annual leave',
      sick_employer: 'Sick leave (employer)',
      sick_zzzs: 'Sick leave (ZZZS)',
      holiday: 'Public holiday',
      special_leave: 'Special leave',
      unpaid: 'Unpaid leave',
      other: 'Other absence',
    } as Record<PayrollAbsenceType, string>,
  },
};

const textFor = (lang: string) => i18n[lang as keyof typeof i18n] ?? i18n.sl;

export function payrollFilename(report: PayrollReport, ext: 'xlsx' | 'pdf') {
  return `obracun-ur-${report.year}-${pad(report.month)}.${ext}`;
}

const hours = (seconds: number) => Math.round((seconds / 3600) * 100) / 100;
const fmtHours = (seconds: number) => (seconds === 0 ? '—' : hours(seconds).toLocaleString('sl-SI', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const fmtDiff = (seconds: number) => {
  const v = hours(seconds);
  const s = Math.abs(v).toLocaleString('sl-SI', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v > 0 ? `+${s}` : v < 0 ? `−${s}` : '0,00';
};
const fmtNum = (v: number, decimals = 2) => v.toLocaleString('sl-SI', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
const fmtEur = (v: number) => `${fmtNum(v)} €`;
const fmtRate = (v: number) => `${v.toLocaleString('sl-SI', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} €`;
// Now, in Slovenian time whatever the server's time zone: the moment the export's hours were read from Kimai
const readAtText = () => new Date().toLocaleString('sl-SI', {
  timeZone: 'Europe/Ljubljana', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit',
});
const fmtDate = (iso: string) => `${Number(iso.slice(8, 10))}. ${Number(iso.slice(5, 7))}. ${iso.slice(0, 4)}`;
const periodText = (report: PayrollReport, t: ReturnType<typeof textFor>) => `${t.months[report.month - 1]} ${report.year}`;

interface Column {
  label: string;
  day: (d: PayrollDay) => number;
  emp: (e: PayrollEmployee) => number;
  all: number;
}

// Work, then the info activities (already counted elsewhere, so left out of every total), then absences
function columns(report: PayrollReport, t: ReturnType<typeof textFor>): Column[] {
  const sumAll = (emp: (e: PayrollEmployee) => number) => report.employees.reduce((s, e) => s + emp(e), 0);
  const column = (label: string, day: Column['day'], emp: Column['emp']): Column => ({ label, day, emp, all: sumAll(emp) });
  return [
    column(t.work, (d) => d.seconds.work, (e) => e.totals.work),
    ...report.infoColumns.map((c, i) => column(c.name, (d) => d.info[i], (e) => e.info[i])),
    ...report.types.map((type) => column(t.types[type], (d) => d.seconds[type], (e) => e.totals[type])),
  ];
}

function infoNote(report: { infoColumns: { name: string }[] }, t: ReturnType<typeof textFor>) {
  // Names the columns, since nothing in their header marks them as information only
  const names = report.infoColumns.map((c) => `»${c.name}«`).join(', ');
  return report.infoColumns.length > 0 ? t.infoNote.replace('{names}', names) : '';
}

function allowanceRule(report: PayrollReport, t: ReturnType<typeof textFor>) {
  return t.workDaysRule.replace('{h}', fmtNum(report.rates.minHoursForDay, report.rates.minHoursForDay % 1 ? 1 : 0));
}

// The allowance block for one employee: what is paid, and how it was worked out
function allowanceLines(e: PayrollEmployee, report: PayrollReport, t: ReturnType<typeof textFor>) {
  const a = e.allowance;
  const r = report.rates;
  return [
    { label: t.workDays, amount: a.workDays, calculation: '', isDays: true, isTotal: false },
    {
      label: t.travel,
      amount: a.travel,
      calculation: `${a.workDays} ${t.days} × ${fmtRate(a.travelPerDay)}`,
      isDays: false,
      isTotal: false,
    },
    {
      label: t.meal,
      amount: a.mealAmount,
      calculation: a.meal ? `${a.mealDays} ${t.days} × ${fmtRate(r.mealRate)}` : t.noMeal,
      isDays: false,
      isTotal: false,
    },
    { label: t.allowancesTotal, amount: a.total, calculation: '', isDays: false, isTotal: true },
  ];
}

function monthDayList(report: PayrollReport) {
  const count = new Date(Date.UTC(report.year, report.month, 0)).getUTCDate();
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(report.year, report.month - 1, i + 1));
    return { date: isoDay(d), weekday: d.getUTCDay() };
  });
}

function grandTotals(report: PayrollReport) {
  const totals = emptyTotals();
  for (const e of report.employees) for (const k of Object.keys(totals) as (keyof PayrollTotals)[]) totals[k] += e.totals[k];
  return totals;
}

// --- Excel ---

// Excel allows 31 characters and none of []:*?/\ in a sheet name, and names must be unique
function sheetName(name: string, used: Set<string>) {
  const base = name.replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 28) || 'Zaposleni';
  let candidate = base;
  for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = `${base.slice(0, 27)} ${i}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

export async function generatePayrollXlsx(report: PayrollReport, lang: string): Promise<Buffer> {
  const t = textFor(lang);
  const cols = columns(report, t);
  const workbook = new ExcelJS.Workbook();
  const bold = { bold: true };
  const headerFill: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
  const totalFill: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  const weekendFill: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } };
  const hoursFormat = '0.00';
  const euroFormat = '#,##0.00 "€"';
  const thinBorder: Partial<ExcelJS.Borders> = {
    top: { style: 'thin', color: { argb: 'FF94A3B8' } },
    bottom: { style: 'thin', color: { argb: 'FF94A3B8' } },
    left: { style: 'thin', color: { argb: 'FF94A3B8' } },
    right: { style: 'thin', color: { argb: 'FF94A3B8' } },
  };

  const readAt = readAtText();
  const writeHeader = (sheet: ExcelJS.Worksheet, title: string) => {
    sheet.addRow([title]).font = { bold: true, size: 14 };
    sheet.addRow([`${t.period}: ${periodText(report, t)}`, '', `${t.workingDays}: ${report.workingDays}`, '', `${t.expected}: ${hours(report.expectedSeconds)} h`, '', `${t.generated}: ${readAt}`]);
    sheet.addRow([]);
  };
  const styleHeaderRow = (row: ExcelJS.Row) => {
    row.font = bold;
    row.eachCell((c) => { c.fill = headerFill; c.alignment = { wrapText: true, vertical: 'middle' }; });
  };

  // Summary: one row per employee
  const summary = workbook.addWorksheet(t.summary, { views: [{ state: 'frozen', ySplit: 4, xSplit: 1 }] });
  writeHeader(summary, t.title);
  styleHeaderRow(summary.addRow([
    t.employee, ...cols.map((c) => c.label), t.total, t.expected, t.difference,
    t.workDays, `${t.travel} (€)`, `${t.meal} (€)`, `${t.allowancesTotal} (€)`,
  ]));
  for (const e of report.employees) {
    summary.addRow([
      e.name,
      ...cols.map((c) => hours(c.emp(e))),
      hours(e.totalSeconds),
      hours(report.expectedSeconds),
      hours(e.totalSeconds - report.expectedSeconds),
      e.allowance.workDays,
      e.allowance.travel,
      e.allowance.mealAmount,
      e.allowance.total,
    ]);
  }
  const allSeconds = sumTotals(grandTotals(report));
  const allAllowances = (pick: (a: PayrollAllowance) => number) => cents(report.employees.reduce((s, e) => s + pick(e.allowance), 0));
  const totalRow = summary.addRow([
    t.allEmployees, ...cols.map((c) => hours(c.all)), hours(allSeconds), '', '',
    '', allAllowances((a) => a.travel), allAllowances((a) => a.mealAmount), allAllowances((a) => a.total),
  ]);
  totalRow.font = bold;
  totalRow.eachCell((c) => { c.fill = totalFill; });

  // Filled in by hand, below the totals so those clearly cover Kimai only
  const summaryWidth = cols.length + 8;
  if (report.manualEmployees.length > 0) {
    summary.addRow([]);
    summary.addRow([`${t.manualTitle} — ${t.manualHint}`]).font = bold;
    for (const name of report.manualEmployees) {
      const row = summary.addRow([name, ...cols.map(() => null), null, hours(report.expectedSeconds), null, null, null, null, null]);
      for (let i = 1; i <= summaryWidth; i++) row.getCell(i).border = thinBorder;
    }
  }
  summary.addRow([]);
  summary.addRow([t.hoursNote.replace('{h}', String(report.hoursPerDay))]).font = { italic: true, size: 9 };
  summary.addRow([allowanceRule(report, t)]).font = { italic: true, size: 9 };
  if (infoNote(report, t)) summary.addRow([infoNote(report, t)]).font = { italic: true, size: 9 };
  if (report.usersFromEntriesOnly) summary.addRow([t.usersNote]).font = { italic: true, size: 9, color: { argb: 'FFB45309' } };
  summary.getColumn(1).width = 28;
  const hourCols = cols.length + 4;
  for (let i = 2; i <= hourCols + 4; i++) {
    summary.getColumn(i).width = 14;
    summary.getColumn(i).numFmt = i <= hourCols ? hoursFormat : i === hourCols + 1 ? '0' : euroFormat;
  }

  // One sheet per employee with every day of the month
  const used = new Set([t.summary.toLowerCase()]);
  for (const e of report.employees) {
    const sheet = workbook.addWorksheet(sheetName(e.name, used), { views: [{ state: 'frozen', ySplit: 4 }] });
    writeHeader(sheet, `${t.title} — ${e.name}`);
    styleHeaderRow(sheet.addRow([t.date, t.day, ...cols.map((c) => c.label), t.total]));
    for (const d of e.days) {
      const row = sheet.addRow([
        fmtDate(d.date),
        t.weekdays[d.weekday],
        ...cols.map((c) => (c.day(d) ? hours(c.day(d)) : null)),
        sumTotals(d.seconds) ? hours(sumTotals(d.seconds)) : null,
      ]);
      if (d.weekday === 0 || d.weekday === 6) row.eachCell({ includeEmpty: true }, (c) => { c.fill = weekendFill; });
    }
    const sumRow = sheet.addRow([t.total, '', ...cols.map((c) => hours(c.emp(e))), hours(e.totalSeconds)]);
    sumRow.font = bold;
    sumRow.eachCell((c) => { c.fill = totalFill; });
    sheet.addRow([t.expected, '', hours(report.expectedSeconds)]);
    sheet.addRow([t.difference, '', hours(e.totalSeconds - report.expectedSeconds)]).font = bold;

    // Allowances at the bottom: amount in the first number column, how it was worked out to its right
    sheet.addRow([]);
    sheet.addRow([t.allowances]).font = { bold: true, size: 12 };
    for (const line of allowanceLines(e, report, t)) {
      const row = sheet.addRow([line.label, '', line.amount, line.calculation]);
      row.getCell(3).numFmt = line.isDays ? '0' : euroFormat;
      if (line.isTotal) {
        row.font = bold;
        row.eachCell((c) => { c.fill = totalFill; });
      }
    }
    sheet.addRow([allowanceRule(report, t)]).font = { italic: true, size: 9 };
    sheet.getColumn(1).width = 14;
    sheet.getColumn(2).width = 6;
    for (let i = 3; i <= cols.length + 3; i++) {
      sheet.getColumn(i).width = 14;
      sheet.getColumn(i).numFmt = hoursFormat;
    }
  }

  // An empty sheet with a grid for each person filled in by hand
  const days = monthDayList(report);
  const width = cols.length + 3;
  for (const name of report.manualEmployees) {
    const sheet = workbook.addWorksheet(sheetName(name, used), {
      views: [{ state: 'frozen', ySplit: 4 }],
      pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 1 },
    });
    writeHeader(sheet, `${t.title} — ${name}`);
    sheet.getRow(3).getCell(1).value = t.manualHint;
    sheet.getRow(3).font = { italic: true, color: { argb: 'FF64748B' } };
    styleHeaderRow(sheet.addRow([t.date, t.day, ...cols.map((c) => c.label), t.total]));
    const grid = (row: ExcelJS.Row) => { for (let i = 1; i <= width; i++) row.getCell(i).border = thinBorder; };
    for (const d of days) {
      const row = sheet.addRow([fmtDate(d.date), t.weekdays[d.weekday]]);
      row.height = 18;
      grid(row);
      if (d.weekday === 0 || d.weekday === 6) for (let i = 1; i <= width; i++) row.getCell(i).fill = weekendFill;
    }
    const sumRow = sheet.addRow([t.total]);
    sumRow.font = bold;
    sumRow.height = 18;
    grid(sumRow);
    for (let i = 1; i <= width; i++) sumRow.getCell(i).fill = totalFill;
    sheet.addRow([t.expected, '', hours(report.expectedSeconds)]);
    grid(sheet.addRow([t.difference]));

    sheet.addRow([]);
    sheet.addRow([t.allowances]).font = { bold: true, size: 12 };
    for (const label of [t.workDays, t.travel, t.meal, t.allowancesTotal]) {
      const row = sheet.addRow([label]);
      row.height = 18;
      for (let i = 1; i <= 4; i++) row.getCell(i).border = thinBorder;
      if (label === t.allowancesTotal) row.font = bold;
    }
    sheet.addRow([]);
    sheet.addRow([`${t.signature}: ______________________________`]);
    sheet.getColumn(1).width = 14;
    sheet.getColumn(2).width = 6;
    for (let i = 3; i <= width; i++) sheet.getColumn(i).width = 14;
  }

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

// --- PDF ---

// Shared look of both PDFs
const PDF_STYLE = `
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, sans-serif; color: #111827; font-size: 10px; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #1e293b; padding-bottom: 6px; margin-bottom: 10px; }
    header .app { font-size: 10px; color: #64748b; }
    h1 { font-size: 16px; margin: 2px 0 0; }
    header .meta { text-align: right; font-size: 10px; color: #334155; line-height: 1.45; }
    table { width: 100%; border-collapse: collapse; }
    th { background: #e2e8f0; text-align: left; padding: 4px 6px; font-size: 9.5px; border-bottom: 1px solid #94a3b8; }
    td { padding: 3px 6px; border-bottom: 1px solid #e2e8f0; }
    .num { text-align: right; white-space: nowrap; }
    .strong { font-weight: 700; }
    .pos { color: #15803d; font-weight: 600; }
    .neg { color: #dc2626; font-weight: 600; }
    tr.total td { background: #f1f5f9; font-weight: 700; border-top: 2px solid #94a3b8; }
    tr.weekend td { background: #f3f4f6; color: #6b7280; }
    /* Tight enough that a 31-day month and the allowances box fit one landscape page */
    table.days td { padding: 1px 6px; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    .page-break { break-before: page; }
    .note { font-size: 9px; color: #64748b; margin-top: 8px; }
    .warn { font-size: 9px; color: #b45309; margin-top: 4px; }
    .sums { margin-top: 8px; font-size: 11px; }
    table.days { font-size: 9.5px; }
    .bottom { display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; break-inside: avoid; }
    .allowances { width: 48%; margin-top: 8px; border: 1px solid #cbd5e1; border-radius: 4px; padding: 6px 8px; }
    .allowances-title { font-weight: 700; font-size: 11px; margin-bottom: 4px; }
    .allowances td { padding: 2px 4px; }
    .allowances td.calc { color: #64748b; }
    .allowances .note { margin-top: 4px; }
  `;

async function renderPdf(html: string): Promise<Buffer> {
  const browser = await puppeteer.launch({
    headless: true,
    pipe: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const pdf = await page.pdf({
      format: 'A4',
      landscape: true,
      printBackground: true,
      margin: { top: '12mm', bottom: '12mm', left: '12mm', right: '12mm' },
    });
    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
}


export async function generatePayrollPdf(report: PayrollReport, lang: string): Promise<Buffer> {
  const t = textFor(lang);
  const cols = columns(report, t);
  const s = await db.query.settings.findFirst();
  const appName = s?.appName ?? 'Servio';
  const generated = readAtText();
  const R = 'class="num"';
  const diffCell = (seconds: number) => {
    const v = hours(seconds);
    return `<td class="num ${v > 0 ? 'pos' : v < 0 ? 'neg' : ''}">${fmtDiff(seconds)}</td>`;
  };

  const allSeconds = sumTotals(grandTotals(report));
  const summaryRows = report.employees.map((e) => `<tr>
      <td>${h(e.name)}</td>
      ${cols.map((c) => `<td ${R}>${fmtHours(c.emp(e))}</td>`).join('')}
      <td class="num strong">${fmtHours(e.totalSeconds)}</td>
      <td ${R}>${fmtHours(report.expectedSeconds)}</td>
      ${diffCell(e.totalSeconds - report.expectedSeconds)}
      <td ${R}>${e.allowance.workDays}</td>
      <td ${R}>${fmtEur(e.allowance.travel)}</td>
      <td ${R}>${fmtEur(e.allowance.mealAmount)}</td>
      <td class="num strong">${fmtEur(e.allowance.total)}</td>
    </tr>`).join('');
  const allAllowances = (pick: (a: PayrollAllowance) => number) => fmtEur(cents(report.employees.reduce((sum, e) => sum + pick(e.allowance), 0)));

  const header = (title: string) => `<header>
      <div><div class="app">${h(appName)}</div><h1>${h(title)}</h1></div>
      <div class="meta">${h(t.period)}: <strong>${h(periodText(report, t))}</strong><br>
        ${h(t.workingDays)}: ${report.workingDays} &nbsp;·&nbsp; ${h(t.expected)}: ${fmtHours(report.expectedSeconds)} h<br>
        ${h(t.generated)}: ${generated}</div>
    </header>`;

  const employeePages = report.employees.map((e) => {
    const rows = e.days.map((d) => {
      const weekend = d.weekday === 0 || d.weekday === 6;
      const total = sumTotals(d.seconds);
      return `<tr class="${weekend ? 'weekend' : ''}">
        <td>${fmtDate(d.date)}</td><td>${h(t.weekdays[d.weekday])}</td>
        ${cols.map((c) => `<td ${R}>${fmtHours(c.day(d))}</td>`).join('')}
        <td class="num strong">${fmtHours(total)}</td>
      </tr>`;
    }).join('');
    return `<section class="page-break">
      ${header(`${t.title} — ${e.name}`)}
      <table class="days">
        <thead><tr><th>${h(t.date)}</th><th>${h(t.day)}</th>${cols.map((c) => `<th ${R}>${h(c.label)}</th>`).join('')}<th ${R}>${h(t.total)}</th></tr></thead>
        <tbody>${rows}
          <tr class="total"><td colspan="2">${h(t.total)}</td>${cols.map((c) => `<td ${R}>${fmtHours(c.emp(e))}</td>`).join('')}<td ${R}>${fmtHours(e.totalSeconds)}</td></tr>
        </tbody>
      </table>
      <div class="bottom">
        <p class="sums">${h(t.expected)}: <strong>${fmtHours(report.expectedSeconds)} h</strong> &nbsp;·&nbsp; ${h(t.difference)}: <strong>${fmtDiff(e.totalSeconds - report.expectedSeconds)} h</strong></p>
        <div class="allowances">
          <div class="allowances-title">${h(t.allowances)}</div>
          <table>
            ${allowanceLines(e, report, t).map((l) => `<tr class="${l.isTotal ? 'total' : ''}">
              <td>${h(l.label)}</td>
              <td class="calc">${h(l.calculation)}</td>
              <td ${R}>${l.isDays ? `${l.amount} ${h(t.days)}` : fmtEur(l.amount)}</td>
            </tr>`).join('')}
          </table>
          <div class="note">${h(allowanceRule(report, t))}</div>
        </div>
      </div>
    </section>`;
  }).join('');

  // Filled in by hand: below the totals in the summary, then an empty page each with a grid to write in
  const summaryCols = cols.length + 8;
  const manualSummaryRows = report.manualEmployees.length === 0 ? '' :
    `<tr class="manual-title"><td colspan="${summaryCols}">${h(t.manualTitle)} — ${h(t.manualHint)}</td></tr>` +
    report.manualEmployees.map((name) => `<tr class="handwrite">
      <td>${h(name)}</td>${cols.map(() => '<td></td>').join('')}<td></td>
      <td ${R}>${fmtHours(report.expectedSeconds)}</td><td></td><td></td><td></td><td></td><td></td>
    </tr>`).join('');

  const days = monthDayList(report);
  const manualPages = report.manualEmployees.map((name) => `<section class="page-break">
      ${header(`${t.title} — ${name}`)}
      <p class="manual-hint">${h(t.manualHint)}</p>
      <!-- Table on the left, everything else beside it: below it, a 31-day month would spill onto a second page -->
      <div class="manual-layout">
        <table class="days handwrite">
          <thead><tr><th>${h(t.date)}</th><th>${h(t.day)}</th>${cols.map((c) => `<th ${R}>${h(c.label)}</th>`).join('')}<th ${R}>${h(t.total)}</th></tr></thead>
          <tbody>
            ${days.map((d) => `<tr class="${d.weekday === 0 || d.weekday === 6 ? 'weekend' : ''}">
              <td>${fmtDate(d.date)}</td><td>${h(t.weekdays[d.weekday])}</td>${cols.map(() => '<td></td>').join('')}<td></td>
            </tr>`).join('')}
            <tr class="total"><td colspan="2">${h(t.total)}</td>${cols.map(() => '<td></td>').join('')}<td></td></tr>
          </tbody>
        </table>
        <div class="manual-side">
          <table class="handwrite">
            <tr><td>${h(t.expected)}</td><td ${R}><strong>${fmtHours(report.expectedSeconds)} h</strong></td></tr>
            <tr class="total"><td>${h(t.difference)}</td><td></td></tr>
          </table>
          <div class="allowances">
            <div class="allowances-title">${h(t.allowances)}</div>
            <table class="handwrite">
              ${[t.workDays, t.travel, t.meal, t.allowancesTotal].map((label) => `<tr class="${label === t.allowancesTotal ? 'total' : ''}"><td>${h(label)}</td><td style="width:45%"></td></tr>`).join('')}
            </table>
          </div>
          <div class="signature">${h(t.signature)}:</div>
        </div>
      </div>
    </section>`).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>${PDF_STYLE}
    /* Exactly 4.6 mm per row, padding included: 31 days, header and total fit one landscape page */
    table.handwrite td, tr.handwrite td { border: 1px solid #94a3b8; height: 4.6mm; padding-top: 0; padding-bottom: 0; }
    .manual-layout { display: flex; gap: 14px; align-items: flex-start; }
    .manual-layout > table { flex: 1; }
    .manual-side { width: 30%; display: flex; flex-direction: column; gap: 10px; }
    .manual-side .allowances { width: 100%; margin-top: 0; }
    .manual-side .signature { margin-top: 24px; padding-top: 4px; border-top: 1px solid #111827; font-size: 10px; }
    tr.manual-title td { padding-top: 12px; font-weight: 700; border-bottom: 1px solid #94a3b8; }
    .manual-hint { margin: -4px 0 6px; font-size: 9.5px; font-style: italic; color: #64748b; }
  </style></head><body>
    <section>
      ${header(t.title)}
      <table>
        <thead><tr><th>${h(t.employee)}</th>${cols.map((c) => `<th ${R}>${h(c.label)}</th>`).join('')}<th ${R}>${h(t.total)}</th><th ${R}>${h(t.expected)}</th><th ${R}>${h(t.difference)}</th>
          <th ${R}>${h(t.workDays)}</th><th ${R}>${h(t.travel)}</th><th ${R}>${h(t.meal)}</th><th ${R}>${h(t.allowancesTotal)}</th></tr></thead>
        <tbody>${summaryRows}
          <tr class="total"><td>${h(t.allEmployees)}</td>${cols.map((c) => `<td ${R}>${fmtHours(c.all)}</td>`).join('')}<td ${R}>${fmtHours(allSeconds)}</td><td></td><td></td>
            <td></td><td ${R}>${allAllowances((a) => a.travel)}</td><td ${R}>${allAllowances((a) => a.mealAmount)}</td><td ${R}>${allAllowances((a) => a.total)}</td></tr>
          ${manualSummaryRows}
        </tbody>
      </table>
      <p class="note">${h(t.hoursNote.replace('{h}', String(report.hoursPerDay)))}</p>
      <p class="note">${h(allowanceRule(report, t))}</p>
      ${infoNote(report, t) ? `<p class="note">${h(infoNote(report, t))}</p>` : ''}
      ${report.usersFromEntriesOnly ? `<p class="warn">${h(t.usersNote)}</p>` : ''}
    </section>
    ${employeePages}
    ${manualPages}
  </body></html>`;

  return renderPdf(html);
}

// --- Year export ---

type YearMonthHours = PayrollYearEmployee['months'][number];

// The year view shows work only (the user's choice): no absence or info columns.
// Absence hours still count in the total, so the difference stays right.
function yearColumns(_report: PayrollYearReport, t: ReturnType<typeof textFor>) {
  return [{ label: t.work, of: (m: YearMonthHours) => m.totals.work }];
}

const monthLabel = (m: PayrollYearMonth, t: ReturnType<typeof textFor>, short = false) => {
  const name = short ? t.months[m.month - 1].slice(0, 3) : t.months[m.month - 1];
  return m.partial ? `${name} (${t.untilToday})` : name;
};

// Each month of one employee, with the running difference since January
function yearRows(e: PayrollYearEmployee, report: PayrollYearReport) {
  let running = 0;
  return report.months.map((m, i) => {
    const hoursOf = e.months[i];
    const difference = hoursOf.totalSeconds - hoursOf.expectedSeconds;
    running += difference;
    // Outside the months this person worked here (joined later or left)
    const counted = hoursOf.expectedSeconds > 0 || hoursOf.totalSeconds > 0;
    return { month: m, hours: hoursOf, difference, running, counted };
  });
}

export function payrollYearFilename(report: PayrollYearReport, ext: 'xlsx' | 'pdf') {
  return `letni-pregled-ur-${report.year}.${ext}`;
}

export async function generatePayrollYearXlsx(report: PayrollYearReport, lang: string): Promise<Buffer> {
  const t = textFor(lang);
  const cols = yearColumns(report, t);
  const workbook = new ExcelJS.Workbook();
  const bold = { bold: true };
  const headerFill: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
  const totalFill: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
  const hoursFormat = '0.00';
  const diffFormat = '+0.00;[Red]-0.00;0.00';
  const expectedYear = report.months.reduce((s, m) => s + m.expectedSeconds, 0);

  const readAt = readAtText();
  const writeHeader = (sheet: ExcelJS.Worksheet, title: string) => {
    sheet.addRow([title]).font = { bold: true, size: 14 };
    sheet.addRow([`${t.year}: ${report.year}`, '', `${t.expected}: ${hours(expectedYear)} h`, '', `${t.generated}: ${readAt}`]);
    sheet.addRow([]);
  };
  const styleHeaderRow = (row: ExcelJS.Row) => {
    row.font = bold;
    row.eachCell((c) => { c.fill = headerFill; c.alignment = { wrapText: true, vertical: 'middle' }; });
  };

  // Summary: the difference to the working hours, one column per month
  const summary = workbook.addWorksheet(t.summary, { views: [{ state: 'frozen', ySplit: 4, xSplit: 1 }] });
  writeHeader(summary, `${t.yearTitle} — ${t.differenceByMonth}`);
  styleHeaderRow(summary.addRow([t.employee, ...report.months.map((m) => monthLabel(m, t, true)), t.total, t.expected, t.difference]));
  for (const e of report.employees) {
    summary.addRow([
      e.name,
      ...yearRows(e, report).map((r) => (r.counted ? hours(r.difference) : null)),
      hours(e.totalSeconds),
      hours(e.expectedSeconds),
      hours(e.totalSeconds - e.expectedSeconds),
    ]);
  }
  summary.addRow([]);
  summary.addRow([t.yearNote.replace('{h}', String(report.hoursPerDay))]).font = { italic: true, size: 9 };
  if (report.usersFromEntriesOnly) summary.addRow([t.usersNote]).font = { italic: true, size: 9, color: { argb: 'FFB45309' } };
  summary.getColumn(1).width = 28;
  const monthCount = report.months.length;
  for (let i = 2; i <= monthCount + 4; i++) {
    summary.getColumn(i).width = i <= monthCount + 1 ? 11 : 13;
    summary.getColumn(i).numFmt = i <= monthCount + 1 || i === monthCount + 4 ? diffFormat : hoursFormat;
  }

  // One sheet per employee: a row per month
  const used = new Set([t.summary.toLowerCase()]);
  for (const e of report.employees) {
    const sheet = workbook.addWorksheet(sheetName(e.name, used), { views: [{ state: 'frozen', ySplit: 4, xSplit: 1 }] });
    writeHeader(sheet, `${t.yearTitle} — ${e.name}`);
    styleHeaderRow(sheet.addRow([t.month, ...cols.map((c) => c.label), t.total, t.expected, t.difference, t.cumulative]));
    for (const r of yearRows(e, report)) {
      sheet.addRow([
        monthLabel(r.month, t),
        ...cols.map((c) => hours(c.of(r.hours))),
        hours(r.hours.totalSeconds),
        hours(r.hours.expectedSeconds),
        r.counted ? hours(r.difference) : null,
        r.counted ? hours(r.running) : null,
      ]);
    }
    const sumOf = (of: (m: YearMonthHours) => number) => hours(e.months.reduce((s, m) => s + of(m), 0));
    const totalRow = sheet.addRow([
      t.yearTotal,
      ...cols.map((c) => sumOf(c.of)),
      hours(e.totalSeconds),
      hours(e.expectedSeconds),
      hours(e.totalSeconds - e.expectedSeconds),
      '',
    ]);
    totalRow.font = bold;
    totalRow.eachCell((c) => { c.fill = totalFill; });
    sheet.getColumn(1).width = 22;
    const last = cols.length + 5;
    for (let i = 2; i <= last; i++) {
      sheet.getColumn(i).width = 13;
      sheet.getColumn(i).numFmt = i >= last - 1 ? diffFormat : hoursFormat;
    }
  }

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export async function generatePayrollYearPdf(report: PayrollYearReport, lang: string): Promise<Buffer> {
  const t = textFor(lang);
  const cols = yearColumns(report, t);
  const s = await db.query.settings.findFirst();
  const appName = s?.appName ?? 'Servio';
  const generated = readAtText();
  const expectedYear = report.months.reduce((sum, m) => sum + m.expectedSeconds, 0);
  const R = 'class="num"';
  const diffCell = (seconds: number, strong = false) => {
    const v = hours(seconds);
    return `<td class="num ${v > 0 ? 'pos' : v < 0 ? 'neg' : ''}${strong ? ' strong' : ''}">${fmtDiff(seconds)}</td>`;
  };

  const header = (title: string) => `<header>
      <div><div class="app">${h(appName)}</div><h1>${h(title)}</h1></div>
      <div class="meta">${h(t.year)}: <strong>${report.year}</strong><br>
        ${h(t.expected)}: ${fmtHours(expectedYear)} h<br>
        ${h(t.generated)}: ${generated}</div>
    </header>`;

  const summaryRows = report.employees.map((e) => `<tr>
      <td>${h(e.name)}</td>
      ${yearRows(e, report).map((r) => (r.counted ? diffCell(r.difference) : `<td ${R}>—</td>`)).join('')}
      <td class="num strong">${fmtHours(e.totalSeconds)}</td>
      <td ${R}>${fmtHours(e.expectedSeconds)}</td>
      ${diffCell(e.totalSeconds - e.expectedSeconds, true)}
    </tr>`).join('');

  const employeeTables = report.employees.map((e) => {
    const rows = yearRows(e, report).map((r) => `<tr>
        <td>${h(monthLabel(r.month, t))}</td>
        ${cols.map((c) => `<td ${R}>${fmtHours(c.of(r.hours))}</td>`).join('')}
        <td class="num strong">${fmtHours(r.hours.totalSeconds)}</td>
        <td ${R}>${fmtHours(r.hours.expectedSeconds)}</td>
        ${r.counted ? diffCell(r.difference) : `<td ${R}>—</td>`}
        ${r.counted ? diffCell(r.running) : `<td ${R}>—</td>`}
      </tr>`).join('');
    const sumOf = (of: (m: YearMonthHours) => number) => e.months.reduce((sum, m) => sum + of(m), 0);
    return `<div class="employee-year">
      <h2>${h(e.name)}</h2>
      <table>
        <thead><tr><th>${h(t.month)}</th>${cols.map((c) => `<th ${R}>${h(c.label)}</th>`).join('')}<th ${R}>${h(t.total)}</th><th ${R}>${h(t.expected)}</th><th ${R}>${h(t.difference)}</th><th ${R}>${h(t.cumulative)}</th></tr></thead>
        <tbody>${rows}
          <tr class="total"><td>${h(t.yearTotal)}</td>${cols.map((c) => `<td ${R}>${fmtHours(sumOf(c.of))}</td>`).join('')}<td ${R}>${fmtHours(e.totalSeconds)}</td><td ${R}>${fmtHours(e.expectedSeconds)}</td>${diffCell(e.totalSeconds - e.expectedSeconds)}<td></td></tr>
        </tbody>
      </table>
    </div>`;
  }).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>${PDF_STYLE}
    h2 { font-size: 13px; margin: 0 0 4px; }
    .employee-year { break-inside: avoid; margin-bottom: 16px; }
  </style></head><body>
    <section>
      ${header(`${t.yearTitle} — ${t.differenceByMonth}`)}
      <table>
        <thead><tr><th>${h(t.employee)}</th>${report.months.map((m) => `<th ${R}>${h(monthLabel(m, t, true))}</th>`).join('')}<th ${R}>${h(t.total)}</th><th ${R}>${h(t.expected)}</th><th ${R}>${h(t.difference)}</th></tr></thead>
        <tbody>${summaryRows}</tbody>
      </table>
      <p class="note">${h(t.yearNote.replace('{h}', String(report.hoursPerDay)))}</p>
      ${report.usersFromEntriesOnly ? `<p class="warn">${h(t.usersNote)}</p>` : ''}
    </section>
    <section class="page-break">
      ${header(t.yearTitle)}
      ${employeeTables}
    </section>
  </body></html>`;

  return renderPdf(html);
}
