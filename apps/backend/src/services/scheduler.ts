import cron from 'node-cron';
import { db } from '../db';
import { reviews } from '../db/schema';
import { format, startOfMonth, subMonths } from 'date-fns';
import { createAuditLog } from '../utils/audit';
import { sendDigestEmail, sendEscalationAlerts } from './email';
import { getInboxStatus, detectAndProcessBounces } from './imap';
import { broadcast, sendToRoles } from '../ws';
import { getPermissions } from './permissionsService';
import { archiveOldAuditLogs, purgeOldNotifications } from './retention';
import { registerJob, trackJob } from './jobStatus';

const BIANNUAL_MONTHS = [1, 7];
const QUADANNUAL_MONTHS = [1, 4, 7, 10];

export function shouldCreateReview(frequency: string, customMonths: number[] | null, month: number): boolean {
  switch (frequency) {
    case 'monthly':
      return true;
    case 'biannual':
      return BIANNUAL_MONTHS.includes(month);
    case 'quadannual':
      return QUADANNUAL_MONTHS.includes(month);
    case 'custom':
      return customMonths?.includes(month) ?? false;
    default:
      return false;
  }
}

export async function createPendingReviews(targetDate?: Date): Promise<number> {
  const now = targetDate ?? new Date();
  const currentMonth = now.getMonth() + 1;
  const scheduledMonth = format(startOfMonth(now), 'yyyy-MM-dd');

  const activeContracts = await db.query.contracts.findMany({
    where: (c, { eq }) => eq(c.isActive, true),
  });

  let created = 0;

  for (const contract of activeContracts) {
    if (!shouldCreateReview(contract.reviewFrequency, contract.customMonths, currentMonth)) {
      continue;
    }

    const existing = await db.query.reviews.findFirst({
      where: (r, { eq, and }) =>
        and(eq(r.contractId, contract.id), eq(r.scheduledMonth, scheduledMonth)),
    });

    if (existing) continue;

    // The invoice is created only once the review is completed
    await db.insert(reviews).values({
      contractId: contract.id,
      facilityId: contract.facilityId,
      scheduledMonth,
      status: 'pending',
      emailSent: false,
      smbSaved: false,
    });

    created++;
  }

  if (created > 0) {
    await createAuditLog({
      action: 'create',
      entityType: 'review',
      payload: { scheduledMonth, created },
    });
  }

  return created;
}

export async function backfillMissingReviews(monthsBack = 12): Promise<number> {
  const now = new Date();
  const monthStart = format(startOfMonth(now), 'yyyy-MM-dd');
  const cutoff = format(startOfMonth(subMonths(now, monthsBack)), 'yyyy-MM-dd');

  const [activeContracts, existingReviews] = await Promise.all([
    db.query.contracts.findMany({
      where: (c, { eq }) => eq(c.isActive, true),
    }),
    db.query.reviews.findMany({
      where: (r, { and, gte, lt }) => and(gte(r.scheduledMonth, cutoff), lt(r.scheduledMonth, monthStart)),
      columns: { contractId: true, scheduledMonth: true },
    }),
  ]);

  const existingSet = new Set(existingReviews.map((r) => `${r.contractId}:${r.scheduledMonth}`));

  let created = 0;

  for (const contract of activeContracts) {
    const contractStartMonth = format(startOfMonth(new Date(contract.startDate + 'T00:00:00')), 'yyyy-MM-dd');
    const contractEndMonth = contract.endDate
      ? format(startOfMonth(new Date(contract.endDate + 'T00:00:00')), 'yyyy-MM-dd')
      : null;

    for (let i = 1; i <= monthsBack; i++) {
      const d = subMonths(startOfMonth(now), i);
      const scheduledMonth = format(d, 'yyyy-MM-dd');

      if (scheduledMonth < contractStartMonth) continue;
      if (contractEndMonth && scheduledMonth > contractEndMonth) continue;

      const month = d.getMonth() + 1;
      if (!shouldCreateReview(contract.reviewFrequency, contract.customMonths, month)) continue;

      if (existingSet.has(`${contract.id}:${scheduledMonth}`)) continue;

      await db.insert(reviews).values({
        contractId: contract.id,
        facilityId: contract.facilityId,
        scheduledMonth,
        status: 'pending',
        emailSent: false,
        smbSaved: false,
      });

      existingSet.add(`${contract.id}:${scheduledMonth}`);
      created++;
    }
  }

  if (created > 0) {
    await createAuditLog({
      action: 'backfill',
      entityType: 'review',
      payload: { created, monthsBack },
    });
  }

  return created;
}

