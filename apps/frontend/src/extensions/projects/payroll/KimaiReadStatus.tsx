import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import { kimaiErrorMessage } from '../kimai';

const when = (ms: number, locale: string) =>
  new Date(ms).toLocaleString(locale, { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });

// When the report was last read from Kimai, and whether the latest attempt worked.
// The report is read live, so this is the time of the hours shown, not of a background sync.
export function KimaiReadStatus({ dataUpdatedAt, errorUpdatedAt, error, isFetching, hasData }: {
  dataUpdatedAt: number;
  errorUpdatedAt: number;
  error: unknown;
  isFetching: boolean;
  hasData: boolean;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language?.startsWith('en') ? 'en-GB' : 'sl-SI';
  // An error newer than the data shown means the latest read failed
  const failed = !!error && errorUpdatedAt >= dataUpdatedAt;

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
      {isFetching ? (
        <span className="inline-flex items-center gap-1.5 text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />{t('payroll.read.reading')}
        </span>
      ) : failed ? (
        <span className="inline-flex items-center gap-1.5 text-destructive">
          <AlertTriangle className="h-3.5 w-3.5" />
          {t('payroll.read.failed', { time: when(errorUpdatedAt, locale) })} {kimaiErrorMessage(error, t)}
        </span>
      ) : hasData ? (
        <span className="inline-flex items-center gap-1.5 text-green-700 dark:text-green-400">
          <CheckCircle2 className="h-3.5 w-3.5" />{t('payroll.read.ok', { time: when(dataUpdatedAt, locale) })}
        </span>
      ) : null}
      {failed && hasData && (
        <span className="text-muted-foreground">{t('payroll.read.showingOlder', { time: when(dataUpdatedAt, locale) })}</span>
      )}
    </div>
  );
}
