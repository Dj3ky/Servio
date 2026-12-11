import { kimaiSafeName } from '@servio/shared';
import { db } from '../../db';
import { decrypt } from '../../utils/crypto';
import { pmKimaiConfig } from './schema';

const TIMEOUT_MS = 20_000;
const MAX_NUMBER_LENGTH = 10;
const TIMESHEET_PAGE_SIZE = 500;
const PROJECTS_PER_REQUEST = 50;
const TLS_ERROR_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

// Kimai's customer form needs these and Servio has no such fields
const NEW_CUSTOMER_DEFAULTS = { country: 'SI', currency: 'EUR', timezone: 'Europe/Ljubljana' };

export interface KimaiConnection { url: string; token: string; }
export interface KimaiCustomer { id: number; name: string; }
export interface KimaiProject {
  id: number;
  name: string;
  number?: string | null;
  visible?: boolean;
  parentTitle?: string | null;
}

// With full=1 user and activity are objects; without it they are plain IDs
export interface KimaiTimesheet {
  id: number;
  begin: string;
  duration?: number | null;
  description?: string | null;
  // Totals for the entry, not hourly values; Kimai leaves both out if the user may not see rates
  rate?: number | null;
  internalRate?: number | null;
  user: number | { id: number; alias?: string | null; username?: string | null };
  activity?: number | { id?: number; name?: string | null } | null;
  project?: number | { id: number };
}

// Status is what Servio answers its own client. Never 401: the frontend treats that as an expired Servio session.
export class KimaiError extends Error {
  constructor(public code: string, public status = 502, public details?: string[]) {
    super(code);
    this.name = 'KimaiError';
  }
}

export async function loadKimaiConnection(): Promise<KimaiConnection | null> {
  const [row] = await db.select().from(pmKimaiConfig).limit(1);
  return row ? { url: row.url, token: decrypt(row.tokenEncrypted) } : null;
}

export async function requireKimaiConnection(): Promise<KimaiConnection> {
  const connection = await loadKimaiConnection();
  if (!connection) throw new KimaiError('errors.kimai_not_configured', 409);
  return connection;
}

// Flattens Kimai's nested form errors into "field: message" lines
function formErrors(node: unknown, field?: string): string[] {
  if (!node || typeof node !== 'object') return [];
  const { errors, children } = node as { errors?: unknown; children?: Record<string, unknown> };
  const own = Array.isArray(errors)
    ? errors.filter((m): m is string => typeof m === 'string').map((m) => (field ? `${field}: ${m}` : m))
    : formErrors(errors, field);
  return [...own, ...Object.entries(children ?? {}).flatMap(([name, child]) => formErrors(child, name))];
}

// A JSON answer carries Kimai's own reason; anything else most likely came from a web server or firewall in front of it
async function forbiddenError(res: Response, request: string): Promise<KimaiError> {
  const text = await res.text();
  try {
    const { message } = JSON.parse(text) as { message?: string };
    return new KimaiError('errors.kimai_forbidden', 502, [message ? `${request}: ${message}` : request]);
  } catch {
    return new KimaiError('errors.kimai_blocked', 502, [request]);
  }
}

async function kimaiRequest<T>(connection: KimaiConnection, method: string, path: string, body?: unknown): Promise<T> {
  const request = `${method} /api${path.split('?')[0]}`;
  let res: Response;
  try {
    res = await fetch(`${connection.url}/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${connection.token}`,
        Accept: 'application/json',
        'User-Agent': 'Servio',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
    const code = e.cause?.code;
    if (code && TLS_ERROR_CODES.has(code)) throw new KimaiError('errors.kimai_certificate', 502, [`${request}: ${code}`]);
    // Name the actual cause: a timeout, a refused or reset connection, a DNS failure...
    const reason = e.name === 'TimeoutError'
      ? `no answer within ${TIMEOUT_MS / 1000} s`
      : [code, e.cause?.message ?? e.message].filter(Boolean).join(' ');
    console.error(`[pm-kimai] ${request} failed: ${reason}`);
    throw new KimaiError('errors.kimai_unavailable', 502, [`${request}: ${reason}`]);
  }

  if (res.status === 401) throw new KimaiError('errors.kimai_unauthorized');
  if (res.status === 403) throw await forbiddenError(res, request);
  if (res.status === 404) throw new KimaiError('errors.kimai_not_found', 404, [`${request}: HTTP 404`]);
  if (res.status >= 300 && res.status < 400) {
    throw new KimaiError('errors.kimai_invalid_response', 502, [`${request}: HTTP ${res.status} -> ${res.headers.get('location') ?? '?'}`]);
  }
  if (res.status >= 500) {
    // Kimai's JSON error carries its own message; a proxy's HTML page is cut to a short excerpt
    const text = (await res.text().catch(() => '')).trim();
    let message: string | undefined;
    try {
      message = (JSON.parse(text) as { message?: string }).message;
    } catch {
      message = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || undefined;
    }
    const detail = `${request}: HTTP ${res.status}${message ? `, ${message}` : ''}`;
    console.error(`[pm-kimai] ${detail}`);
    throw new KimaiError('errors.kimai_unavailable', 502, [detail]);
  }

  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // An HTML page here usually means the URL points at something other than Kimai
    throw new KimaiError('errors.kimai_invalid_response', 502, [`${request}: HTTP ${res.status}, ${res.headers.get('content-type') ?? '?'}`]);
  }
  if (!res.ok) throw new KimaiError('errors.kimai_rejected', 422, formErrors(data));
  return data as T;
}

export function getKimaiVersion(connection: KimaiConnection) {
  return kimaiRequest<{ version: string; versionId: number }>(connection, 'GET', '/version');
}

