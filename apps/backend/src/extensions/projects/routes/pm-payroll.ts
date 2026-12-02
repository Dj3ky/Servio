import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { payrollAllowancesSchema, payrollSettingsSchema } from '@servio/shared';
import { db } from '../../../db';
import { pmKimaiConfig } from '../schema';
import { requireRole } from '../../../middleware/role';
import { createAuditLog, diffRecords } from '../../../utils/audit';
import { KimaiError, listKimaiActivities, listKimaiUsers, requireKimaiConnection } from '../kimai';
import {
  buildPayrollReport,
  buildPayrollYear,
  generatePayrollPdf,
  generatePayrollXlsx,
  generatePayrollYearPdf,
  generatePayrollYearXlsx,
  loadPayrollAllowances,
  loadPayrollSettings,
  payrollFilename,
  payrollYearFilename,
} from '../payroll';

// Payroll hours report for the accountant: monthly work and absence hours per employee, from Kimai

const router = Router();

function handle(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch((err) => {
      if (err instanceof KimaiError) {
        res.status(err.status).json({ error: err.code, details: err.details?.length ? { kimai: err.details } : undefined });
        return;
      }
      next(err);
    });
  };
}

const periodSchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
});

function period(req: Request, res: Response) {
  const parsed = periodSchema.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: 'errors.validation' }); return null; }
  return parsed.data;
}

const lang = (req: Request) => (req.query.lang === 'en' ? 'en' : 'sl');

// --- Settings (which activities are absences, who is left out) ---

router.get('/settings', requireRole('settings', 'manage'), handle(async (_req, res) => {
  const connection = await requireKimaiConnection();
  const [settings, activities] = await Promise.all([loadPayrollSettings(), listKimaiActivities(connection)]);
  // Without view_user in Kimai the list can't be read; the report then falls back to people with entries
  const users = await listKimaiUsers(connection).catch((err) => {
    if (err instanceof KimaiError && err.code === 'errors.kimai_forbidden') return null;
    throw err;
  });
  res.json({
    settings,
    activities: activities.map((a) => ({ id: a.id, name: a.name, projectName: a.parentTitle ?? null, visible: a.visible ?? true })),
    users: users?.map((u) => ({ id: u.id, name: u.alias || u.username, username: u.username })) ?? null,
  });
}));

router.put('/settings', requireRole('settings', 'manage'), handle(async (req, res) => {
  const parsed = payrollSettingsSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'errors.validation', details: parsed.error.flatten().fieldErrors }); return; }

  const next = { ...parsed.data, infoActivityIds: [...new Set(parsed.data.infoActivityIds)] };
  const before = await loadPayrollSettings();
  const [updated] = await db.update(pmKimaiConfig)
    .set({ payrollConfig: next, updatedAt: new Date() })
    .returning({ id: pmKimaiConfig.id });
  if (!updated) throw new KimaiError('errors.kimai_not_configured', 409);

  const flat = (s: typeof before) => ({
    absenceActivities: s.absenceActivities.map((a) => `${a.activityId}:${a.type}`).sort().join(', '),
    excludedUserIds: [...s.excludedUserIds].sort((a, b) => a - b).join(', '),
    hoursPerDay: s.hoursPerDay,
    infoActivityIds: [...s.infoActivityIds].sort((a, b) => a - b).join(', '),
  });
  await createAuditLog({
    userId: req.auth!.userId,
    userEmail: req.auth!.email,
    action: 'update',
    entityType: 'settings',
    payload: { section: 'payroll', changes: diffRecords(flat(before), flat(next), ['absenceActivities', 'excludedUserIds', 'hoursPerDay', 'infoActivityIds']) },
    req,
  });
  res.json({ success: true });
}));

// --- Travel and meal allowances (set by the accountant, so payroll access is enough) ---

router.get('/allowances', requireRole('payroll', 'access'), handle(async (_req, res) => {
  res.json(await loadPayrollAllowances());
}));

router.put('/allowances', requireRole('payroll', 'access'), handle(async (req, res) => {
  const parsed = payrollAllowancesSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'errors.validation', details: parsed.error.flatten().fieldErrors }); return; }

  // One entry per person; the last one wins
  const employees = [...new Map(parsed.data.employees.map((e) => [e.kimaiUserId, e])).values()];
  const next = { ...parsed.data, employees };

  const before = await loadPayrollAllowances();
  const [updated] = await db.update(pmKimaiConfig)
    .set({ payrollAllowances: next, updatedAt: new Date() })
    .returning({ id: pmKimaiConfig.id });
  if (!updated) throw new KimaiError('errors.kimai_not_configured', 409);

  const flat = (a: typeof before) => ({
    mealRate: a.mealRate,
    minHoursForDay: a.minHoursForDay,
    employees: [...a.employees].sort((x, y) => x.kimaiUserId - y.kimaiUserId)
      .map((e) => `${e.kimaiUserId}:${e.travelPerDay}€${e.meal ? '' : ':no-meal'}`).join(', '),
    manualEmployees: a.manualEmployees.map((m) => `${m.firstName} ${m.lastName}`).join(', '),
  });
  await createAuditLog({
    userId: req.auth!.userId,
    userEmail: req.auth!.email,
    action: 'update',
    entityType: 'settings',
    payload: { section: 'payroll_allowances', changes: diffRecords(flat(before), flat(next), ['mealRate', 'minHoursForDay', 'employees', 'manualEmployees']) },
    req,
  });
  res.json({ success: true });
}));

// --- Report ---

router.get('/report', requireRole('payroll', 'access'), handle(async (req, res) => {
  const p = period(req, res);
  if (!p) return;
  res.json(await buildPayrollReport(p.year, p.month));
}));

router.get('/report/xlsx', requireRole('payroll', 'access'), handle(async (req, res) => {
  const p = period(req, res);
  if (!p) return;
  const report = await buildPayrollReport(p.year, p.month);
  const file = await generatePayrollXlsx(report, lang(req));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${payrollFilename(report, 'xlsx')}"`);
  res.send(file);
}));

router.get('/report/pdf', requireRole('payroll', 'access'), handle(async (req, res) => {
  const p = period(req, res);
  if (!p) return;
  const report = await buildPayrollReport(p.year, p.month);
  const file = await generatePayrollPdf(report, lang(req));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${payrollFilename(report, 'pdf')}"`);
  res.send(file);
}));

// --- Year: each employee month by month ---

const yearSchema = z.object({ year: z.coerce.number().int().min(2000).max(2100) });

function yearOf(req: Request, res: Response) {
  const parsed = yearSchema.safeParse(req.query);
  if (!parsed.success) { res.status(400).json({ error: 'errors.validation' }); return null; }
  return parsed.data.year;
}

router.get('/year', requireRole('payroll', 'access'), handle(async (req, res) => {
  const year = yearOf(req, res);
  if (year === null) return;
  res.json(await buildPayrollYear(year));
}));

router.get('/year/xlsx', requireRole('payroll', 'access'), handle(async (req, res) => {
  const year = yearOf(req, res);
  if (year === null) return;
  const report = await buildPayrollYear(year);
  const file = await generatePayrollYearXlsx(report, lang(req));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${payrollYearFilename(report, 'xlsx')}"`);
  res.send(file);
}));

router.get('/year/pdf', requireRole('payroll', 'access'), handle(async (req, res) => {
  const year = yearOf(req, res);
  if (year === null) return;
  const report = await buildPayrollYear(year);
  const file = await generatePayrollYearPdf(report, lang(req));
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${payrollYearFilename(report, 'pdf')}"`);
  res.send(file);
}));

export default router;
