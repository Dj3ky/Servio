import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Plus, Trash2 } from 'lucide-react';
import type { PayrollAllowances } from '@servio/shared';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { kimaiErrorMessage } from '../kimai';

interface Person { firstName: string; lastName: string }

// People who are not in Kimai: the monthly export gets an empty table for each, to fill in by hand.
// Saved with the allowances, so the accountant can edit it.
export function ManualEmployeesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data, error, isLoading } = useQuery<PayrollAllowances>({
    queryKey: ['pm-payroll-allowances'],
    queryFn: () => api.get('/pm/payroll/allowances'),
    enabled: open,
  });

  const [people, setPeople] = useState<Person[]>([]);

  useEffect(() => {
    if (!data || !open) return;
    setPeople(data.manualEmployees.length > 0 ? data.manualEmployees : [{ firstName: '', lastName: '' }]);
  }, [data, open]);

  // Fully empty rows are dropped on save; a row with only one name filled in blocks saving
  const filled = people.filter(p => p.firstName.trim() || p.lastName.trim());
  const incomplete = filled.some(p => !p.firstName.trim() || !p.lastName.trim());

  const save = useMutation({
    mutationFn: () => api.put('/pm/payroll/allowances', {
      ...data,
      manualEmployees: filled.map(p => ({ firstName: p.firstName.trim(), lastName: p.lastName.trim() })),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['pm-payroll-allowances'] });
      qc.invalidateQueries({ queryKey: ['pm-payroll'] });
      toast.success(t('settings.saved'));
      onClose();
    },
    onError: err => toast.error(kimaiErrorMessage(err, t)),
  });

  const update = (index: number, patch: Partial<Person>) =>
    setPeople(prev => prev.map((p, i) => (i === index ? { ...p, ...patch } : p)));

  return (
    <Dialog open={open} onOpenChange={o => { if (!o && !save.isPending) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('payroll.manual.title')}</DialogTitle>
          <p className="text-sm text-muted-foreground">{t('payroll.manual.desc')}</p>
        </DialogHeader>

        {isLoading && <p className="text-sm text-muted-foreground py-4">{t('common.loading')}</p>}
        {error && <p className="text-sm text-destructive py-4">{kimaiErrorMessage(error, t)}</p>}

        {data && (
          <div className="space-y-2">
            <div className="grid grid-cols-[1fr_1fr_auto] gap-2 text-xs font-medium text-muted-foreground">
              <span>{t('payroll.manual.firstName')}</span>
              <span>{t('payroll.manual.lastName')}</span>
              <span className="w-9" />
            </div>
            {people.map((p, i) => (
              <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2">
                <Input
                  value={p.firstName}
                  maxLength={80}
                  onChange={e => update(i, { firstName: e.target.value })}
                  aria-invalid={!p.firstName.trim() && !!p.lastName.trim()}
                  aria-label={t('payroll.manual.firstName')}
                />
                <Input
                  value={p.lastName}
                  maxLength={80}
                  onChange={e => update(i, { lastName: e.target.value })}
                  aria-invalid={!p.lastName.trim() && !!p.firstName.trim()}
                  aria-label={t('payroll.manual.lastName')}
                />
                <Button
                  variant="ghost"
                  size="icon"
                  title={t('common.delete')}
                  onClick={() => setPeople(prev => prev.filter((_, j) => j !== i))}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            ))}
            <Button
              variant="outline"
              size="sm"
              disabled={people.length >= 50}
              onClick={() => setPeople(prev => [...prev, { firstName: '', lastName: '' }])}
            >
              <Plus className="h-4 w-4 mr-1.5" />{t('payroll.manual.add')}
            </Button>
            {incomplete && <p className="text-xs text-destructive">{t('payroll.manual.incomplete')}</p>}
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={save.isPending}>{t('common.cancel')}</Button>
          <Button onClick={() => save.mutate()} disabled={!data || incomplete || save.isPending}>
            {save.isPending ? t('common.loading') : t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
