import { Router, Request, Response, NextFunction } from 'express';
import { eq, sql } from 'drizzle-orm';
import { db } from '../../db';
import { settings } from '../../db/schema';
import { users } from '../../db/schema/users';
import { requireAuth } from '../../middleware/auth';
import { requireRole } from '../../middleware/role';
import { isExtensionLicensed } from '../../middleware/license';
import { updateExtensionConfigSchema } from '@servio/shared';
import pmCustomersRoutes from './routes/pm-customers';
import pmProjectsRoutes from './routes/pm-projects';
import pmMeetingsRoutes from './routes/pm-meetings';
import pmReportsRoutes from './routes/pm-reports';
import pmTasksRoutes from './routes/pm-tasks';
import pmKimaiRoutes from './routes/pm-kimai';
import pmPayrollRoutes from './routes/pm-payroll';
import { startTaskReminders } from './taskNotifications';
import { startKimaiSync } from './kimaiHours';

const FEATURE_KEY = 'projects_extension';

// Ensures pm_* tables exist at startup — mirrors the ensureSettingsColumns() pattern in server.ts.
// This runs once when the module is first imported (i.e., on every server start).
async function ensurePmTables() {
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_customers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        address TEXT,
        email TEXT,
        phone TEXT,
        contact_name TEXT,
        is_active BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_projects (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_number TEXT NOT NULL,
        name TEXT NOT NULL,
        order_date DATE,
        employee_id UUID REFERENCES users(id) ON DELETE SET NULL,
        customer_name TEXT,
        facility_name TEXT,
        priority TEXT NOT NULL DEFAULT 'medium',
        status TEXT NOT NULL DEFAULT 'active',
        start_date DATE,
        end_date DATE,
        contract_value NUMERIC(12,2),
        invoiced_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
        notes TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    // Ensure text columns exist on tables that may have been created with the old FK structure
    await db.execute(sql`ALTER TABLE pm_projects ADD COLUMN IF NOT EXISTS customer_name TEXT`);
    await db.execute(sql`ALTER TABLE pm_projects ADD COLUMN IF NOT EXISTS facility_name TEXT`);
    await db.execute(sql`ALTER TABLE pm_projects ADD COLUMN IF NOT EXISTS completed_at TIMESTAMP`);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_project_phases (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES pm_projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        order_index INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_weekly_meetings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        meeting_date DATE NOT NULL,
        notes TEXT,
        created_by_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_meeting_entries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        meeting_id UUID NOT NULL REFERENCES pm_weekly_meetings(id) ON DELETE CASCADE,
        project_id UUID NOT NULL REFERENCES pm_projects(id) ON DELETE CASCADE,
        entry_status TEXT NOT NULL DEFAULT 'in_progress',
        notes TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE(meeting_id, project_id)
      )
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_project_documents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES pm_projects(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        original_name TEXT NOT NULL,
        file_path TEXT NOT NULL,
        file_size INTEGER,
        uploaded_by_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_project_invoices (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES pm_projects(id) ON DELETE CASCADE,
        invoice_date DATE NOT NULL,
        amount NUMERIC(12,2) NOT NULL,
        notes TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_employee_order (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        sort_index INTEGER NOT NULL
      )
    `);
    // Columns from migration 0012 — re-added here because tables recreated above won't have them
    await db.execute(sql`ALTER TABLE pm_projects ADD COLUMN IF NOT EXISTS received_amount NUMERIC(12,2) NOT NULL DEFAULT 0`);
    await db.execute(sql`ALTER TABLE pm_project_invoices ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'issued'`);
    // Table from migration 0015
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_project_tasks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES pm_projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        assignee_id UUID REFERENCES users(id) ON DELETE SET NULL,
        due_date DATE,
        status TEXT NOT NULL DEFAULT 'open',
        meeting_id UUID REFERENCES pm_weekly_meetings(id) ON DELETE SET NULL,
        completed_meeting_id UUID REFERENCES pm_weekly_meetings(id) ON DELETE SET NULL,
        completed_at TIMESTAMP,
        created_by_id UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS pm_project_tasks_project_idx ON pm_project_tasks(project_id)`);
    // Reminder bookkeeping so each task is notified once per event
    await db.execute(sql`ALTER TABLE pm_project_tasks ADD COLUMN IF NOT EXISTS due_notified_at TIMESTAMP`);
    await db.execute(sql`ALTER TABLE pm_project_tasks ADD COLUMN IF NOT EXISTS overdue_notified_at TIMESTAMP`);
    // From migration 0018
    await db.execute(sql`ALTER TABLE pm_projects ADD COLUMN IF NOT EXISTS kimai_project_id INTEGER`);
    await db.execute(sql`ALTER TABLE pm_projects ADD COLUMN IF NOT EXISTS kimai_project_name TEXT`);
    await db.execute(sql`CREATE UNIQUE INDEX IF NOT EXISTS pm_projects_kimai_project_idx ON pm_projects(kimai_project_id)`);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_kimai_config (
        id INTEGER PRIMARY KEY DEFAULT 1,
        url TEXT NOT NULL,
        token_encrypted TEXT NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    // From migration 0019
    await db.execute(sql`ALTER TABLE pm_projects ADD COLUMN IF NOT EXISTS kimai_synced_at TIMESTAMP`);
    await db.execute(sql`ALTER TABLE pm_projects ADD COLUMN IF NOT EXISTS kimai_sync_error TEXT`);
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_kimai_timesheets (
        id INTEGER PRIMARY KEY,
        project_id UUID NOT NULL REFERENCES pm_projects(id) ON DELETE CASCADE,
        entry_date DATE NOT NULL,
        duration_seconds INTEGER NOT NULL DEFAULT 0,
        user_name TEXT NOT NULL,
        activity_name TEXT,
        description TEXT
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS pm_kimai_timesheets_project_idx ON pm_kimai_timesheets(project_id)`);
    // From migration 0020
    await db.execute(sql`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'pm_projects' AND column_name = 'sort_index'
        ) THEN
          ALTER TABLE pm_projects ADD COLUMN sort_index SERIAL;
          UPDATE pm_projects p SET sort_index = o.position
          FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS position FROM pm_projects) o
          WHERE p.id = o.id;
        END IF;
      END $$
    `);
    // From migration 0021
    await db.execute(sql`ALTER TABLE pm_kimai_timesheets ADD COLUMN IF NOT EXISTS internal_cost NUMERIC(12,2)`);
    await db.execute(sql`ALTER TABLE pm_kimai_timesheets ADD COLUMN IF NOT EXISTS cost_unreliable BOOLEAN NOT NULL DEFAULT false`);
    // From migration 0022
    await db.execute(sql`ALTER TABLE pm_kimai_config ADD COLUMN IF NOT EXISTS rates_are_costs BOOLEAN NOT NULL DEFAULT false`);
    // From migration 0024
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS pm_project_notes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES pm_projects(id) ON DELETE CASCADE,
        author_id UUID REFERENCES users(id) ON DELETE SET NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await db.execute(sql`CREATE INDEX IF NOT EXISTS pm_project_notes_project_idx ON pm_project_notes(project_id)`);
    // From migration 0026
    await db.execute(sql`ALTER TABLE pm_projects ADD COLUMN IF NOT EXISTS billing_closed BOOLEAN NOT NULL DEFAULT false`);
    // From migration 0027
    await db.execute(sql`ALTER TABLE pm_kimai_config ADD COLUMN IF NOT EXISTS payroll_config JSONB`);
    await db.execute(sql`ALTER TABLE pm_kimai_config ADD COLUMN IF NOT EXISTS payroll_allowances JSONB`);
    console.log('[pm-extension] Tables ensured.');
  } catch (err) {
    console.error('[pm-extension] Failed to ensure tables:', err);
  }
}

ensurePmTables();

export async function isProjectsExtensionEnabled(): Promise<boolean> {
  return isEnabled();
}

async function isEnabled(): Promise<boolean> {
  if (!isExtensionLicensed(FEATURE_KEY)) return false;
  const [s] = await db.select({ extensionsConfig: settings.extensionsConfig }).from(settings).where(eq(settings.id, 1)).limit(1);
  const cfg = s?.extensionsConfig as Record<string, { enabled: boolean }> | null;
  return cfg?.projects?.enabled === true;
}

startTaskReminders(isEnabled);
startKimaiSync(isEnabled);

async function requireExtension(req: Request, res: Response, next: NextFunction): Promise<void> {
  const enabled = await isEnabled();
  if (!enabled) { res.status(403).json({ error: 'Extension not enabled' }); return; }
  next();
}

const router = Router();

// Extension status — no gate needed, used by frontend to show/hide nav + settings UI
router.get('/status', requireAuth, async (_req: Request, res: Response): Promise<void> => {
  const licensed = isExtensionLicensed(FEATURE_KEY);
  const enabled = licensed ? await isEnabled() : false;
  res.json({ licensed, enabled });
});

// Toggle extension on/off — admin only, requires license
router.patch('/config', requireAuth, requireRole('settings', 'manage'), async (req: Request, res: Response): Promise<void> => {
  if (!isExtensionLicensed(FEATURE_KEY)) {
    res.status(403).json({ error: 'Extension not licensed' });
    return;
  }

  const parsed = updateExtensionConfigSchema.safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: 'errors.validation' }); return; }

  const [current] = await db.select({ extensionsConfig: settings.extensionsConfig }).from(settings).where(eq(settings.id, 1)).limit(1);
  const existing = (current?.extensionsConfig ?? {}) as Record<string, { enabled: boolean }>;

  const updated: Record<string, { enabled: boolean }> = {
    ...existing,
    [parsed.data.extension]: { enabled: parsed.data.enabled },
  };

  await db.update(settings).set({ extensionsConfig: updated, updatedAt: new Date() }).where(eq(settings.id, 1));
  res.json({ success: true, extensions: updated });
});

// Remove all extension data — drops all pm_ tables and disables the extension
// This is irreversible. Admin only.
router.delete('/extension-data', requireAuth, requireRole('settings', 'manage'), async (_req: Request, res: Response): Promise<void> => {
  // Drop in child-first order
  await db.execute(sql`DROP TABLE IF EXISTS pm_kimai_timesheets CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_kimai_config CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_employee_order CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_project_notes CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_project_tasks CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_project_invoices CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_project_documents CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_meeting_entries CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_project_phases CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_weekly_meetings CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_projects CASCADE`);
  // No longer created, but older installs may still have it
  await db.execute(sql`DROP TABLE IF EXISTS pm_facilities CASCADE`);
  await db.execute(sql`DROP TABLE IF EXISTS pm_customers CASCADE`);

  // Clear extension config
  const [current] = await db.select({ extensionsConfig: settings.extensionsConfig }).from(settings).where(eq(settings.id, 1)).limit(1);
  const existing = (current?.extensionsConfig ?? {}) as Record<string, { enabled: boolean }>;
  const updated: Record<string, { enabled: boolean }> = { ...existing, projects: { enabled: false } };
  await db.update(settings).set({ extensionsConfig: updated, updatedAt: new Date() }).where(eq(settings.id, 1));

  res.json({ success: true });
});

// Employees list for project assignment — any authenticated user can read this
router.get('/employees', requireAuth, async (_req: Request, res: Response): Promise<void> => {
  const result = await db.select({ id: users.id, name: users.name })
    .from(users)
    .where(eq(users.isActive, true))
    .orderBy(users.name);
  res.json(result);
});

// All data routes — gated behind requireExtension
router.use('/customers', requireExtension, pmCustomersRoutes);
router.use('/projects', requireExtension, pmProjectsRoutes);
router.use('/meetings', requireExtension, pmMeetingsRoutes);
router.use('/reports', requireExtension, pmReportsRoutes);
router.use('/tasks', requireExtension, pmTasksRoutes);
router.use('/kimai', requireExtension, pmKimaiRoutes);
router.use('/payroll', requireExtension, pmPayrollRoutes);

export default router;
