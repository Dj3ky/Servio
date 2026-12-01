import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import type { PayrollAllowances } from '@servio/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { kimaiErrorMessage } from '../kimai';

interface Row { kmPerDay: string; meal: boolean }

// Accepts both "0,18" and "0.18"; null when not a number in range
function parseNumber(value: string, max: number): number | null {
  const n = Number(value.trim().replace(',', '.'));
  return value.trim() !== '' && Number.isFinite(n) && n >= 0 && n <= max ? n : null;
}

const show = (n: number) => String(n).replace('.', ',');

// Travel and meal allowances: rates for everyone, and kilometres per working day for each employee.
// `employees` must be a stable array (e.g. straight from the query), or the inputs reset on every render.
export function PayrollAllowancesDialog({ open, onClose, employees }: {
  open: boolean;
  onClose: () => void;
  employees: { kimaiUserId: number; name: string }[];
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery<PayrollAllowances>({
    queryKey: ['pm-payroll-allowances'],
    queryFn: () => api.get('/pm/payroll/allowances'),
    enabled: open,
  });

  const [kmRate, setKmRate] = useState('');
  const [mealRate, setMealRate] = useState('');
  const [minHours, setMinHours] = useState('');
  const [rows, setRows] = useState<Map<number, Row>>(new Map());

  useEffect(() => {
    if (!data || !open) return;
    setKmRate(show(data.kmRate));
    setMealRate(show(data.mealRate));
    setMinHours(show(data.minHoursForDay));
    const saved = new Map(data.employees.map(e => [e.kimaiUserId, e]));
    setRows(new Map(employees.map(e => {
      const s = saved.get(e.kimaiUserId);
      return [e.kimaiUserId, { kmPerDay: show(s?.kmPerDay ?? 0), meal: s?.meal ?? true }];
    })));
  }, [data, open, employees]);

  const km = parseNumber(kmRate, 10);
  const meal = parseNumber(mealRate, 100);
  const hours = parseNumber(minHours, 12);
  const rowValues = [...rows].map(([kimaiUserId, r]) => ({ kimaiUserId, kmPerDay: parseNumber(r.kmPerDay, 2000), meal: r.meal }));
  const valid = km !== null && meal !== null && hours !== null && rowValues.every(r => r.kmPerDay !== null);

  const save = useMutation({
    mutationFn: () => {
      // People not in this month's list keep what was saved for them
      const shown = new Set(rows.keys());
      const others = (data?.employees ?? []).filter(e => !shown.has(e.kimaiUserId));
      return api.put('/pm/payroll/allowances', {
        kmRate: km,
        mealRate: meal,
        minHoursForDay: hours,
        employees: [...others, ...rowValues.map(r => ({ ...r, kmPerDay: r.kmPerDay! }))],
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pm-payroll-allowances'] });
      qc.invalidateQueries({ queryKey: ['pm-payroll'] });
      toast.success(t('settings.saved'));
      onClose();
    },
    onError: err => toast.error(kimaiErrorMessage(err, t)),
  });

  const update = (id: number, patch: Partial<Row>) =>
    setRows(prev => new Map(prev).set(id, { ...prev.get(id)!, ...patch }));

  const field = (label: string, value: string, set: (v: string) => void, suffix: string, invalid: boolean) => (
    <div className="space-y-1">
      <label className="text-sm font-medium">{label}</label>
      <div className="flex items-center gap-2">
        <Input className="w-28" inputMode="decimal" value={value} onChange={e => set(e.target.value)} aria-invalid={invalid} />
        <span className="text-sm text-muted-foreground">{suffix}</span>
      </div>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={o => { if (!o && !save.isPending) onClose(); }}>
      <DialogContent className="max-w-2xl max-h-[90vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>{t('payroll.allowances.title')}</DialogTitle>
          <p className="text-sm text-muted-foreground">{t('payroll.allowances.desc')}</p>
        </DialogHeader>

        {isLoading && <p className="text-sm text-muted-foreground py-4">{t('common.loading')}</p>}
        {error && <p className="text-sm text-destructive py-4">{kimaiErrorMessage(error, t)}</p>}

        {data && (
          <div className="flex-1 min-h-0 overflow-y-auto space-y-5 pr-1">
            <div className="grid gap-4 sm:grid-cols-3">
              {field(t('payroll.allowances.kmRate'), kmRate, setKmRate, '€ / km', km === null)}
              {field(t('payroll.allowances.mealRate'), mealRate, setMealRate, t('payroll.allowances.perDay'), meal === null)}
              {field(t('payroll.allowances.minHours'), minHours, setMinHours, 'h', hours === null)}
            </div>
            <p className="text-xs text-muted-foreground">{t('payroll.allowances.minHoursHint')}</p>

            <div className="border rounded-md">
              <div className="grid grid-cols-[1fr_auto_auto] gap-4 px-3 py-2 border-b bg-muted/40 text-xs font-medium text-muted-foreground">
                <span>{t('payroll.employee')}</span>
                <span className="w-32">{t('payroll.allowances.kmPerDay')}</span>
                <span className="w-24 text-center">{t('payroll.allowances.meal')}</span>
              </div>
              {employees.length === 0 && <p className="text-sm text-muted-foreground p-3">{t('payroll.noEmployees')}</p>}
              {employees.map(e => {
                const row = rows.get(e.kimaiUserId);
                if (!row) return null;
                return (
                  <div key={e.kimaiUserId} className="grid grid-cols-[1fr_auto_auto] items-center gap-4 px-3 py-1.5 border-b last:border-b-0">
                    <span className="text-sm truncate">{e.name}</span>
                    <div className="w-32 flex items-center gap-1.5">
                      <Input
                        className="h-8 w-20"
                        inputMode="decimal"
                        value={row.kmPerDay}
                        onChange={ev => update(e.kimaiUserId, { kmPerDay: ev.target.value })}
                        aria-invalid={parseNumber(row.kmPerDay, 2000) === null}
                      />
                      <span className="text-xs text-muted-foreground">km</span>
                    </div>
                    <div className="w-24 flex justify-center">
                      <Checkbox checked={row.meal} onCheckedChange={v => update(e.kimaiUserId, { meal: v === true })} />
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">{t('payroll.allowances.kmHint')}</p>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>{t('common.cancel')}</Button>
          <Button onClick={() => save.mutate()} disabled={!data || !valid || save.isPending}>
            {save.isPending ? t('common.loading') : t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
