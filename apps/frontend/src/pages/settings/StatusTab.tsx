import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  Activity, AlertTriangle, Archive, CheckCircle2, Clock, Cpu, MinusCircle, RefreshCw, XCircle,
} from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { api } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { SYSTEM_SUMMARY_KEY } from '@/components/layout/SystemStatusIndicator';
import { cn, formatDateTime } from '@/lib/utils';
import { formatBytes } from './shared';

type Level = 'ok' | 'warning' | 'error' | 'disabled';

type BackupWarning =
  | { code: 'sql_missing' | 'dump_incomplete' | 'uploads_missing' }
  | { code: 'tables_missing' | 'rows_gone'; tables: string[] }
  | { code: 'size_drop'; size: number; previousSize: number }
  | { code: 'check_failed'; message: string };

interface SystemStatus {
  checkedAt: string;
  overall: Level;
  checks: { key: string; status: Level; message?: string | null; info?: Record<string, string | number | boolean | null>; durationMs?: number }[];
  backup: {
    status: Level;
    problems: string[];
    enabled: boolean;
    toNas: boolean;
    newestFile: string | null;
    newestAt: string | null;
    newestSize: number | null;
    lastError: string | null;
    lastNasCopyAt: string | null;
    lastNasError: string | null;
    checkOk: boolean | null;
    checkedFile: string | null;
    warnings: BackupWarning[];
    rowCounts: Record<string, number> | null;
  };
  jobs: {
    name: string; schedule: string; status: Level; running: boolean;
    lastStartedAt: string | null; lastDurationMs: number | null; lastOk: boolean | null; lastError: string | null; lastErrorAt: string | null;
  }[];
  app: { version: string | null; uptimeSeconds: number; nodeVersion: string; memoryMb: number };
}

const LEVEL_ICON: Record<Level, React.ComponentType<{ className?: string }>> = {
  ok: CheckCircle2, warning: AlertTriangle, error: XCircle, disabled: MinusCircle,
};
const LEVEL_COLOR: Record<Level, string> = {
  ok: 'text-green-600 dark:text-green-400',
  warning: 'text-yellow-600 dark:text-yellow-400',
  error: 'text-destructive',
  disabled: 'text-muted-foreground/60',
};
const LEVEL_BADGE: Record<Level, 'success' | 'warning' | 'destructive' | 'secondary'> = {
  ok: 'success', warning: 'warning', error: 'destructive', disabled: 'secondary',
};

function LevelIcon({ level, className }: { level: Level; className?: string }) {
  const Icon = LEVEL_ICON[level];
  return <Icon className={cn('h-4 w-4 shrink-0', LEVEL_COLOR[level], className)} />;
}

function duration(seconds: number) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${m} min`;
}

const age = (iso: string) => duration(Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000));

const ms = (v: number) => (v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(1)} s`);