// A cron job whose runs show on the system status page; a thrown error is logged and recorded
export function scheduleJob(name: string, expression: string, fn: () => Promise<void>): void {
  registerJob(name, expression);
  cron.schedule(expression, async () => {
    try {
      await trackJob(name, fn);
    } catch (err) {
      console.error(`[scheduler] ${name} failed:`, err);
    }
  });
}

export function startScheduler(): void {
  // Monthly review creation — 1st of each month at 06:00
  scheduleJob('reviews_create', '0 6 1 * *', async () => {
    console.log('[scheduler] Creating pending reviews for current month...');
    const count = await createPendingReviews();
    console.log(`[scheduler] Created ${count} pending review(s).`);
  });

  // Backfill missing reviews + ensure current month reviews exist — daily at 06:30
  scheduleJob('reviews_backfill', '30 6 * * *', async () => {
    const current = await createPendingReviews();
    if (current > 0) console.log(`[scheduler] Created ${current} review(s) for current month.`);
    const backfilled = await backfillMissingReviews();
    if (backfilled > 0) console.log(`[scheduler] Backfilled ${backfilled} missing review(s).`);
  });

  // Digest email — daily at 07:00
  scheduleJob('digest', '0 7 * * *', async () => {
    const s = await db.query.settings.findFirst();
    if (!s?.digestEnabled) return;
    // Weekly: only on Mondays (day 1)
    if (s.digestFrequency === 'weekly' && new Date().getDay() !== 1) return;
    await sendDigestEmail();
    console.log('[scheduler] Digest email sent.');
  });

  // Escalation check — daily at 08:00
  scheduleJob('escalation', '0 8 * * *', sendEscalationAlerts);

  // Data retention — daily at 03:30 (after the default 02:00 backup); one failing step doesn't stop the other
  scheduleJob('retention', '30 3 * * *', async () => {
    const results = await Promise.allSettled([purgeOldNotifications(), archiveOldAuditLogs()]);
    const errors = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (errors.length > 0) throw errors[0].reason;
  });

  // Inbox poll + bounce detection — every 5 minutes
  // Bounce detection runs even when reading the count failed
  scheduleJob('inbox_poll', '*/5 * * * *', async () => {
    const poll = async () => {
      const result = await getInboxStatus();
      if (result) sendToRoles(getPermissions().inbox.access, 'inbox_count', { unreadCount: result.unreadCount });
    };
    const bounces = async () => {
      const bounced = await detectAndProcessBounces();
      if (bounced.length > 0) {
        broadcast('dashboard_refresh', {});
        console.log(`[scheduler] Marked ${bounced.length} review(s) as email bounced: ${bounced.join(', ')}`);
        // Re-fetch inbox count after NDRs are marked as read
        const updated = await getInboxStatus();
        if (updated) sendToRoles(getPermissions().inbox.access, 'inbox_count', { unreadCount: updated.unreadCount });
      }
    };
    const pollResult = await poll().then(() => null, (err: unknown) => err);
    await bounces();
    if (pollResult) throw pollResult;
  });

  console.log('[scheduler] Review scheduler started (runs on the 1st of each month at 06:00).');
  console.log('[scheduler] Backfill check: daily at 06:30.');
  console.log('[scheduler] Digest email: daily at 07:00 (weekly on Mondays when set to weekly).');
  console.log('[scheduler] Escalation check: daily at 08:00.');
  console.log('[scheduler] Data retention: daily at 03:30.');
  console.log('[scheduler] Inbox poll: every 5 minutes.');
}
