import { lazy, Suspense, useEffect } from 'react';
import { createBrowserRouter, useRouteError } from 'react-router-dom';
import { Layout } from '@/components/layout/Layout';
import { ProtectedRoute } from '@/components/auth/ProtectedRoute';
import { Skeleton } from '@/components/ui/skeleton';

const LoginPage = lazy(() => import('@/pages/LoginPage'));
const ForgotPasswordPage = lazy(() => import('@/pages/ForgotPasswordPage'));
const ResetPasswordPage = lazy(() => import('@/pages/ResetPasswordPage'));
const DashboardPage = lazy(() => import('@/pages/DashboardPage'));
const ContractsPage = lazy(() => import('@/pages/ContractsPage'));
const FacilityDetailPage = lazy(() => import('@/pages/FacilityDetailPage'));
const InvoiceQueuePage = lazy(() => import('@/pages/InvoiceQueuePage'));
const ReportsPage = lazy(() => import('@/pages/ReportsPage'));
const SettingsPage = lazy(() => import('@/pages/SettingsPage'));
const UsersPage = lazy(() => import('@/pages/UsersPage'));
const AuditLogPage = lazy(() => import('@/pages/AuditLogPage'));
const ContractTimelinePage = lazy(() => import('@/pages/ContractTimelinePage'));
const PmProjectsPage = lazy(() => import('@/extensions/projects/pages/ProjectsPage'));
const PmProjectDetailPage = lazy(() => import('@/extensions/projects/pages/ProjectDetailPage'));
const PmKimaiLinksPage = lazy(() => import('@/extensions/projects/pages/KimaiLinksPage'));
const PmMeetingsPage = lazy(() => import('@/extensions/projects/pages/MeetingsPage'));
const PmMeetingDetailPage = lazy(() => import('@/extensions/projects/pages/MeetingDetailPage'));
const PmMeetingFormPage = lazy(() => import('@/extensions/projects/pages/MeetingFormPage'));
const PmReportsPage = lazy(() => import('@/extensions/projects/pages/ProjectReportsPage'));
const PmMyTasksPage = lazy(() => import('@/extensions/projects/pages/MyTasksPage'));
const PmPayrollPage = lazy(() => import('@/extensions/projects/pages/PayrollPage'));
const ChangelogProjectsPage = lazy(() => import('@/extensions/changelog/pages/ChangelogProjectsPage'));
const ChangelogProjectDetailPage = lazy(() => import('@/extensions/changelog/pages/ChangelogProjectDetailPage'));
const ChangelogActivityPage = lazy(() => import('@/extensions/changelog/pages/ChangelogActivityPage'));

function ChunkErrorBoundary() {
  const error = useRouteError();
  const isChunkError = error instanceof TypeError && error.message.includes('dynamically imported module');

  useEffect(() => {
    if (!isChunkError) return;
    // Reload once to pick up new chunk filenames after a deployment.
    // The flag prevents an infinite reload loop if chunks are genuinely missing.
    const key = 'chunk_reload_attempted';
    if (!sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, '1');
      window.location.reload();
    }
  }, [isChunkError]);

  // Clear the flag on every clean render so future reloads work normally.
  useEffect(() => {
    if (!isChunkError) sessionStorage.removeItem('chunk_reload_attempted');
  });

  if (isChunkError) {
    return (
      <div className="flex h-screen items-center justify-center text-sm text-muted-foreground">
        Posodabljanje aplikacije…
      </div>
    );
  }

  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="flex h-screen items-center justify-center p-8 text-center">
      <div className="space-y-2">
        <p className="font-semibold">Prišlo je do napake</p>
        <p className="text-sm text-muted-foreground">{message}</p>
      </div>
    </div>
  );
}

