import { Fragment, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { useSearchParams } from 'react-router-dom';
import { AlertTriangle, CalendarDays, CalendarRange, Car, ChevronDown, ChevronRight, FileSpreadsheet, FileText, PenLine, RefreshCw, Settings2 } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { underlineTabsList, underlineTabsTrigger } from '@/components/ui/tab-styles';
import { PayrollYearView } from '../payroll/PayrollYearView';
import { KimaiReadStatus } from '../payroll/KimaiReadStatus';
import { ManualEmployeesDialog } from '../payroll/ManualEmployeesDialog';
import type { PayrollAbsenceType } from '@servio/shared';
import { api } from '@/lib/api';
import { cn, getMonthName } from '@/lib/utils';
import { useCan } from '@/stores/permissionsStore';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { DocumentPreviewDialog, type PreviewableDocument } from '../DocumentPreview';
import { kimaiErrorMessage } from '../kimai';
import { PayrollSettingsDialog } from '../payroll/PayrollSettingsDialog';
import { PayrollAllowancesDialog } from '../payroll/PayrollAllowancesDialog';

type Totals = { work: number } & Record<PayrollAbsenceType, number>;
interface PayrollDay { date: string; weekday: number; seconds: Totals; info: number[] }
interface Column {
  key: string;
  label: string;
  // Shown for information only; its hours are already in work or an absence
  info: boolean;
  emp: (e: PayrollEmployee) => number;
  day: (d: PayrollDay) => number;
}
interface PayrollAllowance {
  workDays: number; travelPerDay: number; travel: number; meal: boolean; mealDays: number; mealAmount: number; total: number;
}
interface PayrollEmployee { kimaiUserId: number; name: string; totals: Totals; totalSeconds: number; info: number[]; days: PayrollDay[]; allowance: PayrollAllowance }
interface PayrollReport {
  year: number;
  month: number;
  hoursPerDay: number;
  workingDays: number;
  expectedSeconds: number;
  types: PayrollAbsenceType[];
  infoColumns: { activityId: number; name: string }[];
  employees: PayrollEmployee[];
  rates: { mealRate: number; minHoursForDay: number };
  // Not in Kimai: empty tables in the exports, to fill in by hand
  manualEmployees: string[];
  usersFromEntriesOnly: boolean;
}

const eur = (v: number) => v.toLocaleString('sl-SI', { style: 'currency', currency: 'EUR' });
const num = (v: number) => v.toLocaleString('sl-SI', { maximumFractionDigits: 4 });

const MONTHS = Array.from({ length: 12 }, (_, i) => i + 1);
const pad = (n: number) => String(n).padStart(2, '0');

// Payroll is done for the month that just ended
function previousMonth() {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return { year: d.getFullYear(), month: d.getMonth() + 1 };
}

const fmt = (seconds: number) => seconds === 0
  ? '—'
  : (seconds / 3600).toLocaleString('sl-SI', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fmtDiff(seconds: number) {
  const v = Math.round(seconds / 36) / 100;
  const s = Math.abs(v).toLocaleString('sl-SI', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v > 0 ? `+${s}` : v < 0 ? `−${s}` : '0,00';
}

const sum = (t: Totals) => Object.values(t).reduce((a, b) => a + b, 0);

type View = 'month' | 'year';

export default function PayrollPage() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const view: View = params.get('view') === 'year' ? 'year' : 'month';

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">{t('payroll.title')}</h1>
        <p className="text-sm text-muted-foreground">{t('payroll.subtitle')}</p>
      </div>
      <Tabs value={view} onValueChange={v => setParams(v === 'year' ? { view: 'year' } : {}, { replace: true })}>
        <TabsList className={underlineTabsList}>
          <TabsTrigger value="month" className={underlineTabsTrigger}>
            <CalendarDays className="h-4 w-4 opacity-70 group-data-[state=active]:opacity-100 group-data-[state=active]:text-primary" />
            {t('payroll.tabMonth')}
          </TabsTrigger>
          <TabsTrigger value="year" className={underlineTabsTrigger}>
            <CalendarRange className="h-4 w-4 opacity-70 group-data-[state=active]:opacity-100 group-data-[state=active]:text-primary" />
            {t('payroll.tabYear')}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="month" className="mt-4"><MonthlyPayroll /></TabsContent>
        <TabsContent value="year" className="mt-4"><PayrollYearView /></TabsContent>
      </Tabs>
    </div>
  );
}

function MonthlyPayroll() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language?.startsWith('en') ? 'en' : 'sl';
  const locale = lang === 'en' ? 'en-GB' : 'sl-SI';
  const can = useCan();
  const canConfigure = can('settings', 'manage');

  const [{ year, month }, setPeriod] = useState(previousMonth);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [allowancesOpen, setAllowancesOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [preview, setPreview] = useState<PreviewableDocument | null>(null);

  const thisYear = new Date().getFullYear();
  const years = Array.from({ length: 6 }, (_, i) => thisYear - i);
  const query = `year=${year}&month=${month}`;

  const { data: report, error, isFetching, refetch, dataUpdatedAt, errorUpdatedAt } = useQuery<PayrollReport>({
    queryKey: ['pm-payroll', year, month],
    queryFn: () => api.get(`/pm/payroll/report?${query}`),
    retry: false,
  });

  // The file lives in a blob URL while the preview is open
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.filePath); }, [preview]);

  const exportFile = useMutation({
    mutationFn: async (kind: 'xlsx' | 'pdf') => ({ kind, blob: await api.getBlob(`/pm/payroll/report/${kind}?${query}&lang=${lang}`) }),
    // Shown in-app: PDF as a preview, Excel with a download button (no new windows in the installed app)
    onSuccess: ({ kind, blob }) => setPreview({
      originalName: `obracun-ur-${year}-${pad(month)}.${kind}`,
      filePath: URL.createObjectURL(blob),
      fileSize: blob.size,
    }),
    onError: err => toast.error(kimaiErrorMessage(err, t)),
  });

  // Work, then info columns (already counted in work or an absence), then absences
  const columns: Column[] = [
    { key: 'work', label: t('payroll.work'), info: false, emp: e => e.totals.work, day: d => d.seconds.work },
    ...(report?.infoColumns ?? []).map((c, i) => ({
      key: `info-${c.activityId}`, label: c.name, info: true, emp: (e: PayrollEmployee) => e.info[i], day: (d: PayrollDay) => d.info[i],
    })),
    ...(report?.types ?? []).map(type => ({
      key: type, label: t(`payroll.types.${type}`), info: false, emp: (e: PayrollEmployee) => e.totals[type], day: (d: PayrollDay) => d.seconds[type],
    })),
  ];
  const expected = report?.expectedSeconds ?? 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-end gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Select value={String(month)} onValueChange={v => { setPeriod({ year, month: Number(v) }); setExpanded(null); }}>
            <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
            <SelectContent>
              {MONTHS.map(m => <SelectItem key={m} value={String(m)}><span className="capitalize">{getMonthName(m, locale)}</span></SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={String(year)} onValueChange={v => { setPeriod({ year: Number(v), month }); setExpanded(null); }}>
            <SelectTrigger className="w-24"><SelectValue /></SelectTrigger>
            <SelectContent>
              {years.map(y => <SelectItem key={y} value={String(y)}>{y}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button variant="outline" size="icon" title={t('common.refresh')} disabled={isFetching} onClick={() => refetch()}>
            <RefreshCw className={cn('h-4 w-4', isFetching && 'animate-spin')} />
          </Button>
          <Button variant="outline" disabled={!report || exportFile.isPending} onClick={() => exportFile.mutate('xlsx')}>
            <FileSpreadsheet className="h-4 w-4 mr-2 text-green-600" />
            {exportFile.isPending && exportFile.variables === 'xlsx' ? t('common.loading') : 'Excel'}
          </Button>
          <Button variant="outline" disabled={!report || exportFile.isPending} onClick={() => exportFile.mutate('pdf')}>
            <FileText className="h-4 w-4 mr-2 text-red-600" />
            {exportFile.isPending && exportFile.variables === 'pdf' ? t('common.loading') : 'PDF'}
          </Button>
          <Button variant="outline" disabled={!report} onClick={() => setAllowancesOpen(true)}>
            <Car className="h-4 w-4 mr-2" />{t('payroll.allowances.button')}
          </Button>
          <Button variant="outline" onClick={() => setManualOpen(true)}>
            <PenLine className="h-4 w-4 mr-2" />{t('payroll.manual.button')}
          </Button>
          {canConfigure && (
            <Button variant="outline" size="icon" title={t('payroll.settings.title')} onClick={() => setSettingsOpen(true)}>
              <Settings2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      <KimaiReadStatus dataUpdatedAt={dataUpdatedAt} errorUpdatedAt={errorUpdatedAt} error={error} isFetching={isFetching} hasData={!!report} />

      {error && !report && (
        <Card><CardContent className="py-6 text-sm text-destructive">{kimaiErrorMessage(error, t)}</CardContent></Card>
      )}

      {report && report.types.length === 0 && (
        <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 px-3 py-2 text-sm">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-600" />
          <div className="flex-1">
            {t('payroll.noAbsencesSet')}
            {canConfigure && (
              <Button variant="link" size="sm" className="h-auto p-0 ml-1" onClick={() => setSettingsOpen(true)}>{t('payroll.openSettings')}</Button>
            )}
          </div>
        </div>
      )}
      {report?.usersFromEntriesOnly && (
        <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 px-3 py-2 text-sm">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-600" />
          {t('payroll.usersFromEntriesOnly')}
        </div>
      )}

      {!report && !error && <p className="text-sm text-muted-foreground">{t('payroll.loading')}</p>}

      {report && (
        <Card>
          <CardContent className="p-0">
            <div className="px-4 py-3 border-b text-sm text-muted-foreground flex flex-wrap gap-x-6 gap-y-1">
              <span>{t('payroll.workingDays')}: <strong className="text-foreground">{report.workingDays}</strong></span>
              <span>{t('payroll.expected')}: <strong className="text-foreground">{fmt(expected)} h</strong></span>
              <span>{t('payroll.hoursPerDay', { hours: report.hoursPerDay })}</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/40 text-muted-foreground">
                    <th className="text-left font-medium px-4 py-2">{t('payroll.employee')}</th>
                    {columns.map(c => (
                      <th
                        key={c.key}
                        className={cn('text-right font-medium px-3 py-2', c.info ? 'italic max-w-[12rem]' : 'whitespace-nowrap')}
                        title={c.info ? t('payroll.infoColumnHint') : undefined}
                      >
                        {c.label}
                      </th>
                    ))}
                    <th className="text-right font-medium px-3 py-2">{t('payroll.total')}</th>
                    <th className="text-right font-medium px-3 py-2">{t('payroll.expected')}</th>
                    <th className="text-right font-medium px-3 py-2">{t('payroll.difference')}</th>
                    <th className="text-right font-medium px-3 py-2 border-l whitespace-nowrap">{t('payroll.allowances.workDays')}</th>
                    <th className="text-right font-medium px-3 py-2">{t('payroll.allowances.travel')}</th>
                    <th className="text-right font-medium px-4 py-2">{t('payroll.allowances.meal')}</th>
                  </tr>
                </thead>
                <tbody>
                  {report.employees.length === 0 && (
                    <tr><td colSpan={columns.length + 7} className="px-4 py-6 text-center text-muted-foreground">{t('payroll.noEmployees')}</td></tr>
                  )}
                  {report.employees.map(e => {
                    const open = expanded === e.kimaiUserId;
                    const diff = e.totalSeconds - expected;
                    return (
                      <Fragment key={e.kimaiUserId}>
                        <tr
                          className="border-b hover:bg-muted/30 cursor-pointer"
                          onClick={() => setExpanded(open ? null : e.kimaiUserId)}
                        >
                          <td className="px-4 py-2 font-medium">
                            <span className="inline-flex items-center gap-1">
                              {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                              {e.name}
                            </span>
                          </td>
                          {columns.map(c => <td key={c.key} className={cn('text-right px-3 py-2 tabular-nums', c.info && 'italic text-muted-foreground')}>{fmt(c.emp(e))}</td>)}
                          <td className="text-right px-3 py-2 tabular-nums font-semibold">{fmt(e.totalSeconds)}</td>
                          <td className="text-right px-3 py-2 tabular-nums text-muted-foreground">{fmt(expected)}</td>
                          <td className={cn('text-right px-3 py-2 tabular-nums font-semibold', diff > 0 && 'text-green-600', diff < 0 && 'text-destructive')}>
                            {fmtDiff(diff)}
                          </td>
                          <td className="text-right px-3 py-2 tabular-nums border-l">{e.allowance.workDays}</td>
                          <td className="text-right px-3 py-2 tabular-nums">{eur(e.allowance.travel)}</td>
                          <td className="text-right px-4 py-2 tabular-nums">{e.allowance.meal ? eur(e.allowance.mealAmount) : '—'}</td>
                        </tr>
                        {open && (
                          <tr className="border-b bg-muted/20">
                            <td colSpan={columns.length + 7} className="px-4 py-3">
                              <div className="flex flex-wrap items-start gap-8">
                                <DaysTable employee={e} columns={columns} weekdays={t('payroll.weekdays').split(',')} />
                                <AllowanceBox allowance={e.allowance} rates={report.rates} />
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {report && report.manualEmployees.length > 0 && (
        <p className="text-sm text-muted-foreground flex items-center gap-1.5">
          <PenLine className="h-3.5 w-3.5 shrink-0" />
          {t('payroll.manual.inExport', { names: report.manualEmployees.join(', ') })}
        </p>
      )}

      <p className="text-xs text-muted-foreground">{t('payroll.note')}</p>

      {canConfigure && <PayrollSettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />}
      <ManualEmployeesDialog open={manualOpen} onClose={() => setManualOpen(false)} />
      {report && <PayrollAllowancesDialog open={allowancesOpen} onClose={() => setAllowancesOpen(false)} employees={report.employees} />}
      <DocumentPreviewDialog doc={preview} onClose={() => setPreview(null)} />
    </div>
  );
}

function AllowanceBox({ allowance: a, rates }: { allowance: PayrollAllowance; rates: PayrollReport['rates'] }) {
  const { t } = useTranslation();
  const days = t('payroll.allowances.days');
  return (
    <div className="rounded-md border bg-background p-3 text-sm min-w-[280px] space-y-1.5">
      <div className="font-semibold">{t('payroll.allowances.title')}</div>
      <div className="flex justify-between gap-6">
        <span className="text-muted-foreground">{t('payroll.allowances.workDays')}</span>
        <span className="tabular-nums">{a.workDays} {days}</span>
      </div>
      <div className="flex justify-between gap-6">
        <span>
          {t('payroll.allowances.travel')}
          <span className="block text-xs text-muted-foreground">{a.workDays} × {num(a.travelPerDay)} €</span>
        </span>
        <span className="tabular-nums">{eur(a.travel)}</span>
      </div>
      <div className="flex justify-between gap-6">
        <span>
          {t('payroll.allowances.meal')}
          <span className="block text-xs text-muted-foreground">
            {a.meal ? `${a.mealDays} × ${num(rates.mealRate)} €` : t('payroll.allowances.noMeal')}
          </span>
        </span>
        <span className="tabular-nums">{eur(a.mealAmount)}</span>
      </div>
      <div className="flex justify-between gap-6 border-t pt-1.5 font-semibold">
        <span>{t('payroll.allowances.total')}</span>
        <span className="tabular-nums">{eur(a.total)}</span>
      </div>
      <p className="text-xs text-muted-foreground">{t('payroll.allowances.rule', { hours: num(rates.minHoursForDay) })}</p>
    </div>
  );
}

function DaysTable({ employee, columns, weekdays }: { employee: PayrollEmployee; columns: Column[]; weekdays: string[] }) {
  const { t } = useTranslation();
  return (
    <table className="text-xs">
      <thead>
        <tr className="text-muted-foreground">
          <th className="text-left font-medium pr-4 py-1">{t('payroll.date')}</th>
          {columns.map(c => <th key={c.key} className="text-right font-medium px-3 py-1 whitespace-nowrap">{c.label}</th>)}
          <th className="text-right font-medium pl-3 py-1">{t('payroll.total')}</th>
        </tr>
      </thead>
      <tbody>
        {employee.days.map(d => {
          const weekend = d.weekday === 0 || d.weekday === 6;
          return (
            <tr key={d.date} className={cn(weekend && 'text-muted-foreground bg-muted/40')}>
              <td className="pr-4 py-0.5 whitespace-nowrap">
                <span className="inline-block w-8">{weekdays[d.weekday]}</span>{Number(d.date.slice(8, 10))}. {Number(d.date.slice(5, 7))}.
              </td>
              {columns.map(c => <td key={c.key} className={cn('text-right px-3 py-0.5 tabular-nums', c.info && 'italic')}>{fmt(c.day(d))}</td>)}
              <td className="text-right pl-3 py-0.5 tabular-nums font-medium">{fmt(sum(d.seconds))}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