// All projects, including hidden and ended ones, so an existing project can always be linked
export function listKimaiProjects(connection: KimaiConnection) {
  return kimaiRequest<KimaiProject[]>(connection, 'GET', '/projects?visible=3&ignoreDates=1&orderBy=name');
}

export function getKimaiProject(connection: KimaiConnection, id: number) {
  return kimaiRequest<KimaiProject>(connection, 'GET', `/projects/${id}`);
}

// Finished entries from everyone; running timers count once they are stopped.
// Sorted by ID so entries don't shift between pages while reading.
async function readFinishedTimesheets(connection: KimaiConnection, filter: string): Promise<KimaiTimesheet[]> {
  const all: KimaiTimesheet[] = [];
  for (let page = 1; ; page++) {
    const query = `${filter}&user=all&active=0&orderBy=id&order=ASC&size=${TIMESHEET_PAGE_SIZE}&page=${page}`;
    let batch: KimaiTimesheet[];
    try {
      batch = await kimaiRequest<KimaiTimesheet[]>(connection, 'GET', `/timesheets?${query}`);
    } catch (err) {
      // Kimai answers 404 for a page past the end, which happens when the last page was exactly full
      if (page > 1 && err instanceof KimaiError && err.status === 404) return all;
      throw err;
    }
    all.push(...batch);
    if (batch.length < TIMESHEET_PAGE_SIZE) return all;
  }
}

export function listKimaiTimesheets(connection: KimaiConnection, projectId: number) {
  return readFinishedTimesheets(connection, `project=${projectId}&full=1`);
}

// Total seconds per project, asked for in groups so the URL stays a safe length.
// Kimai has no totals route, so this reads every entry of these projects and can take a while.
export async function sumKimaiProjectSeconds(connection: KimaiConnection, projectIds: number[]) {
  const totals = new Map<number, number>(projectIds.map((id) => [id, 0]));
  for (let i = 0; i < projectIds.length; i += PROJECTS_PER_REQUEST) {
    const filter = projectIds.slice(i, i + PROJECTS_PER_REQUEST).map((id) => `projects%5B%5D=${id}`).join('&');
    for (const entry of await readFinishedTimesheets(connection, filter)) {
      if (typeof entry.project === 'number') totals.set(entry.project, (totals.get(entry.project) ?? 0) + (entry.duration ?? 0));
    }
  }
  return totals;
}

// Without view_other_timesheet Kimai ignores user=all and silently returns only the token owner's entries,
// so the connection test counts how many people it can see in a recent sample
export async function countKimaiTimesheetUsers(connection: KimaiConnection): Promise<number> {
  const sample = await kimaiRequest<KimaiTimesheet[]>(connection, 'GET', `/timesheets?user=all&size=${TIMESHEET_PAGE_SIZE}`);
  return new Set(sample.map((t) => (typeof t.user === 'object' ? t.user.id : t.user))).size;
}

export interface KimaiUser { id: number; username: string; alias?: string | null; enabled?: boolean; }
export interface KimaiActivity { id: number; name: string; visible?: boolean; parentTitle?: string | null; }

// Active users only. Kimai needs the view_user permission for this, which a plain API user may not have.
export function listKimaiUsers(connection: KimaiConnection) {
  return kimaiRequest<KimaiUser[]>(connection, 'GET', '/users?visible=1&orderBy=username');
}

// Global and project activities, including hidden ones, so an absence activity can always be found
export function listKimaiActivities(connection: KimaiConnection) {
  return kimaiRequest<KimaiActivity[]>(connection, 'GET', '/activities?visible=3&orderBy=name');
}

// Everyone's finished entries that start between these days (YYYY-MM-DD, both included), in the token user's time zone
export function listKimaiTimesheetsBetween(connection: KimaiConnection, from: string, to: string) {
  return readFinishedTimesheets(connection, `begin=${from}T00:00:00&end=${to}T23:59:59&full=1`);
}

export function listKimaiCustomers(connection: KimaiConnection) {
  return kimaiRequest<KimaiCustomer[]>(connection, 'GET', '/customers?visible=1&orderBy=name');
}

export function requireValidKimaiName(name: string): string {
  const safe = kimaiSafeName(name);
  if (safe.length < 2) throw new KimaiError('errors.kimai_name_invalid', 422);
  return safe;
}

export async function createKimaiCustomer(connection: KimaiConnection, name: string) {
  return kimaiRequest<KimaiCustomer>(connection, 'POST', '/customers', {
    name: requireValidKimaiName(name),
    ...NEW_CUSTOMER_DEFAULTS,
    visible: true,
    billable: true,
  });
}

export async function createKimaiProject(
  connection: KimaiConnection,
  project: { name: string; projectNumber: string; customerId: number; endDate: string | null },
) {
  const number = kimaiSafeName(project.projectNumber);
  return kimaiRequest<KimaiProject>(connection, 'POST', '/projects', {
    name: requireValidKimaiName(project.name),
    customer: project.customerId,
    // Kimai's number field is short; longer work order numbers are left out rather than cut
    ...(number && number.length <= MAX_NUMBER_LENGTH ? { number } : {}),
    // The Servio deadline (YYYY-MM-DD). Kimai allows no new time entries after it.
    ...(project.endDate ? { end: project.endDate } : {}),
    visible: true,
    billable: true,
    globalActivities: true,
  });
}

// Moves the project end in Kimai along with the Servio deadline; an empty value removes the end.
// PATCH leaves every other field as it is.
export function updateKimaiProjectEnd(connection: KimaiConnection, kimaiProjectId: number, endDate: string | null) {
  return kimaiRequest<KimaiProject>(connection, 'PATCH', `/projects/${kimaiProjectId}`, { end: endDate ?? '' });
}
