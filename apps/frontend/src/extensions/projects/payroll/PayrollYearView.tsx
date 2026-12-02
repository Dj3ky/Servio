import { Fragment, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { AlertTriangle, ChevronDown, ChevronRight, FileSpreadsheet, FileText, RefreshCw } from 'lucide-react';
import type { PayrollAbsenceType } from '@servio/shared';
import { api } from '@/lib/api';
import { cn, getMonthName } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { DocumentPreviewDialog, type PreviewableDocument } from '../DocumentPreview';
import { kimaiErrorMessage } from '../kimai';
import { KimaiReadStatus } from './KimaiReadStatus';

type Totals = { work: number } & Record<PayrollAbsenceType, number>;
// expectedSeconds is 0 for months before someone joined or after they left
interface MonthHours { totals: Totals; info: number[]; totalSeconds: number; expectedSeconds: number }

const counted = (m: MonthHours) => m.expectedSeconds > 0 || m.totalSeconds > 0;
interface YearMonth { month: number; workingDays: number; expectedSeconds: number; partial: boolean }
interface YearEmployee { kimaiUserId: number; name: string; months: MonthHours[]; totalSeconds: number; expectedSeconds: number }
interface YearReport {
  year: number;
  hoursPerDay: number;
  months: YearMonth[];
  types: PayrollAbsenceType[];
  infoColumns: { activityId: number; name: string }[];
  employees: YearEmployee[];
  usersFromEntriesOnly: boolean;
}
interface Column { key: string; label: string; info: boolean; of: (m: MonthHours) => number }

const fmt = (seconds: number) => seconds === 0
  ? '—'
  : (seconds / 3600).toLocaleString('sl-SI', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fmtDiff(seconds: number) {
  const v = Math.round(seconds / 36) / 100;
  const s = Math.abs(v).toLocaleString('sl-SI', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v > 0 ? `+${s}` : v < 0 ? `−${s}` : '0,00';
}

const diffClass = (seconds: number) => {
  const v = Math.round(seconds / 36);
  return v > 0 ? 'text-green-600' : v < 0 ? 'text-destructive' : 'text-muted-foreground';
};

// Each employee month by month for one year, to follow the difference to the working hours
export function PayrollYearView() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language?.startsWith('en') ? 'en' : 'sl';
  const locale = lang === 'en' ? 'en-GB' : 'sl-SI';
  const thisYear = new Date().getFullYear();
  const years = Array.from({ length: 6 }, (_, i) => thisYear - i);

  const [year, setYear] = useState(thisYear);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [preview, setPreview] = useState<PreviewableDocument | null>(null);

  const { data: report, error, isFetching, refetch, dataUpdatedAt, errorUpdatedAt } = useQuery<YearReport>({
    queryKey: ['pm-payroll-year', year],
    queryFn: () => api.get(`/pm/payroll/year?year=${year}`),
    retry: false,
  });

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.filePath); }, [preview]);

  const exportFile = useMutation({
    mutationFn: async (kind: 'xlsx' | 'pdf') => ({ kind, blob: await api.getBlob(`/pm/payroll/year/${kind}?year=${year}&lang=${lang}`) }),
    onSuccess: ({ kind, blob }) => setPreview({
      originalName: `letni-pregled-ur-${year}.${kind}`,
      filePath: URL.createObjectURL(blob),
      fileSize: blob.size,
    }),
    onError: err => toast.error(kimaiErrorMessage(err, t)),
  });

  const monthName = (m: YearMonth, short: boolean) => {
    const name = getMonthName(m.month, locale);
    return short ? name.slice(0, 3) : name;
  };

  const columns: Column[] = [
    { key: 'work', label: t('payroll.work'), info: false, of: m => m.totals.work },
    ...(report?.infoColumns ?? []).map((c, i) => ({ key: `info-${c.activityId}`, label: c.name, info: true, of: (m: MonthHours) => m.info[i] })),
    // No absence columns here; absence hours still count in the total
  ];

  const months = report?.months ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Select value={String(year)} onValueChange={v => { setYear(Number(v)); setExpanded(null); }}>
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
      </div>

      <KimaiReadStatus dataUpdatedAt={dataUpdatedAt} errorUpdatedAt={errorUpdatedAt} error={error} isFetching={isFetching} hasData={!!report} />

      {error && !report && <Card><CardContent className="py-6 text-sm text-destructive">{kimaiErrorMessage(error, t)}</CardContent></Card>}

      {report?.usersFromEntriesOnly && (
        <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 dark:bg-amber-950/30 dark:border-amber-800 px-3 py-2 text-sm">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-600" />
          {t('payroll.usersFromEntriesOnly')}
        </div>
      )}

      {!report && !error && <p className="text-sm text-muted-foreground">{t('payroll.year.loading')}</p>}

      {report && months.length === 0 && (
        <p className="text-sm text-muted-foreground">{t('payroll.year.noMonths')}</p>
      )}

      {report && months.length > 0 && (
        <Card>
          <CardContent className="p-0">
            <div className="px-4 py-3 border-b text-sm text-muted-foreground">{t('payroll.year.summaryHint')}</div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/40 text-muted-foreground">
                    <th className="text-left font-medium px-4 py-2">{t('payroll.employee')}</th>
                    {months.map(m => (
                      <th key={m.month} className="text-right font-medium px-2 py-2 capitalize whitespace-nowrap" title={m.partial ? t('payroll.year.untilToday') : undefined}>
                        {monthName(m, true)}{m.partial && '*'}
                      </th>
                    ))}
                    <th className="text-right font-medium px-3 py-2 border-l">{t('payroll.total')}</th>
                    <th className="text-right font-medium px-3 py-2">{t('payroll.expected')}</th>
                    <th className="text-right font-medium px-4 py-2">{t('payroll.difference')}</th>
                  </tr>
                </thead>
                <tbody>
                  {report.employees.length === 0 && (
                    <tr><td colSpan={months.length + 4} className="px-4 py-6 text-center text-muted-foreground">{t('payroll.noEmployees')}</td></tr>
                  )}
                  {report.employees.map(e => {
                    const open = expanded === e.kimaiUserId;
                    const diff = e.totalSeconds - e.expectedSeconds;
                    return (
                      <Fragment key={e.kimaiUserId}>
                        <tr className="border-b hover:bg-muted/30 cursor-pointer" onClick={() => setExpanded(open ? null : e.kimaiUserId)}>
                          <td className="px-4 py-2 font-medium whitespace-nowrap">
                            <span className="inline-flex items-center gap-1">
                              {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                              {e.name}
                            </span>
                          </td>
                          {months.map((m, i) => {
                            const own = e.months[i];
                            if (!counted(own)) return <td key={m.month} className="text-right px-2 py-2 text-muted-foreground">—</td>;
                            const d = own.totalSeconds - own.expectedSeconds;
                            return <td key={m.month} className={cn('text-right px-2 py-2 tabular-nums', diffClass(d))}>{fmtDiff(d)}</td>;
                          })}
                          <td className="text-right px-3 py-2 tabular-nums font-semibold border-l">{fmt(e.totalSeconds)}</td>
                          <td className="text-right px-3 py-2 tabular-nums text-muted-foreground">{fmt(e.expectedSeconds)}</td>
                          <td className={cn('text-right px-4 py-2 tabular-nums font-semibold', diffClass(diff))}>{fmtDiff(diff)}</td>
                        </tr>
                        {open && (
                          <tr className="border-b bg-muted/20">
                            <td colSpan={months.length + 4} className="px-4 py-3">
                              <MonthsTable employee={e} months={months} columns={columns} monthName={m => monthName(m, false)} />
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

      <p className="text-xs text-muted-foreground">{t('payroll.year.note', { hours: report?.hoursPerDay ?? 8 })}</p>

      <DocumentPreviewDialog doc={preview} onClose={() => setPreview(null)} />
    </div>
  );
}

function MonthsTable({ employee, months, columns, monthName }: {
  employee: YearEmployee;
  months: YearMonth[];
  columns: Column[];
  monthName: (m: YearMonth) => string;
}) {
  const { t } = useTranslation();
  let running = 0;
  return (
    <table className="text-xs">
      <thead>
        <tr className="text-muted-foreground">
          <th className="text-left font-medium pr-4 py-1">{t('payroll.year.month')}</th>
          {columns.map(c => (
            <th key={c.key} className={cn('text-right font-medium px-3 py-1', c.info ? 'italic max-w-[10rem]' : 'whitespace-nowrap')}>{c.label}</th>
          ))}
          <th className="text-right font-medium px-3 py-1">{t('payroll.total')}</th>
          <th className="text-right font-medium px-3 py-1">{t('payroll.expected')}</th>
          <th className="text-right font-medium px-3 py-1">{t('payroll.difference')}</th>
          <th className="text-right font-medium pl-3 py-1 whitespace-nowrap">{t('payroll.year.cumulative')}</th>
        </tr>
      </thead>
      <tbody>
        {months.map((m, i) => {
          const hours = employee.months[i];
          const diff = hours.totalSeconds - hours.expectedSeconds;
          running += diff;
          const isCounted = counted(hours);
          return (
            <tr key={m.month}>
              <td className="pr-4 py-0.5 capitalize whitespace-nowrap">
                {monthName(m)}{m.partial && <span className="normal-case text-muted-foreground"> ({t('payroll.year.untilToday')})</span>}
              </td>
              {columns.map(c => <td key={c.key} className={cn('text-right px-3 py-0.5 tabular-nums', c.info && 'italic')}>{fmt(c.of(hours))}</td>)}
              <td className="text-right px-3 py-0.5 tabular-nums font-medium">{fmt(hours.totalSeconds)}</td>
              <td className="text-right px-3 py-0.5 tabular-nums text-muted-foreground">{fmt(hours.expectedSeconds)}</td>
              <td className={cn('text-right px-3 py-0.5 tabular-nums', isCounted ? diffClass(diff) : 'text-muted-foreground')}>{isCounted ? fmtDiff(diff) : '—'}</td>
              <td className={cn('text-right pl-3 py-0.5 tabular-nums font-medium', isCounted ? diffClass(running) : 'text-muted-foreground')}>{isCounted ? fmtDiff(running) : '—'}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