function PageLoader() {
  return (
    <div className="p-6 space-y-4">
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

function withSuspense(element: React.ReactNode) {
  return <Suspense fallback={<PageLoader />}>{element}</Suspense>;
}

export const router = createBrowserRouter([
  {
    path: '/login',
    element: withSuspense(<LoginPage />),
  },
  {
    path: '/forgot-password',
    element: withSuspense(<ForgotPasswordPage />),
  },
  {
    path: '/reset-password',
    element: withSuspense(<ResetPasswordPage />),
  },
  {
    path: '/',
    element: (
      <ProtectedRoute>
        <Layout />
      </ProtectedRoute>
    ),
    errorElement: <ChunkErrorBoundary />,
    children: [
      { index: true, element: withSuspense(<DashboardPage />) },
      { path: 'contracts', element: withSuspense(<ContractsPage />) },
      { path: 'contract-timeline', element: withSuspense(<ProtectedRoute permKey="contractTimeline.access"><ContractTimelinePage /></ProtectedRoute>) },
      { path: 'facilities/:id', element: withSuspense(<FacilityDetailPage />) },
      {
        path: 'invoices',
        element: withSuspense(
          <ProtectedRoute permKey="invoices.access"><InvoiceQueuePage /></ProtectedRoute>,
        ),
      },
      {
        path: 'reports',
        element: withSuspense(
          <ProtectedRoute permKey="reports.access"><ReportsPage /></ProtectedRoute>,
        ),
      },
      {
        path: 'users',
        element: withSuspense(
          <ProtectedRoute permKey="users.view"><UsersPage /></ProtectedRoute>,
        ),
      },
      {
        path: 'audit-log',
        element: withSuspense(
          <ProtectedRoute permKey="auditLog.access"><AuditLogPage /></ProtectedRoute>,
        ),
      },
      {
        path: 'settings',
        element: withSuspense(
          <ProtectedRoute permKey="settings.view"><SettingsPage /></ProtectedRoute>,
        ),
      },
      { path: 'pm/projects', element: withSuspense(<ProtectedRoute permKey="projects.access"><PmProjectsPage /></ProtectedRoute>) },
      { path: 'pm/projects/kimai-links', element: withSuspense(<ProtectedRoute permKey="projects.manage"><PmKimaiLinksPage /></ProtectedRoute>) },
      { path: 'pm/projects/:id', element: withSuspense(<ProtectedRoute permKey="projects.access"><PmProjectDetailPage /></ProtectedRoute>) },
      { path: 'pm/meetings', element: withSuspense(<ProtectedRoute permKey="projects.access"><PmMeetingsPage /></ProtectedRoute>) },
      { path: 'pm/meetings/new', element: withSuspense(<ProtectedRoute permKey="projects.manage"><PmMeetingFormPage /></ProtectedRoute>) },
      { path: 'pm/meetings/:id', element: withSuspense(<ProtectedRoute permKey="projects.access"><PmMeetingDetailPage /></ProtectedRoute>) },
      { path: 'pm/meetings/:id/edit', element: withSuspense(<ProtectedRoute permKey="projects.manage"><PmMeetingFormPage /></ProtectedRoute>) },
      { path: 'pm/reports', element: withSuspense(<ProtectedRoute permKey="projects.reports"><PmReportsPage /></ProtectedRoute>) },
      { path: 'pm/tasks', element: withSuspense(<ProtectedRoute permKey="projects.access"><PmMyTasksPage /></ProtectedRoute>) },
      { path: 'pm/payroll', element: withSuspense(<ProtectedRoute permKey="payroll.access"><PmPayrollPage /></ProtectedRoute>) },
      { path: 'changelog/projects', element: withSuspense(<ProtectedRoute permKey="changelog.access"><ChangelogProjectsPage /></ProtectedRoute>) },
      { path: 'changelog/projects/:id', element: withSuspense(<ProtectedRoute permKey="changelog.access"><ChangelogProjectDetailPage /></ProtectedRoute>) },
      { path: 'changelog/activity', element: withSuspense(<ProtectedRoute permKey="changelog.access"><ChangelogActivityPage /></ProtectedRoute>) },
    ],
  },
]);
