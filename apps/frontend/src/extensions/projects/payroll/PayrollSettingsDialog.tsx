import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Search } from 'lucide-react';
import { payrollAbsenceTypes, type PayrollAbsenceType, type PayrollSettings } from '@servio/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { kimaiErrorMessage } from '../kimai';

interface SettingsData {
  settings: PayrollSettings;
  activities: { id: number; name: string; projectName: string | null; visible: boolean }[];
  // null: Kimai did not allow reading its users
  users: { id: number; name: string; username: string }[] | null;
}

const WORK = 'work';
const MAX_SHOWN = 200;

// Which Kimai activities are absences of which kind, who is left out, and hours per working day
export function PayrollSettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery<SettingsData>({
    queryKey: ['pm-payroll-settings'],
    queryFn: () => api.get('/pm/payroll/settings'),
    enabled: open,
    retry: false,
  });

  const [types, setTypes] = useState<Map<number, PayrollAbsenceType>>(new Map());
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  // Activities shown as their own column, for information only
  const [info, setInfo] = useState<Set<number>>(new Set());
  const [hoursPerDay, setHoursPerDay] = useState('8');
  const [search, setSearch] = useState('');
  const [onlyMarked, setOnlyMarked] = useState(false);

  useEffect(() => {
    if (!data || !open) return;
    setTypes(new Map(data.settings.absenceActivities.map(a => [a.activityId, a.type])));
    setExcluded(new Set(data.settings.excludedUserIds));
    setInfo(new Set(data.settings.infoActivityIds ?? []));
    setHoursPerDay(String(data.settings.hoursPerDay));
    setSearch('');
    setOnlyMarked(data.settings.absenceActivities.length + (data.settings.infoActivityIds?.length ?? 0) > 0);
  }, [data, open]);

  const isMarked = (id: number) => types.has(id) || info.has(id);
  const markedCount = (data?.activities ?? []).filter(a => isMarked(a.id)).length;

  const term = search.trim().toLowerCase();
  const activities = useMemo(() => {
    const list = (data?.activities ?? []).filter(a =>
      (!onlyMarked || types.has(a.id) || info.has(a.id)) &&
      (!term || a.name.toLowerCase().includes(term) || a.projectName?.toLowerCase().includes(term)));
    // Saved ones first, so they are easy to check. Sorted by the saved state, so a row doesn't jump while being changed.
    const saved = new Set([...(data?.settings.absenceActivities.map(a => a.activityId) ?? []), ...(data?.settings.infoActivityIds ?? [])]);
    return list.sort((a, b) => Number(saved.has(b.id)) - Number(saved.has(a.id)));
  }, [data, term, onlyMarked, types, info]);

  function toggleInfo(id: number, on: boolean) {
    setInfo(prev => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  const hours = Number(hoursPerDay.replace(',', '.'));
  const hoursValid = Number.isFinite(hours) && hours >= 1 && hours <= 12;

  const tooManyInfo = info.size > 50;

  const save = useMutation({
    mutationFn: () => api.put('/pm/payroll/settings', {
      absenceActivities: [...types].map(([activityId, type]) => ({ activityId, type })),
      excludedUserIds: [...excluded],
      hoursPerDay: hours,
      infoActivityIds: [...info],
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pm-payroll-settings'] });
      qc.invalidateQueries({ queryKey: ['pm-payroll'] });
      toast.success(t('settings.saved'));
      onClose();
    },
    onError: err => toast.error(kimaiErrorMessage(err, t)),
  });

  function setType(id: number, value: string) {
    setTypes(prev => {
      const next = new Map(prev);
      if (value === WORK) next.delete(id);
      else next.set(id, value as PayrollAbsenceType);
      return next;
    });
  }

  function toggleUser(id: number, include: boolean) {
    setExcluded(prev => {
      const next = new Set(prev);
      if (include) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <Dialog open={open} onOpenChange={o => { if (!o && !save.isPending) onClose(); }}>
      <DialogContent className="max-w-3xl max-h-[90vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>{t('payroll.settings.title')}</DialogTitle>
          <p className="text-sm text-muted-foreground">{t('payroll.settings.desc')}</p>
        </DialogHeader>

        {isLoading && <p className="text-sm text-muted-foreground py-4">{t('common.loading')}</p>}
        {error && <p className="text-sm text-destructive py-4">{kimaiErrorMessage(error, t)}</p>}

        {data && (
          <div className="flex-1 min-h-0 overflow-y-auto space-y-6 pr-1">
            <section className="space-y-2">
              <h3 className="text-sm font-semibold">{t('payroll.settings.activities')}</h3>
              <p className="text-xs text-muted-foreground">{t('payroll.settings.activitiesHint')}</p>
              <div className="flex flex-wrap items-center gap-3">
                <div className="relative flex-1 min-w-[200px]">
                  <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                  <Input className="pl-8" placeholder={t('common.search')} value={search} onChange={e => setSearch(e.target.value)} />
                </div>
                <label className="flex items-center gap-2 text-sm cursor-pointer">
                  <Checkbox checked={onlyMarked} onCheckedChange={v => setOnlyMarked(v === true)} />
                  {t('payroll.settings.onlyMarked', { count: markedCount })}
                </label>
              </div>
              <div className="border rounded-md divide-y">
                <div className="flex items-center gap-3 px-3 py-1.5 bg-muted/40 text-xs font-medium text-muted-foreground">
                  <span className="flex-1">{t('payroll.settings.activity')}</span>
                  <span className="w-20 text-center" title={t('payroll.settings.showColumnHint')}>{t('payroll.settings.showColumn')}</span>
                  <span className="w-56">{t('payroll.settings.countsAs')}</span>
                </div>
                {activities.length === 0 && <p className="text-sm text-muted-foreground p-3">{t('payroll.settings.noActivities')}</p>}
                {activities.slice(0, MAX_SHOWN).map(a => (
                  <div key={a.id} className="flex items-center gap-3 px-3 py-1.5">
                    <div className="flex-1 min-w-0">
                      <div className="text-sm truncate">{a.name}{!a.visible && <span className="text-muted-foreground"> ({t('payroll.settings.hidden')})</span>}</div>
                      <div className="text-xs text-muted-foreground truncate">{a.projectName ?? t('payroll.settings.globalActivity')}</div>
                    </div>
                    <div className="w-20 flex justify-center">
                      <Checkbox
                        checked={info.has(a.id)}
                        onCheckedChange={v => toggleInfo(a.id, v === true)}
                        title={t('payroll.settings.showColumnHint')}
                        aria-label={`${t('payroll.settings.showColumn')}: ${a.name}`}
                      />
                    </div>
                    <Select value={types.get(a.id) ?? WORK} onValueChange={v => setType(a.id, v)}>
                      <SelectTrigger className="w-56 h-8 text-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={WORK}>{t('payroll.work')}</SelectItem>
                        {payrollAbsenceTypes.map(type => (
                          <SelectItem key={type} value={type}>{t(`payroll.types.${type}`)}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ))}
                {activities.length > MAX_SHOWN && (
                  <p className="text-xs text-muted-foreground p-3">{t('payroll.settings.moreActivities', { count: activities.length - MAX_SHOWN })}</p>
                )}
              </div>
            </section>

            <section className="space-y-2">
              <h3 className="text-sm font-semibold">{t('payroll.settings.users')}</h3>
              {data.users === null ? (
                <p className="text-xs text-amber-600 dark:text-amber-400">{t('payroll.usersFromEntriesOnly')}</p>
              ) : (
                <>
                  <p className="text-xs text-muted-foreground">{t('payroll.settings.usersHint')}</p>
                  <div className="grid gap-1 sm:grid-cols-2 border rounded-md p-3">
                    {data.users.map(u => (
                      <label key={u.id} className="flex items-center gap-2 text-sm cursor-pointer">
                        <Checkbox checked={!excluded.has(u.id)} onCheckedChange={v => toggleUser(u.id, v === true)} />
                        <span className="truncate">{u.name}{u.name !== u.username && <span className="text-muted-foreground"> ({u.username})</span>}</span>
                      </label>
                    ))}
                  </div>
                </>
              )}
            </section>

            <section className="space-y-1">
              <label className="text-sm font-semibold" htmlFor="payroll-hours-per-day">{t('payroll.settings.hoursPerDay')}</label>
              <Input
                id="payroll-hours-per-day"
                className="w-24"
                inputMode="decimal"
                value={hoursPerDay}
                onChange={e => setHoursPerDay(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">{t('payroll.settings.hoursPerDayHint')}</p>
            </section>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>{t('common.cancel')}</Button>
          <Button onClick={() => save.mutate()} disabled={!data || !hoursValid || tooManyInfo || save.isPending}>
            {save.isPending ? t('common.loading') : t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
