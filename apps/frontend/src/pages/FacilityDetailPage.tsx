import { useState, useCallback, useRef, useEffect } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useQuery, useMutation, useInfiniteQuery } from '@tanstack/react-query';
import { Upload, ChevronRight, Pencil, CheckCircle, XCircle, FilePlus, FileText, Trash2, FileDown, RotateCcw, List, GitCommit, Eye, EyeOff, Building2, SkipForward, Undo2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { underlineTabsList, underlineTabsTrigger, tabCountBadge } from '@/components/ui/tab-styles';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { formatCurrency, formatDate, formatDateTime, formatScheduledMonth, isMissedReview, monthsAgo } from '@/lib/utils';
import { SendAccountingDialog } from '@/components/SendAccountingDialog';
import { FacilityFormDialog } from '@/components/FacilityFormDialog';
import { ReviewUploadDialog } from '@/components/ReviewUploadDialog';
import { InvoiceEmailDialog } from '@/components/InvoiceEmailDialog';
import { useCan } from '@/stores/permissionsStore';
import { Textarea } from '@/components/ui/textarea';

interface Review {
  id: string;
  scheduledMonth: string;
  status: string;
  pdfFilename: string | null;
  createdAt: string;
  completedAt: string | null;
  emailSent: boolean;
  emailBounced: boolean;
  smbSaved: boolean;
  skipReason: string | null;
  completedBy: { name: string } | null;
}

// Badge + timeline dot for a review: red = missed, blue = due this month, gray = skipped
function reviewLook(r: Review, t: (key: string, opts?: Record<string, unknown>) => string) {
  if (r.status === 'completed') return { variant: 'success' as const, text: t('reviews.completed'), dot: 'bg-green-500' };
  if (r.status === 'skipped') return { variant: 'secondary' as const, text: t('reviews.skipped'), dot: 'bg-slate-400' };
  if (r.status === 'failed') return { variant: 'destructive' as const, text: t('reviews.failed'), dot: 'bg-rose-500' };
  if (isMissedReview(r)) return { variant: 'destructive' as const, text: t('contractTimeline.missed', { count: monthsAgo(r.scheduledMonth) }), dot: 'bg-rose-500' };
  if (r.status === 'in_progress') return { variant: 'info' as const, text: t('reviews.inProgress'), dot: 'bg-blue-500' };
  return { variant: 'info' as const, text: t('contractTimeline.dueThisMonth'), dot: 'bg-blue-500' };
}

interface Invoice {
  id: string;
  reviewId: string;
  status: string;
  invoiceNumber: string | null;
  createdAt: string;
  completedAt: string | null;
  emailBounced: boolean;
}

interface ContractDocument {
  filename: string;
  url: string;
}

interface FacilityDetail {
  id: string;
  name: string;
  address: string | null;
  notes: string | null;
  customer: { id: string; name: string; email: string | null; contactName: string | null; phone: string | null };
  contracts: Array<{
    id: string;
    contractNumber: string;
    workOrderNumber: string | null;
    reviewFrequency: string;
    customMonths: number[] | null;
    isActive: boolean;
    customerEmail: string | null;
    invoiceEmail: string | null;
    emailTemplateId: string | null;
    invoiceDelivery: 'email' | 'post' | 'e_invoice';
    contractDocuments: ContractDocument[] | null;
    startDate: string;
    endDate: string | null;
    valueWithoutVat: string | null;
    valueWithoutVatPerYear: string | null;
    smbPath: string | null;
    notes: string | null;
  }>;
}

interface AuditLogEntry {
  id: string;
  action: string;
  entityType: string | null;
  entityId: string | null;
  userEmail: string | null;
  ipAddress: string | null;
  payload: Record<string, unknown> | null;
  createdAt: string;
}

function currentMonthIso() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
}


function getToken() {
  try {
    return JSON.parse(localStorage.getItem('servio-auth') ?? '{}').state?.token ?? '';
  } catch {
    return '';
  }
}