export function StatusTab() {
  const { t } = useTranslation();
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: ['system-status'],
    queryFn: async () => {
      const status = await api.get<SystemStatus>('/settings/system-status');
      // The live check also refreshed the top bar indicator's data
      queryClient.invalidateQueries({ queryKey: SYSTEM_SUMMARY_KEY });
      return status;
    },
    // Live checks contact every service, so only on opening and on request
    staleTime: 0,
    refetchOnWindowFocus: false,
  });

  const warningText = (w: BackupWarning) => {
    switch (w.code) {
      case 'tables_missing':
      case 'rows_gone': return t(`health.warnings.${w.code}`, { tables: w.tables.join(', ') });
      case 'size_drop': return t('health.warnings.size_drop', { size: formatBytes(w.size), previous: formatBytes(w.previousSize) });
      case 'check_failed': return t('health.warnings.check_failed', { message: w.message });
      default: return t(`health.warnings.${w.code}`);
    }
  };

  const checkInfo = (c: SystemStatus['checks'][number]) => {
    const i = c.info ?? {};
    switch (c.key) {
      case 'database': return [i.version, typeof i.sizeBytes === 'number' ? formatBytes(i.sizeBytes) : null].filter(Boolean).join(' · ');
      case 'smb': return [i.host, i.share].filter(Boolean).join(' / ');
      case 'kimai': return [i.url, i.version ? `v${i.version}` : null].filter(Boolean).join(' · ');
      case 'disk': return typeof i.freeBytes === 'number' && typeof i.totalBytes === 'number'
        ? t('health.free', { free: formatBytes(i.freeBytes), total: formatBytes(i.totalBytes) })
        : '';
      default: return '';
    }
  };

  const header = (
    <Card>
      <CardContent className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-6">
        <div className="flex items-center gap-3">
          {data ? <LevelIcon level={data.overall} className="h-6 w-6" /> : <Activity className="h-6 w-6 text-muted-foreground" />}
          <div>
            <p className="font-medium">
              {data ? t(`health.overall.${data.overall === 'disabled' ? 'ok' : data.overall}`) : t('health.tab')}
            </p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {isFetching ? t('health.checking') : data ? t('health.checkedAt', { time: formatDateTime(data.checkedAt) }) : t('health.desc')}
            </p>
          </div>
        </div>
        <Button variant="outline" onClick={() => refetch()} disabled={isFetching} className="shrink-0">
          <RefreshCw className={cn('h-4 w-4 mr-2', isFetching && 'animate-spin')} />
          {isFetching ? t('health.checking') : t('health.refresh')}
        </Button>
      </CardContent>
    </Card>
  );

  if (!data) {
    return (
      <>
        {header}
        {isError && <p className="text-sm text-destructive">{t('health.loadFailed')}</p>}
      </>
    );
  }

  const { backup } = data;

  return (
    <>
      {header}

      {/* Connections */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-base">{t('health.connections')}</CardTitle>
          </div>
          <CardDescription>{t('health.connectionsDesc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="divide-y rounded-md border">
            {data.checks.map((c) => (
              <div key={c.key} className="px-3 py-2.5">
                <div className="flex items-center gap-3">
                  <LevelIcon level={c.status} />
                  <span className="text-sm flex-1 min-w-0">{t(`health.checks.${c.key}`)}</span>
                  <span className="text-xs text-muted-foreground truncate hidden sm:block max-w-[45%]">{checkInfo(c)}</span>
                  {c.status === 'disabled'
                    ? <span className="text-xs text-muted-foreground shrink-0">{t('health.level.disabled')}</span>
                    : c.durationMs !== undefined && <span className="text-xs text-muted-foreground/60 shrink-0 tabular-nums">{ms(c.durationMs)}</span>}
                </div>
                {c.message && c.status !== 'ok' && (
                  <p className="text-xs text-destructive font-mono mt-1 ml-7 break-words">{c.message}</p>
                )}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Backups */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Archive className="h-4 w-4 text-muted-foreground" />
              <CardTitle className="text-base">{t('health.backup.title')}</CardTitle>
              <Badge variant={LEVEL_BADGE[backup.status]}>{t(`health.level.${backup.status}`)}</Badge>
            </div>
            <Button variant="ghost" size="sm" asChild>
              <Link to="?tab=backup" replace>{t('health.backup.open')}</Link>
            </Button>
          </div>
          <CardDescription>{t('health.backup.desc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {backup.problems.length > 0 && (
            <ul className="space-y-1">
              {backup.problems.map((p) => (
                <li key={p} className="flex items-center gap-2 text-sm">
                  <LevelIcon level={p.endsWith('disabled') || p.endsWith('checkFailed') || p.endsWith('nasFailed') ? 'warning' : 'error'} />
                  {t(p)}
                </li>
              ))}
            </ul>
          )}

          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
            <dt className="text-muted-foreground">{t('health.backup.newest')}</dt>
            <dd className="min-w-0">
              {backup.newestFile && backup.newestAt ? (
                <>
                  <span className="font-mono text-xs break-all">{backup.newestFile}</span>
                  <span className="text-xs text-muted-foreground ml-2">
                    {formatBytes(backup.newestSize ?? 0)} · {t('health.backup.ago', { age: age(backup.newestAt) })}
                  </span>
                </>
              ) : <span className="text-muted-foreground">{t('health.backup.none')}</span>}
            </dd>

            {backup.newestFile && (
              <>
                <dt className="text-muted-foreground">{t('health.backup.check')}</dt>
                <dd>
                  {backup.checkedFile !== backup.newestFile || backup.checkOk === null ? (
                    <span className="text-muted-foreground">{t('health.backup.checkNotYet')}</span>
                  ) : backup.checkOk ? (
                    <span className="flex items-center gap-1.5"><LevelIcon level="ok" />{t('health.backup.checkOk')}</span>
                  ) : (
                    <ul className="space-y-0.5">
                      {backup.warnings.map((w, i) => (
                        <li key={i} className="flex items-start gap-1.5"><LevelIcon level="warning" className="mt-0.5" />{warningText(w)}</li>
                      ))}
                    </ul>
                  )}
                </dd>
              </>
            )}

            {backup.toNas && (
              <>
                <dt className="text-muted-foreground">{t('health.backup.nas')}</dt>
                <dd>
                  {backup.lastNasError
                    ? <span className="text-xs text-destructive font-mono break-words">{backup.lastNasError}</span>
                    : backup.lastNasCopyAt
                      ? t('health.backup.nasOk', { time: formatDateTime(backup.lastNasCopyAt) })
                      : <span className="text-muted-foreground">—</span>}
                </dd>
              </>
            )}

            {backup.lastError && (
              <>
                <dt className="text-muted-foreground">{t('health.backup.lastError')}</dt>
                <dd className="text-xs text-destructive font-mono break-words">{backup.lastError}</dd>
              </>
            )}

            {backup.rowCounts && backup.checkedFile === backup.newestFile && Object.keys(backup.rowCounts).length > 0 && (
              <>
                <dt className="text-muted-foreground">{t('health.backup.rows')}</dt>
                <dd className="text-xs text-muted-foreground">
                  {Object.entries(backup.rowCounts).map(([table, n]) => `${table} ${n}`).join(' · ')}
                </dd>
              </>
            )}
          </dl>
        </CardContent>
      </Card>

      {/* Background jobs */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-base">{t('health.jobs.title')}</CardTitle>
          </div>
          <CardDescription>{t('health.jobs.desc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="divide-y rounded-md border">
            {data.jobs.map((j) => (
              <div key={j.name} className="px-3 py-2.5">
                <div className="flex items-center gap-3">
                  <LevelIcon level={j.status} />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm">{t(`health.jobs.names.${j.name}`, { defaultValue: j.name })}</p>
                    <p className="text-xs text-muted-foreground font-mono">{j.schedule}</p>
                  </div>
                  <div className="text-right text-xs text-muted-foreground shrink-0">
                    {j.running ? t('health.jobs.running')
                      : j.lastStartedAt ? (
                        <>
                          <p>{formatDateTime(j.lastStartedAt)}</p>
                          {j.lastDurationMs !== null && <p className="text-muted-foreground/60 tabular-nums">{ms(j.lastDurationMs)}</p>}
                        </>
                      ) : t('health.jobs.never')}
                  </div>
                </div>
                {j.lastOk === false && j.lastError && (
                  <p className="text-xs text-destructive font-mono mt-1 ml-7 break-words">{j.lastError}</p>
                )}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Server */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-base">{t('health.app.title')}</CardTitle>
          </div>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
            <div><dt className="text-xs text-muted-foreground">{t('health.app.version')}</dt><dd className="font-mono">{data.app.version ?? '—'}</dd></div>
            <div><dt className="text-xs text-muted-foreground">{t('health.app.uptime')}</dt><dd>{duration(data.app.uptimeSeconds)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">{t('health.app.node')}</dt><dd className="font-mono">{data.app.nodeVersion}</dd></div>
            <div><dt className="text-xs text-muted-foreground">{t('health.app.memory')}</dt><dd>{data.app.memoryMb} MB</dd></div>
          </dl>
        </CardContent>
      </Card>
    </>
  );
}
