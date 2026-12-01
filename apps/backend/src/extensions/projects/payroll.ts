import ExcelJS from 'exceljs';
import puppeteer from 'puppeteer';
import { PAYROLL_DEFAULT_SETTINGS, payrollAbsenceTypes, payrollSettingsSchema, type PayrollAbsenceType, type PayrollSettings } from '@servio/shared';
import { db } from '../../db';
import { pmKimaiConfig } from './schema';
import { KimaiError, listKimaiTimesheetsBetween, listKimaiUsers, requireKimaiConnection } from './kimai';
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
}

export interface PayrollEmployee {
  kimaiUserId: number;
  name: string;
  totals: PayrollTotals;
  totalSeconds: number;
  days: PayrollDay[];
}

export interface PayrollReport {
  year: number;
  month: number;
  hoursPerDay: number;
  workingDays: number;
  expectedSeconds: number;
  // Absence kinds that have activities assigned, in report column order
  types: PayrollAbsenceType[];
  employees: PayrollEmployee[];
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

export async function buildPayrollReport(year: number, month: number): Promise<PayrollReport> {
  const connection = await requireKimaiConnection();
  const settings = await loadPayrollSettings();

  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthDays = Array.from({ length: daysInMonth }, (_, i) => new Date(Date.UTC(year, month - 1, i + 1)));
  const workingDays = monthDays.filter((d) => d.getUTCDay() !== 0 && d.getUTCDay() !== 6).length;

  // A day either side, because Kimai filters in the token user's time zone while each entry
  // carries its own; the day an entry counts on is taken from its own start below
  const from = isoDay(new Date(Date.UTC(year, month - 1, 0)));
  const to = isoDay(new Date(Date.UTC(year, month, 1)));
  const monthPrefix = `${year}-${pad(month)}-`;

  const timesheets = await listKimaiTimesheetsBetween(connection, from, to);
  let activeUsers: { id: number; name: string }[] | null = null;
  try {
    activeUsers = (await listKimaiUsers(connection)).map((u) => ({ id: u.id, name: u.alias || u.username }));
  } catch (err) {
    if (!(err instanceof KimaiError) || err.code !== 'errors.kimai_forbidden') throw err;
  }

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
        days: monthDays.map((d) => ({ date: isoDay(d), weekday: d.getUTCDay(), seconds: emptyTotals() })),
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
    e.days[Number(date.slice(8, 10)) - 1].seconds[kind] += seconds;
    e.totals[kind] += seconds;
    e.totalSeconds += seconds;
  }

  const usedTypes = new Set(settings.absenceActivities.map((a) => a.type));
  return {
    year,
    month,
    hoursPerDay: settings.hoursPerDay,
    workingDays,
    expectedSeconds: workingDays * settings.hoursPerDay * 3600,
    types: payrollAbsenceTypes.filter((t) => usedTypes.has(t)),
    employees: [...employees.values()].sort((a, b) => a.name.localeCompare(b.name, 'sl')),
    usersFromEntriesOnly: activeUsers === null,
  };
}

// --- Text ---

const i18n = {
  sl: {
    title: 'Obračun ur',
    period: 'Obdobje',
    generated: 'Ustvarjeno',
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
    hoursNote: 'Vse vrednosti so v urah. Fond ur = delovni dnevi (pon–pet) × {h} h. Razlika = skupaj − fond ur (pozitivno: nadure, negativno: manjkajoče ure).',
    usersNote: 'Kimai ni dovolil branja seznama uporabnikov, zato so prikazani le zaposleni z vnosi v tem mesecu.',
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
    generated: 'Generated',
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
    hoursNote: 'All values are hours. Working hours = working days (Mon–Fri) × {h} h. Difference = total − working hours (positive: overtime, negative: missing hours).',
    usersNote: 'Kimai did not allow reading its user list, so only employees with entries this month are shown.',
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
const fmtDate = (iso: string) => `${Number(iso.slice(8, 10))}. ${Number(iso.slice(5, 7))}. ${iso.slice(0, 4)}`;
const periodText = (report: PayrollReport, t: ReturnType<typeof textFor>) => `${t.months[report.month - 1]} ${report.year}`;

function columns(report: PayrollReport, t: ReturnType<typeof textFor>) {
  return [
    { key: 'work' as const, label: t.work },
    ...report.types.map((type) => ({ key: type, label: t.types[type] })),
  ];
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

  const writeHeader = (sheet: ExcelJS.Worksheet, title: string) => {
    sheet.addRow([title]).font = { bold: true, size: 14 };
    sheet.addRow([`${t.period}: ${periodText(report, t)}`, '', `${t.workingDays}: ${report.workingDays}`, '', `${t.expected}: ${hours(report.expectedSeconds)} h`]);
    sheet.addRow([]);
  };
  const styleHeaderRow = (row: ExcelJS.Row) => {
    row.font = bold;
    row.eachCell((c) => { c.fill = headerFill; c.alignment = { wrapText: true, vertical: 'middle' }; });
  };

  // Summary: one row per employee
  const summary = workbook.addWorksheet(t.summary, { views: [{ state: 'frozen', ySplit: 4, xSplit: 1 }] });
  writeHeader(summary, t.title);
  styleHeaderRow(summary.addRow([t.employee, ...cols.map((c) => c.label), t.total, t.expected, t.difference]));
  for (const e of report.employees) {
    summary.addRow([
      e.name,
      ...cols.map((c) => hours(e.totals[c.key])),
      hours(e.totalSeconds),
      hours(report.expectedSeconds),
      hours(e.totalSeconds - report.expectedSeconds),
    ]);
  }
  const all = grandTotals(report);
  const allSeconds = sumTotals(all);
  const totalRow = summary.addRow([t.allEmployees, ...cols.map((c) => hours(all[c.key])), hours(allSeconds), '', '']);
  totalRow.font = bold;
  totalRow.eachCell((c) => { c.fill = totalFill; });
  summary.addRow([]);
  summary.addRow([t.hoursNote.replace('{h}', String(report.hoursPerDay))]).font = { italic: true, size: 9 };
  if (report.usersFromEntriesOnly) summary.addRow([t.usersNote]).font = { italic: true, size: 9, color: { argb: 'FFB45309' } };
  summary.getColumn(1).width = 28;
  for (let i = 2; i <= cols.length + 4; i++) {
    summary.getColumn(i).width = 14;
    summary.getColumn(i).numFmt = hoursFormat;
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
        ...cols.map((c) => (d.seconds[c.key] ? hours(d.seconds[c.key]) : null)),
        sumTotals(d.seconds) ? hours(sumTotals(d.seconds)) : null,
      ]);
      if (d.weekday === 0 || d.weekday === 6) row.eachCell({ includeEmpty: true }, (c) => { c.fill = weekendFill; });
    }
    const sumRow = sheet.addRow([t.total, '', ...cols.map((c) => hours(e.totals[c.key])), hours(e.totalSeconds)]);
    sumRow.font = bold;
    sumRow.eachCell((c) => { c.fill = totalFill; });
    sheet.addRow([t.expected, '', hours(report.expectedSeconds)]);
    sheet.addRow([t.difference, '', hours(e.totalSeconds - report.expectedSeconds)]).font = bold;
    sheet.getColumn(1).width = 14;
    sheet.getColumn(2).width = 6;
    for (let i = 3; i <= cols.length + 3; i++) {
      sheet.getColumn(i).width = 14;
      sheet.getColumn(i).numFmt = hoursFormat;
    }
  }

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