export default function FacilityDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { t, i18n } = useTranslation();
  const can = useCan();
  const canUpload = can('reviews', 'upload');
  const canResetReview = can('reviews', 'backfill');
  const canSkip = can('reviews', 'skip');
  const canManageInvoices = can('invoices', 'access');
  const canResetInvoice = can('invoices', 'reset');
  const canManageContracts = can('records', 'manage');
  const canSeeAuditLog = can('auditLog', 'access');

  const [reviewsView, setReviewsView] = useState<'table' | 'timeline'>('timeline');
  const [invoiceDialog, setInvoiceDialog] = useState<Invoice | null>(null);
  const [invoiceNumber, setInvoiceNumber] = useState('');
  const [accountingInvoice, setAccountingInvoice] = useState<Invoice | null>(null);
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [uploadTarget, setUploadTarget] = useState<Review | null>(null);
  const [skipTarget, setSkipTarget] = useState<Review | null>(null);
  const [skipReason, setSkipReason] = useState('');
  const [resetTarget, setResetTarget] = useState<string | null>(null);
  const [resetInvoiceTarget, setResetInvoiceTarget] = useState<string | null>(null);
  const [emailInvoiceTarget, setEmailInvoiceTarget] = useState<Invoice | null>(null);

  const docInputRef = useRef<HTMLInputElement>(null);
  const [docUploading, setDocUploading] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<string | null>(null);
  const [previewBlobUrl, setPreviewBlobUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  useEffect(() => {
    return () => { if (previewBlobUrl) URL.revokeObjectURL(previewBlobUrl); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handlePreviewToggle = useCallback(async (url: string) => {
    if (previewDoc === url) {
      if (previewBlobUrl) URL.revokeObjectURL(previewBlobUrl);
      setPreviewDoc(null);
      setPreviewBlobUrl(null);
      return;
    }
    setPreviewDoc(url);
    setPreviewBlobUrl(null);
    setPreviewLoading(true);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      if (previewBlobUrl) URL.revokeObjectURL(previewBlobUrl);
      setPreviewBlobUrl(URL.createObjectURL(blob));
    } catch {
      toast.error(t('errors.internal'));
      setPreviewDoc(null);
    } finally {
      setPreviewLoading(false);
    }
  }, [previewDoc, previewBlobUrl, t]);

  const { data: facility, isLoading: facilityLoading, refetch: refetchFacility } = useQuery({
    queryKey: ['facility', id],
    queryFn: () => api.get<FacilityDetail>(`/facilities/${id}`),
    enabled: !!id,
  });

  const { data: reviewsData, isLoading: reviewsLoading, refetch: refetchReviews } = useQuery({
    queryKey: ['reviews', id],
    queryFn: () => api.get<{ data: Review[] }>(`/reviews?facilityId=${id}&limit=50`),
    enabled: !!id,
  });

  const activeContract = facility?.contracts.find((c) => c.isActive);

  const { data: invoicesData, isLoading: invoicesLoading, refetch: refetchInvoices } = useQuery({
    queryKey: ['invoices-facility', activeContract?.id],
    queryFn: () => api.get<{ data: Invoice[] }>(`/invoices?contractId=${activeContract!.id}&limit=50`),
    enabled: !!activeContract?.id && canManageInvoices,
  });

  // Audit log for this facility (filtered by entityId)
  const auditObserverRef = useRef<IntersectionObserver | null>(null);
  const { data: auditData, fetchNextPage, hasNextPage, isFetchingNextPage, isLoading: auditLoading } = useInfiniteQuery({
    queryKey: ['audit-logs-facility', id],
    queryFn: ({ pageParam = 1 }) =>
      api.get<{ data: AuditLogEntry[]; total: number; totalPages: number }>(
        `/audit-logs?entityId=${id}&page=${pageParam}&limit=30`,
      ),
    initialPageParam: 1,
    getNextPageParam: (lastPage, _allPages, lastPageParam) =>
      (lastPageParam as number) < lastPage.totalPages ? (lastPageParam as number) + 1 : undefined,
    enabled: !!id && canSeeAuditLog,
  });

  const auditLoadMoreRef = useCallback((node: HTMLDivElement | null) => {
    if (auditObserverRef.current) auditObserverRef.current.disconnect();
    if (!node) return;
    auditObserverRef.current = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && hasNextPage && !isFetchingNextPage) fetchNextPage();
    });
    auditObserverRef.current.observe(node);
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);

  const auditEntries = auditData?.pages.flatMap((p) => p.data) ?? [];

  const createReviewMutation = useMutation({
    mutationFn: () =>
      api.post<Review>('/reviews', {
        contractId: activeContract!.id,
        scheduledMonth: currentMonthIso(),
      }),
    onSuccess: () => {
      refetchReviews();
      queryClient.invalidateQueries({ queryKey: ['contracts'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      toast.success(t('reviews.createReview'));
    },
    onError: () => toast.error(t('errors.internal')),
  });

  const updateInvoiceMutation = useMutation({
    mutationFn: ({ invoiceId, status, num }: { invoiceId: string; status: string; num?: string }) =>
      api.patch(`/invoices/${invoiceId}`, { status, invoiceNumber: num || undefined }),
    onMutate: async ({ invoiceId, status, num }) => {
      await queryClient.cancelQueries({ queryKey: ['invoices-facility', activeContract?.id] });
      const previous = queryClient.getQueryData<{ data: Invoice[] }>(['invoices-facility', activeContract?.id]);
      queryClient.setQueryData<{ data: Invoice[] }>(['invoices-facility', activeContract?.id], (old) => {
        if (!old) return old;
        return {
          ...old,
          data: old.data.map((inv) =>
            inv.id === invoiceId ? { ...inv, status, invoiceNumber: num || inv.invoiceNumber } : inv,
          ),
        };
      });
      return { previous };
    },
    onError: (_err, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(['invoices-facility', activeContract?.id], context.previous);
      toast.error(t('errors.internal'));
    },
    onSuccess: () => {
      toast.success(t('common.save'));
      refetchInvoices();
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      setInvoiceDialog(null);
      setInvoiceNumber('');
    },
  });

  const deleteDocMutation = useMutation({
    mutationFn: ({ contractId, filename }: { contractId: string; filename: string }) =>
      api.delete(`/contracts/${contractId}/documents/${encodeURIComponent(filename)}`),
    onSuccess: () => { toast.success(t('common.delete')); refetchFacility(); },
    onError: () => toast.error(t('errors.internal')),
  });

  const resetReviewMutation = useMutation({
    mutationFn: (reviewId: string) => api.post(`/reviews/${reviewId}/reset`, {}),
    onSuccess: () => {
      refetchReviews();
      queryClient.invalidateQueries({ queryKey: ['contracts'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['invoices-facility', activeContract?.id] });
      refetchInvoices();
      toast.success(t('reviews.resetSuccess'));
      setResetTarget(null);
    },
    onError: () => toast.error(t('errors.internal')),
  });

  function refreshAfterSkipChange() {
    refetchReviews();
    refetchInvoices();
    queryClient.invalidateQueries({ queryKey: ['contracts'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    queryClient.invalidateQueries({ queryKey: ['reviews-timeline'] });
  }

  const skipReviewMutation = useMutation({
    mutationFn: ({ reviewId, reason }: { reviewId: string; reason: string }) =>
      api.post(`/reviews/${reviewId}/skip`, { reason }),
    onSuccess: () => {
      refreshAfterSkipChange();
      toast.success(t('reviews.skipSuccess'));
      setSkipTarget(null);
      setSkipReason('');
    },
    onError: () => toast.error(t('errors.internal')),
  });

  const unskipReviewMutation = useMutation({
    mutationFn: (reviewId: string) => api.post(`/reviews/${reviewId}/unskip`, {}),
    onSuccess: () => {
      refreshAfterSkipChange();
      toast.success(t('reviews.unskipSuccess'));
    },
    onError: () => toast.error(t('errors.internal')),
  });

  const resetInvoiceMutation = useMutation({
    mutationFn: (invoiceId: string) => api.post(`/invoices/${invoiceId}/reset`, {}),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoices-facility', activeContract?.id] });
      refetchInvoices();
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      toast.success(t('invoices.resetInvoiceSuccess'));
      setResetInvoiceTarget(null);
    },
    onError: () => toast.error(t('errors.internal')),
  });

  async function handleDocUpload(file: File) {
    if (!activeContract) return;
    setDocUploading(true);
    const formData = new FormData();
    formData.append('file', file);
    try {
      const res = await fetch(`/api/contracts/${activeContract.id}/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${getToken()}` },
        body: formData,
      });
      if (!res.ok) throw new Error();
      toast.success(t('common.save'));
      refetchFacility();
    } catch {
      toast.error(t('errors.internal'));
    } finally {
      setDocUploading(false);
    }
  }

  function openInvoiceDialog(invoice: Invoice) {
    setInvoiceDialog(invoice);
    setInvoiceNumber(invoice.invoiceNumber ?? '');
  }

  if (facilityLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!facility) return <div className="text-center py-20 text-muted-foreground">{t('common.noData')}</div>;

  const reviews = reviewsData?.data ?? [];
  const invoices = invoicesData?.data ?? [];
  // Oldest first, so missed months sit at the top
  const pendingReviews = reviews.filter((r) => r.status === 'pending').sort((a, b) => a.scheduledMonth.localeCompare(b.scheduledMonth));
  const pendingInvoices = invoices.filter((inv) => inv.status !== 'completed');
  const invoiceByReviewId = Object.fromEntries(invoices.map((inv) => [inv.reviewId, inv]));
  const hasCurrentMonthReview = reviews.some((r) => r.scheduledMonth === currentMonthIso());
  const hasEmail = !!(activeContract?.customerEmail || facility.customer.email);
  const hasInvoiceEmail = !!activeContract?.invoiceEmail;

  function handleUploadSuccess() {
    refetchReviews();
    queryClient.invalidateQueries({ queryKey: ['contracts'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    queryClient.invalidateQueries({ queryKey: ['invoices-facility', activeContract?.id] });
    refetchInvoices();
  }

  function invoiceStatusLabel(status: string) {
    const labels: Record<string, string> = {
      pending: t('invoices.pending'),
      sent_email: t('invoices.sentEmail'),
      sent_post: t('invoices.sentPost'),
      e_invoice_created: t('invoices.eInvoiceCreated'),
      completed: t('invoices.completed'),
    };
    return labels[status] ?? status;
  }

  function invoiceBadgeVariant(status: string): 'warning' | 'info' | 'success' | 'secondary' {
    if (status === 'completed') return 'success';
    if (status === 'pending') return 'warning';
    return 'info';
  }


  const contractDocs = activeContract?.contractDocuments ?? [];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-end gap-4">
        <div className="flex-1 min-w-0 space-y-1">
          <nav aria-label="Breadcrumb" className="flex items-center gap-1 text-sm text-muted-foreground">
            <Link to="/contracts" className="hover:text-foreground hover:underline">{t('contracts.title')}</Link>
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate text-foreground font-medium" aria-current="page">{facility.name}</span>
          </nav>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-bold">{facility.name}</h1>
            {activeContract
              ? <Badge variant="success">{t('common.active')}</Badge>
              : <Badge variant="secondary">{t('common.inactive')}</Badge>}
          </div>
        </div>
        {canManageContracts && (
          <Button variant="outline" size="sm" onClick={() => setEditDialogOpen(true)}>
            <Pencil className="h-3.5 w-3.5 mr-1.5" />{t('common.edit')}
          </Button>
        )}
      </div>

      {/* Who and where, in one compact strip */}
      <div className="flex flex-wrap items-center gap-x-7 gap-y-2 rounded-lg bg-muted/50 px-4 py-3 text-sm">
        <span><span className="text-muted-foreground">{t('contracts.customer')} </span><span className="font-medium">{facility.customer.name}</span></span>
        {facility.customer.contactName && (
          <span><span className="text-muted-foreground">{t('contracts.contactName')} </span><span className="font-medium">{facility.customer.contactName}</span></span>
        )}
        {facility.customer.phone && (
          <span><span className="text-muted-foreground">{t('common.phone')} </span>{facility.customer.phone}</span>
        )}
        {facility.address && (
          <span><span className="text-muted-foreground">{t('common.address')} </span>{facility.address}</span>
        )}
        {activeContract && (
          <>
            <span className="hidden sm:inline h-4 w-px bg-border" aria-hidden="true" />
            <span><span className="text-muted-foreground">{t('contracts.contractNumber')} </span><span className="font-mono">{activeContract.contractNumber}</span></span>
            <span><span className="text-muted-foreground">{t('contracts.frequency')} </span>{t(`frequency.${activeContract.reviewFrequency}` as any)}</span>
          </>
        )}
      </div>

      <Tabs defaultValue="reviews">
        <TabsList className={underlineTabsList}>
          <TabsTrigger value="reviews" className={underlineTabsTrigger}>
            {t('reviews.title')}
            {!reviewsLoading && <span className={tabCountBadge}>{reviews.length}</span>}
          </TabsTrigger>
          {canManageInvoices && (
            <TabsTrigger value="invoices" className={underlineTabsTrigger}>
              {t('invoices.title')}
              {!invoicesLoading && <span className={tabCountBadge}>{invoices.length}</span>}
            </TabsTrigger>
          )}
          <TabsTrigger value="contract" className={underlineTabsTrigger}>
            {t('nav.contracts')}
            <span className={tabCountBadge}>{facility.contracts.length}</span>
          </TabsTrigger>
          {canSeeAuditLog && (
            <TabsTrigger value="auditlog" className={underlineTabsTrigger}>
              {t('nav.auditLog')}
              {auditData && <span className={tabCountBadge}>{auditData.pages[0]?.total ?? 0}</span>}
            </TabsTrigger>
          )}
        </TabsList>

        {/* ── REVIEWS TAB ── */}
        <TabsContent value="reviews" className="mt-4 space-y-4">
          {canUpload && activeContract && !hasCurrentMonthReview && (
            <Card>
              <CardContent className="pt-6 flex items-center justify-between gap-4">
                <p className="text-sm text-muted-foreground">{t('reviews.noReviewThisMonth')}</p>
                <Button onClick={() => createReviewMutation.mutate()} disabled={createReviewMutation.isPending}>
                  <FilePlus className="h-4 w-4 mr-2" />
                  {t('reviews.createReview')} — {formatScheduledMonth(currentMonthIso(), i18n.language)}
                </Button>
              </CardContent>
            </Card>
          )}

          {(canUpload || canSkip) && pendingReviews.length > 0 && (
            <Card>
              <CardContent className="pt-6 space-y-3">
                {pendingReviews.map((r) => {
                  const look = reviewLook(r, t as any);
                  return (
                    <div key={r.id} className="flex items-center justify-between gap-4 flex-wrap">
                      <div className="flex items-center gap-2 text-sm">
                        <span className="font-medium">{formatScheduledMonth(r.scheduledMonth, i18n.language)}</span>
                        <Badge variant={look.variant}>{look.text}</Badge>
                      </div>
                      <div className="flex items-center gap-2">
                        {canSkip && (
                          <Button variant="outline" onClick={() => { setSkipTarget(r); setSkipReason(''); }}>
                            <SkipForward className="h-4 w-4 mr-2" />
                            {t('reviews.skip')}
                          </Button>
                        )}
                        {canUpload && (
                          <Button onClick={() => setUploadTarget(r)}>
                            <Upload className="h-4 w-4 mr-2" />
                            {t('reviews.uploadPdf')}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </CardContent>
            </Card>
          )}

          {canManageInvoices && pendingInvoices.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base flex items-center gap-2">
                  {t('invoices.pendingTitle')}
                  <Badge variant="warning">{pendingInvoices.length}</Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {pendingInvoices.map((inv) => (
                  <div
                    key={inv.id}
                    className="flex items-center justify-between gap-4 rounded-lg border px-4 py-3 cursor-pointer hover:bg-muted/50 transition-colors"
                    onClick={() => openInvoiceDialog(inv)}
                  >
                    <div className="flex items-center gap-3">
                      <Badge variant={invoiceBadgeVariant(inv.status)}>{invoiceStatusLabel(inv.status)}</Badge>
                      {inv.emailBounced && (
                        <span className="flex items-center gap-0.5 text-xs text-destructive">
                          <XCircle className="h-3 w-3" />{t('reviews.emailBounced')}
                        </span>
                      )}
                      <span className="text-sm text-muted-foreground">{formatDate(inv.createdAt)}</span>
                      {inv.invoiceNumber && <span className="text-sm font-medium">{inv.invoiceNumber}</span>}
                    </div>
                    {activeContract?.invoiceDelivery === 'e_invoice' && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={(e) => { e.stopPropagation(); setAccountingInvoice(inv); }}
                      >
                        {t('invoices.sendToAccounting')}
                      </Button>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader className="pb-3 flex flex-row items-center justify-between">
              <div />
              <div className="flex gap-0.5 rounded-md bg-muted p-0.5">
                <button
                  aria-pressed={reviewsView === 'table'}
                  onClick={() => setReviewsView('table')}
                  className={`flex h-7 items-center gap-1.5 px-2.5 rounded text-xs font-medium transition-colors ${reviewsView === 'table' ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  <List className="h-3.5 w-3.5" />{t('reviews.viewTable')}
                </button>
                <button
                  aria-pressed={reviewsView === 'timeline'}
                  onClick={() => setReviewsView('timeline')}
                  className={`flex h-7 items-center gap-1.5 px-2.5 rounded text-xs font-medium transition-colors ${reviewsView === 'timeline' ? 'bg-background shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  <GitCommit className="h-3.5 w-3.5" />{t('reviews.viewTimeline')}
                </button>
              </div>
            </CardHeader>
            <CardContent className="pt-0">
              {reviewsLoading ? <Skeleton className="h-48 w-full" /> : reviewsView === 'table' ? (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('reviews.scheduledMonth')}</TableHead>
                      <TableHead>{t('common.status')}</TableHead>
                      <TableHead>{t('reviews.emailSent')}</TableHead>
                      <TableHead>{t('reviews.smbSaved')}</TableHead>
                      <TableHead>{t('reviews.reviewDone')}</TableHead>
                      <TableHead>{t('reviews.completedBy')}</TableHead>
                      <TableHead>{t('reviews.invoiceNo')}</TableHead>
                      <TableHead>{t('reviews.invoiceSent')}</TableHead>
                      {(canResetReview || canSkip) && <TableHead></TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {reviews.length === 0 ? (
                      <TableRow><TableCell colSpan={canResetReview || canSkip ? 9 : 8} className="text-center text-muted-foreground">{t('common.noData')}</TableCell></TableRow>
                    ) : reviews.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell>{formatScheduledMonth(r.scheduledMonth, i18n.language)}</TableCell>
                        <TableCell>
                          <Badge variant={reviewLook(r, t as any).variant} title={r.skipReason ?? undefined}>
                            {reviewLook(r, t as any).text}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          {r.emailBounced
                            ? <XCircle className="h-4 w-4 text-destructive" />
                            : r.emailSent
                              ? <CheckCircle className="h-4 w-4 text-green-500" />
                              : <XCircle className="h-4 w-4 text-muted-foreground" />}
                        </TableCell>
                        <TableCell>{r.smbSaved ? <CheckCircle className="h-4 w-4 text-green-500" /> : <XCircle className="h-4 w-4 text-muted-foreground" />}</TableCell>
                        <TableCell className="text-sm text-muted-foreground">{r.completedAt ? formatDate(r.completedAt) : '-'}</TableCell>
                        <TableCell>{r.completedBy?.name ?? '-'}</TableCell>
                        <TableCell className="text-sm font-mono">
                          {invoiceByReviewId[r.id]?.invoiceNumber ?? <span className="text-muted-foreground font-sans">-</span>}
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {invoiceByReviewId[r.id]?.completedAt ? formatDate(invoiceByReviewId[r.id].completedAt!) : '-'}
                        </TableCell>
                        {(canResetReview || canSkip) && (
                          <TableCell className="text-right">
                            {canResetReview && r.status === 'completed' && r.scheduledMonth === currentMonthIso() && (
                              <Button size="sm" variant="outline" onClick={() => setResetTarget(r.id)}>
                                <RotateCcw className="h-3 w-3 mr-1" />
                                {t('reviews.resetReview')}
                              </Button>
                            )}
                            {canSkip && r.status === 'skipped' && (
                              <Button size="sm" variant="outline" disabled={unskipReviewMutation.isPending} onClick={() => unskipReviewMutation.mutate(r.id)}>
                                <Undo2 className="h-3 w-3 mr-1" />
                                {t('reviews.unskip')}
                              </Button>
                            )}
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              ) : (
                /* Timeline view */
                reviews.length === 0 ? (
                  <p className="text-center text-sm text-muted-foreground py-8">{t('common.noData')}</p>
                ) : (
                  <div className="relative pl-6">
                    <div className="absolute left-2.5 top-0 bottom-0 w-px bg-border" />
                    {reviews.map((r, idx) => {
                      const inv = invoiceByReviewId[r.id];
                      const look = reviewLook(r, t as any);
                      return (
                        <div key={r.id} className={`relative ${idx !== reviews.length - 1 ? 'pb-5' : ''}`}>
                          <div className={`absolute -left-[14px] top-1 h-3 w-3 rounded-full border-2 border-background ${look.dot}`} />
                          <div className="flex items-start justify-between gap-4">
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-medium">{formatScheduledMonth(r.scheduledMonth, i18n.language)}</span>
                                <Badge variant={look.variant} className="text-xs">
                                  {look.text}
                                </Badge>
                              </div>
                              {r.status === 'skipped' && r.skipReason && (
                                <p className="mt-1 text-xs text-muted-foreground italic">{t('reviews.skipReason')}: {r.skipReason}</p>
                              )}
                              <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                                {r.completedAt && <span>{t('reviews.reviewDone')}: {formatDate(r.completedAt)}</span>}
                                {r.completedBy && <span>{t('reviews.completedBy')}: {r.completedBy.name}</span>}
                                {r.emailBounced && <span className="flex items-center gap-0.5 text-destructive"><XCircle className="h-3 w-3" /> {t('reviews.emailBounced')}</span>}
                                {!r.emailBounced && r.emailSent && <span className="flex items-center gap-0.5"><CheckCircle className="h-3 w-3 text-green-500" /> {t('reviews.emailSent')}</span>}
                                {r.smbSaved && <span className="flex items-center gap-0.5"><CheckCircle className="h-3 w-3 text-green-500" /> {t('reviews.smbSaved')}</span>}
                                {inv?.invoiceNumber && <span>{t('reviews.invoiceNo')}: {inv.invoiceNumber}</span>}
                                {inv?.completedAt && <span>{t('reviews.invoiceSent')}: {formatDate(inv.completedAt)}</span>}
                              </div>
                            </div>
                            {canResetReview && r.status === 'completed' && r.scheduledMonth === currentMonthIso() && (
                              <Button size="sm" variant="outline" className="shrink-0" onClick={() => setResetTarget(r.id)}>
                                <RotateCcw className="h-3 w-3 mr-1" />
                                {t('reviews.resetReview')}
                              </Button>
                            )}
                            {canSkip && r.status === 'skipped' && (
                              <Button size="sm" variant="outline" className="shrink-0" disabled={unskipReviewMutation.isPending} onClick={() => unskipReviewMutation.mutate(r.id)}>
                                <Undo2 className="h-3 w-3 mr-1" />
                                {t('reviews.unskip')}
                              </Button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── INVOICES TAB ── */}
        <TabsContent value="invoices" className="mt-4">
          <Card>
            <CardContent className="pt-6">
              {invoicesLoading ? <Skeleton className="h-48 w-full" /> : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('common.status')}</TableHead>
                      <TableHead>{t('invoices.invoiceNumber')}</TableHead>
                      <TableHead>{t('invoices.createdAt')}</TableHead>
                      <TableHead>{t('invoices.completedAt')}</TableHead>
                      {canManageInvoices && <TableHead>{t('common.actions')}</TableHead>}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {invoices.length === 0 ? (
                      <TableRow>
                        <TableCell colSpan={canManageInvoices ? 5 : 4} className="text-center text-muted-foreground">
                          {t('common.noData')}
                        </TableCell>
                      </TableRow>
                    ) : invoices.map((inv) => (
                      <TableRow
                        key={inv.id}
                        className={canManageInvoices ? 'cursor-pointer transition-colors' : ''}
                        onClick={() => canManageInvoices && openInvoiceDialog(inv)}
                      >
                        <TableCell>
                          <Badge variant={invoiceBadgeVariant(inv.status)}>
                            {invoiceStatusLabel(inv.status)}
                          </Badge>
                        </TableCell>
                        <TableCell>{inv.invoiceNumber ?? '-'}</TableCell>
                        <TableCell>{formatDate(inv.createdAt)}</TableCell>
                        <TableCell>{inv.completedAt ? formatDate(inv.completedAt) : '-'}</TableCell>
                        {canManageInvoices && (
                          <TableCell onClick={(e) => e.stopPropagation()} className="text-right">
                            <div className="flex items-center justify-end gap-2">
                              {activeContract?.invoiceDelivery === 'e_invoice' && (
                                <Button size="sm" variant="secondary" onClick={() => setAccountingInvoice(inv)}>
                                  {t('invoices.sendToAccounting')}
                                </Button>
                              )}
                              {canResetInvoice && inv.status !== 'pending' && (
                                <Button size="sm" variant="outline" onClick={() => setResetInvoiceTarget(inv.id)}>
                                  <RotateCcw className="h-3 w-3 mr-1" />
                                  {t('invoices.resetInvoice')}
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── CONTRACT TAB ── */}
        <TabsContent value="contract" className="mt-4 space-y-4">
          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center gap-2">
                <Building2 className="h-4 w-4 text-muted-foreground" />
                <CardTitle className="text-base">{t('facility.basicInfo')}</CardTitle>
              </div>
            </CardHeader>
            <CardContent>
              <dl className="grid grid-cols-2 gap-x-8 gap-y-4">
                <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.customer')}</dt><dd className="text-sm">{facility.customer.name}</dd></div>
                {facility.customer.contactName && <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.contactName')}</dt><dd className="text-sm">{facility.customer.contactName}</dd></div>}
                {facility.customer.phone && <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('common.phone')}</dt><dd className="text-sm">{facility.customer.phone}</dd></div>}
                <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.facility')}</dt><dd className="text-sm">{facility.name}</dd></div>
                {facility.address && <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('common.address')}</dt><dd className="text-sm">{facility.address}</dd></div>}
                {facility.notes && <div className="col-span-2"><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('facility.facilityNotes')}</dt><dd className="text-sm whitespace-pre-wrap">{facility.notes}</dd></div>}
              </dl>
            </CardContent>
          </Card>

          {facility.contracts.map((c) => {
            const months = c.reviewFrequency === 'biannual' ? [1, 7]
              : c.reviewFrequency === 'quadannual' ? [1, 4, 7, 10]
              : c.reviewFrequency === 'custom' ? (c.customMonths ?? [])
              : null;
            const monthsStr = months && months.length > 0
              ? months.map((m) => new Intl.DateTimeFormat(i18n.language, { month: 'long' }).format(new Date(2024, m - 1, 1))).join(', ')
              : null;
            const fmtVal = (v: string | null | undefined) => (!v || isNaN(parseFloat(v)) ? null : formatCurrency(v));
            return (
              <Card key={c.id}>
                <CardHeader className="pb-3">
                  <div className="flex items-center gap-2">
                    <FileText className="h-4 w-4 text-muted-foreground" />
                    <CardTitle className="text-base">{c.contractNumber}</CardTitle>
                    <Badge variant={c.isActive ? 'success' : 'secondary'} className="ml-auto">
                      {c.isActive ? t('common.active') : t('common.inactive')}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent>
                  <dl className="grid grid-cols-2 gap-x-8 gap-y-4">
                    <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.contractNumber')}</dt><dd className="text-sm font-mono">{c.contractNumber}</dd></div>
                    {c.workOrderNumber && <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.workOrderNumber')}</dt><dd className="text-sm font-mono">{c.workOrderNumber}</dd></div>}
                    <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.startDate')}</dt><dd className="text-sm">{c.startDate ? formatDate(c.startDate) : '—'}</dd></div>
                    {c.endDate && <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.endDate')}</dt><dd className="text-sm">{formatDate(c.endDate)}</dd></div>}
                    <div>
                      <dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.frequency')}</dt>
                      <dd className="text-sm">{t(`frequency.${c.reviewFrequency}` as any)}{monthsStr && <span className="text-muted-foreground ml-1 text-xs">({monthsStr})</span>}</dd>
                    </div>
                    <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.invoiceDelivery')}</dt><dd className="text-sm">{t(`invoiceDelivery.${c.invoiceDelivery}` as any)}</dd></div>
                    {c.customerEmail && <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('facility.reviewEmail')}</dt><dd className="text-sm">{c.customerEmail}</dd></div>}
                    {c.invoiceEmail && <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('facility.invoiceEmail')}</dt><dd className="text-sm">{c.invoiceEmail}</dd></div>}
                    {c.valueWithoutVat && <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.valueExclVat')}</dt><dd className="text-sm font-mono">{fmtVal(c.valueWithoutVat) ?? c.valueWithoutVat}</dd></div>}
                    {c.valueWithoutVatPerYear && <div><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.valueExclVatYear')}</dt><dd className="text-sm font-mono">{fmtVal(c.valueWithoutVatPerYear) ?? c.valueWithoutVatPerYear}</dd></div>}
                    {c.notes && <div className="col-span-2"><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('contracts.contractNotes')}</dt><dd className="text-sm whitespace-pre-wrap">{c.notes}</dd></div>}
                    {c.smbPath && <div className="col-span-2"><dt className="text-xs font-medium text-muted-foreground mb-0.5">{t('facility.smbPath')}</dt><dd className="text-sm font-mono text-muted-foreground">{c.smbPath}</dd></div>}
                  </dl>
                </CardContent>
              </Card>
            );
          })}

          {/* Contract documents */}
          <Card>
            <CardHeader className="flex flex-row items-center justify-between">
              <CardTitle className="text-base">{t('facility.contractDocuments')}</CardTitle>
              {canManageContracts && activeContract && (
                <>
                  <input
                    ref={docInputRef}
                    type="file"
                    accept="application/pdf"
                    className="hidden"
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) handleDocUpload(f); e.target.value = ''; }}
                  />
                  <Button size="sm" variant="outline" disabled={docUploading} onClick={() => docInputRef.current?.click()}>
                    <Upload className="h-4 w-4 mr-1" />
                    {docUploading ? t('common.loading') : t('common.upload')}
                  </Button>
                </>
              )}
            </CardHeader>
            <CardContent className="space-y-2">
              {contractDocs.length === 0 ? (
                <p className="text-sm text-muted-foreground py-2">{t('common.noData')}</p>
              ) : contractDocs.map((doc) => (
                <div key={doc.url} className="rounded border overflow-hidden">
                  <div className="flex items-center gap-3 px-3 py-2">
                    <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
                    <span className="flex-1 text-sm truncate">{doc.filename}</span>
                    <div className="flex gap-1 shrink-0">
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-7 w-7"
                        disabled={previewLoading && previewDoc === doc.url}
                        onClick={() => handlePreviewToggle(doc.url)}
                        title={previewDoc === doc.url ? t('reviews.hidePreview') : t('reviews.showPreview')}
                      >
                        {previewDoc === doc.url ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                      </Button>
                      <Button size="icon" variant="ghost" className="h-7 w-7" asChild>
                        <a href={doc.url} download={doc.filename} target="_blank" rel="noreferrer" title={t('common.download')}>
                          <FileDown className="h-3.5 w-3.5" />
                        </a>
                      </Button>
                      {canManageContracts && activeContract && (
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7 text-destructive hover:text-destructive"
                          onClick={() => deleteDocMutation.mutate({ contractId: activeContract.id, filename: doc.filename })}
                          title={t('common.delete')}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                  {previewDoc === doc.url && (
                    previewLoading
                      ? <div className="border-t"><Skeleton className="w-full" style={{ height: '500px' }} /></div>
                      : previewBlobUrl
                        ? <iframe src={previewBlobUrl} className="w-full border-t" style={{ height: '500px' }} title={doc.filename} />
                        : null
                  )}
                </div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── AUDIT LOG TAB ── */}
        <TabsContent value="auditlog" className="mt-4">
          <Card>
            <CardContent className="pt-6">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('auditLog.timestamp')}</TableHead>
                    <TableHead>{t('auditLog.user')}</TableHead>
                    <TableHead>{t('auditLog.action')}</TableHead>
                    <TableHead>{t('auditLog.entity')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {auditLoading ? [...Array(5)].map((_, i) => (
                    <TableRow key={i}>{[...Array(4)].map((_, j) => <TableCell key={j}><Skeleton className="h-5 w-full" /></TableCell>)}</TableRow>
                  )) : auditEntries.length === 0 ? (
                    <TableRow><TableCell colSpan={4} className="text-center text-muted-foreground py-10">{t('common.noData')}</TableCell></TableRow>
                  ) : auditEntries.map((entry) => (
                    <TableRow key={entry.id}>
                      <TableCell className="text-xs">{formatDateTime(entry.createdAt)}</TableCell>
                      <TableCell className="text-sm">{entry.userEmail ?? '-'}</TableCell>
                      <TableCell><Badge variant="secondary" className="text-xs">{entry.action}</Badge></TableCell>
                      <TableCell className="text-xs text-muted-foreground">{entry.entityType ?? '-'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {isFetchingNextPage && (
                <div className="py-3 text-center text-sm text-muted-foreground">{t('common.loading')}</div>
              )}
              <div ref={auditLoadMoreRef} className="h-4" />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Invoice action dialog */}
      <Dialog open={!!invoiceDialog} onOpenChange={() => { setInvoiceDialog(null); setInvoiceNumber(''); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('invoices.title')}</DialogTitle>
            {invoiceDialog && (
              <p className="text-sm text-muted-foreground">
                {t('invoices.createdAt')}: {formatDateTime(invoiceDialog.createdAt)}
                {invoiceDialog.invoiceNumber && ` · ${invoiceDialog.invoiceNumber}`}
              </p>
            )}
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="inv-num">{t('invoices.invoiceNumber')}</Label>
              <Input
                id="inv-num"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                placeholder="INV-2025-001"
              />
            </div>
          </div>
          <DialogFooter className="flex-wrap gap-2 sm:justify-start">
            <Button variant="outline" onClick={() => { setInvoiceDialog(null); setInvoiceNumber(''); }}>
              {t('common.cancel')}
            </Button>
            {invoiceDialog?.status === 'pending' && activeContract?.invoiceDelivery === 'email' && (
              <Button variant="outline" onClick={() => { setEmailInvoiceTarget(invoiceDialog); setInvoiceDialog(null); }}>
                {t('invoices.sendByEmail')}
              </Button>
            )}
            {invoiceDialog?.status === 'pending' && activeContract?.invoiceDelivery === 'post' && (
              <Button disabled={updateInvoiceMutation.isPending} onClick={() => invoiceDialog && updateInvoiceMutation.mutate({ invoiceId: invoiceDialog.id, status: 'completed', num: invoiceNumber })}>
                {updateInvoiceMutation.isPending ? t('common.loading') : t('invoices.markSentPost')}
              </Button>
            )}
            {invoiceDialog?.status === 'pending' && activeContract?.invoiceDelivery === 'e_invoice' && (
              <Button disabled={updateInvoiceMutation.isPending} onClick={() => invoiceDialog && updateInvoiceMutation.mutate({ invoiceId: invoiceDialog.id, status: 'completed', num: invoiceNumber })}>
                {updateInvoiceMutation.isPending ? t('common.loading') : t('invoices.markEInvoiceCreated')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!resetTarget} onOpenChange={(open) => { if (!open) setResetTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('reviews.resetReview')}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{t('reviews.resetConfirm')}</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setResetTarget(null)}>{t('common.cancel')}</Button>
            <Button
              variant="destructive"
              disabled={resetReviewMutation.isPending}
              onClick={() => resetTarget && resetReviewMutation.mutate(resetTarget)}
            >
              {resetReviewMutation.isPending ? t('common.loading') : t('reviews.resetReview')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!skipTarget} onOpenChange={(open) => { if (!open) setSkipTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t('reviews.skipTitle', { month: skipTarget ? formatScheduledMonth(skipTarget.scheduledMonth, i18n.language) : '' })}
            </DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{t('reviews.skipDescription')}</p>
          <div className="space-y-2">
            <Label htmlFor="skip-reason">{t('reviews.skipReason')}</Label>
            <Textarea
              id="skip-reason"
              value={skipReason}
              maxLength={500}
              placeholder={t('reviews.skipReasonPlaceholder')}
              onChange={(e) => setSkipReason(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSkipTarget(null)}>{t('common.cancel')}</Button>
            <Button
              disabled={!skipReason.trim() || skipReviewMutation.isPending}
              onClick={() => skipTarget && skipReviewMutation.mutate({ reviewId: skipTarget.id, reason: skipReason.trim() })}
            >
              {skipReviewMutation.isPending ? t('common.loading') : t('reviews.skip')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!resetInvoiceTarget} onOpenChange={(open) => { if (!open) setResetInvoiceTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('invoices.resetInvoice')}</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">{t('invoices.resetInvoiceConfirm')}</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setResetInvoiceTarget(null)}>{t('common.cancel')}</Button>
            <Button
              variant="destructive"
              disabled={resetInvoiceMutation.isPending}
              onClick={() => resetInvoiceTarget && resetInvoiceMutation.mutate(resetInvoiceTarget)}
            >
              {resetInvoiceMutation.isPending ? t('common.loading') : t('invoices.resetInvoice')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <SendAccountingDialog
        invoice={accountingInvoice && facility && activeContract ? {
          id: accountingInvoice.id,
          customerName: facility.customer.name,
          facilityName: facility.name,
          contractNumber: activeContract.contractNumber,
          scheduledMonth: accountingInvoice.createdAt.slice(0, 7),
          invoiceNumber: accountingInvoice.invoiceNumber,
        } : null}
        onClose={() => setAccountingInvoice(null)}
        invalidateKeys={activeContract ? [['invoices-facility', activeContract.id]] : []}
      />

      <FacilityFormDialog
        open={editDialogOpen}
        onClose={() => { setEditDialogOpen(false); refetchFacility(); }}
        facilityId={id}
      />

      {uploadTarget && (
        <ReviewUploadDialog
          key={uploadTarget.id}
          open={!!uploadTarget}
          onClose={() => setUploadTarget(null)}
          reviewId={uploadTarget.id}
          hasEmail={hasEmail}
          contractEmailTemplateId={activeContract?.emailTemplateId}
          scheduledMonth={uploadTarget.scheduledMonth}
          onSuccess={handleUploadSuccess}
        />
      )}

      {emailInvoiceTarget && (
        <InvoiceEmailDialog
          open={!!emailInvoiceTarget}
          onClose={() => setEmailInvoiceTarget(null)}
          invoiceId={emailInvoiceTarget.id}
          invoiceNumber={emailInvoiceTarget.invoiceNumber}
          hasEmail={hasInvoiceEmail}
          onSuccess={() => {
            setEmailInvoiceTarget(null);
            refetchInvoices();
            queryClient.invalidateQueries({ queryKey: ['dashboard'] });
          }}
        />
      )}
    </div>
  );
}
