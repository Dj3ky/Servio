import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Activity, AlertTriangle, CheckCircle2, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useCan } from '@/stores/permissionsStore';
import { api } from '@/lib/api';
import { cn, formatDateTime } from '@/lib/utils';

type Level = 'ok' | 'warning' | 'error' | 'disabled';

export type SummaryProblem =
  | { kind: 'check'; key: string; status: Level; message: string | null }
  | { kind: 'backup'; status: Level; problems: string[] }
  | { kind: 'job'; name: string; message: string | null }
  | { kind: 'stale' };

export interface SystemSummary {
  overall: Level;
  checkedAt: string | null;
  problems: SummaryProblem[];
}

export const SYSTEM_SUMMARY_KEY = ['system-status-summary'];

// Grey when everything works, yellow or red when something needs the admin. Admins only.
export function SystemStatusIndicator() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const canManage = useCan()('settings', 'manage');

  const { data } = useQuery({
    queryKey: SYSTEM_SUMMARY_KEY,
    queryFn: () => api.get<SystemSummary>('/settings/system-status/summary'),
    enabled: canManage,
    // Changes arrive over the WebSocket; this only covers a missed push
    refetchInterval: 5 * 60 * 1000,
    staleTime: 60 * 1000,
  });

  if (!canManage) return null;

  const level = data?.overall ?? 'ok';
  const problem = level === 'warning' || level === 'error';
  const iconColor = level === 'error'
    ? 'text-destructive'
    : level === 'warning' ? 'text-yellow-600 dark:text-yellow-400' : '';

  const row = (p: SummaryProblem, i: number) => {
    const severity = p.kind === 'job' ? 'error' : p.kind === 'stale' ? 'warning' : p.status;
    const Icon = severity === 'error' ? XCircle : AlertTriangle;
    const color = severity === 'error' ? 'text-destructive' : 'text-yellow-600 dark:text-yellow-400';
    let title = '';
    let details: string[] = [];
    switch (p.kind) {
      case 'check': title = t(`health.checks.${p.key}`); details = p.message ? [p.message] : []; break;
      case 'backup': title = t('health.backup.title'); details = p.problems.map((k) => t(k)); break;
      case 'job': title = t(`health.jobs.names.${p.name}`, { defaultValue: p.name }); details = [p.message ?? t('health.indicator.jobFailing')]; break;
      case 'stale': title = t('health.indicator.stale'); break;
    }
    return (
      <div key={i} className="flex items-start gap-2 px-2 py-1.5">
        <Icon className={cn('h-4 w-4 shrink-0 mt-0.5', color)} />
        <div className="min-w-0">
          <p className="text-sm">{title}</p>
          {details.map((d, j) => <p key={j} className="text-xs text-muted-foreground break-words line-clamp-3">{d}</p>)}
        </div>
      </div>
    );
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="relative" title={t('health.indicator.title')}>
          <Activity className={cn('h-4 w-4', iconColor)} />
          {problem && (
            <span className={cn(
              'absolute top-1.5 right-1.5 h-2 w-2 rounded-full',
              level === 'error' ? 'bg-destructive' : 'bg-yellow-500',
            )} />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80">
        <DropdownMenuLabel>{t('health.indicator.title')}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {problem && data ? (
          <div className="max-h-80 overflow-y-auto">{data.problems.map(row)}</div>
        ) : (
          <div className="flex items-center gap-2 px-2 py-2 text-sm">
            <CheckCircle2 className="h-4 w-4 text-green-600 dark:text-green-400" />
            {t('health.indicator.allOk')}
          </div>
        )}
        <p className="px-2 pb-1.5 text-xs text-muted-foreground">
          {data?.checkedAt ? t('health.indicator.lastChecked', { time: formatDateTime(data.checkedAt) }) : t('health.indicator.notChecked')}
        </p>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => navigate('/settings?tab=status')}>
          {t('health.indicator.open')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