// --- PDF ---

export async function generatePayrollPdf(report: PayrollReport, lang: string): Promise<Buffer> {
  const t = textFor(lang);
  const cols = columns(report, t);
  const s = await db.query.settings.findFirst();
  const appName = s?.appName ?? 'Servio';
  const now = new Date();
  const generated = `${now.getDate()}. ${now.getMonth() + 1}. ${now.getFullYear()}`;
  const R = 'class="num"';
  const diffCell = (seconds: number) => {
    const v = hours(seconds);
    return `<td class="num ${v > 0 ? 'pos' : v < 0 ? 'neg' : ''}">${fmtDiff(seconds)}</td>`;
  };

  const all = grandTotals(report);
  const summaryRows = report.employees.map((e) => `<tr>
      <td>${h(e.name)}</td>
      ${cols.map((c) => `<td ${R}>${fmtHours(e.totals[c.key])}</td>`).join('')}
      <td class="num strong">${fmtHours(e.totalSeconds)}</td>
      <td ${R}>${fmtHours(report.expectedSeconds)}</td>
      ${diffCell(e.totalSeconds - report.expectedSeconds)}
    </tr>`).join('');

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
        ${cols.map((c) => `<td ${R}>${fmtHours(d.seconds[c.key])}</td>`).join('')}
        <td class="num strong">${fmtHours(total)}</td>
      </tr>`;
    }).join('');
    return `<section class="page-break">
      ${header(`${t.title} — ${e.name}`)}
      <table class="days">
        <thead><tr><th>${h(t.date)}</th><th>${h(t.day)}</th>${cols.map((c) => `<th ${R}>${h(c.label)}</th>`).join('')}<th ${R}>${h(t.total)}</th></tr></thead>
        <tbody>${rows}
          <tr class="total"><td colspan="2">${h(t.total)}</td>${cols.map((c) => `<td ${R}>${fmtHours(e.totals[c.key])}</td>`).join('')}<td ${R}>${fmtHours(e.totalSeconds)}</td></tr>
        </tbody>
      </table>
      <p class="sums">${h(t.expected)}: <strong>${fmtHours(report.expectedSeconds)} h</strong> &nbsp;·&nbsp; ${h(t.difference)}: <strong>${fmtDiff(e.totalSeconds - report.expectedSeconds)} h</strong></p>
    </section>`;
  }).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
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
    table.days td { padding: 2px 6px; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    .page-break { break-before: page; }
    .note { font-size: 9px; color: #64748b; margin-top: 8px; }
    .warn { font-size: 9px; color: #b45309; margin-top: 4px; }
    .sums { margin-top: 8px; font-size: 11px; }
  </style></head><body>
    <section>
      ${header(t.title)}
      <table>
        <thead><tr><th>${h(t.employee)}</th>${cols.map((c) => `<th ${R}>${h(c.label)}</th>`).join('')}<th ${R}>${h(t.total)}</th><th ${R}>${h(t.expected)}</th><th ${R}>${h(t.difference)}</th></tr></thead>
        <tbody>${summaryRows}
          <tr class="total"><td>${h(t.allEmployees)}</td>${cols.map((c) => `<td ${R}>${fmtHours(all[c.key])}</td>`).join('')}<td ${R}>${fmtHours(sumTotals(all))}</td><td></td><td></td></tr>
        </tbody>
      </table>
      <p class="note">${h(t.hoursNote.replace('{h}', String(report.hoursPerDay)))}</p>
      ${report.usersFromEntriesOnly ? `<p class="warn">${h(t.usersNote)}</p>` : ''}
    </section>
    ${employeePages}
  </body></html>`;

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
