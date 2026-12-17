import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { FileText, Mail, Paperclip, X } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { DocumentPreviewDialog, type PreviewableDocument } from './DocumentPreview';

interface SheetDocument { id: string; originalName: string; fileSize: number | null }
interface SheetProject {
  id: string; projectNumber: string; employeeId: string | null; employeeName: string | null;
  documents?: SheetDocument[];
}

// Must match SHEET_MAX_ATTACHMENT_BYTES / SHEET_MAX_EXTRA_FILES on the backend
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_EXTRA_FILES = 10;

const errorText = (err: unknown, t: (key: string) => string) =>
  err instanceof ApiError ? t(err.code) : t('errors.unknown');

function formatSize(bytes: number) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// "New project" sheet for the project manager: preview the PDF in-app, or email it to the assigned employee
export function ProjectSheetActions({ project, canSend }: { project: SheetProject; canSend: boolean }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language?.startsWith('en') ? 'en' : 'sl';
  const [preview, setPreview] = useState<PreviewableDocument | null>(null);
  const [sendOpen, setSendOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [documentIds, setDocumentIds] = useState<string[]>([]);
  const [files, setFiles] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);

  const documents = project.documents ?? [];
  const extraBytes = files.reduce((sum, f) => sum + f.size, 0)
    + documents.filter(d => documentIds.includes(d.id)).reduce((sum, d) => sum + (d.fileSize ?? 0), 0);
  const tooLarge = extraBytes > MAX_ATTACHMENT_BYTES;

  // The PDF lives in a blob URL while the preview is open
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.filePath); }, [preview]);

  const generate = useMutation({
    mutationFn: () => api.getBlob(`/pm/projects/${project.id}/sheet?lang=${lang}`),
    onSuccess: (blob) => setPreview({
      originalName: `projekt-${project.projectNumber.replace(/[^a-zA-Z0-9._-]+/g, '_')}.pdf`,
      filePath: URL.createObjectURL(blob),
      fileSize: blob.size,
    }),
    onError: (err) => toast.error(errorText(err, t)),
  });

  const send = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.append('message', message);
      form.append('lang', lang);
      form.append('documentIds', JSON.stringify(documentIds));
      files.forEach(f => form.append('files', f));
      return api.post<{ to: string }>(`/pm/projects/${project.id}/sheet/send`, form);
    },
    onSuccess: (data) => {
      toast.success(t('pm.sheet.sentOk', { to: data.to }));
      setSendOpen(false);
    },
    onError: (err) => toast.error(errorText(err, t)),
  });

  function openSend() {
    setMessage(t('pm.sheet.defaultMessage', { number: project.projectNumber }));
    setDocumentIds([]);
    setFiles([]);
    setSendOpen(true);
  }

  function toggleDocument(id: string, checked: boolean) {
    setDocumentIds(ids => checked ? [...ids, id] : ids.filter(x => x !== id));
  }

  function addFiles(list: FileList | null) {
    if (!list) return;
    setFiles(prev => [...prev, ...Array.from(list)].slice(0, MAX_EXTRA_FILES));
    if (fileInput.current) fileInput.current.value = '';
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => generate.mutate()} disabled={generate.isPending}>
        <FileText className="h-3.5 w-3.5 mr-1.5" />{generate.isPending ? t('common.loading') : t('pm.sheet.pdf')}
      </Button>
      {canSend && (
        <Button
          variant="outline"
          size="sm"
          onClick={openSend}
          disabled={!project.employeeId}
          title={project.employeeId ? undefined : t('errors.pm_no_manager')}
        >
          <Mail className="h-3.5 w-3.5 mr-1.5" />{t('pm.sheet.send')}
        </Button>
      )}

      <Dialog open={sendOpen} onOpenChange={o => { if (!send.isPending) setSendOpen(o); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle>{t('pm.sheet.sendTitle')}</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div className="text-sm">
              <span className="text-muted-foreground">{t('pm.sheet.recipient')}: </span>
              <span className="font-medium">{project.employeeName}</span>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">{t('pm.sheet.message')}</label>
              <Textarea value={message} onChange={e => setMessage(e.target.value)} rows={5} />
            </div>
            <p className="text-xs text-muted-foreground">{t('pm.sheet.attachmentHint')}</p>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-sm font-medium">{t('pm.sheet.attachments')}</label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => fileInput.current?.click()}
                  disabled={send.isPending || files.length >= MAX_EXTRA_FILES}
                >
                  <Paperclip className="h-3.5 w-3.5 mr-1.5" />{t('pm.sheet.addFiles')}
                </Button>
                <input ref={fileInput} type="file" multiple className="hidden" onChange={e => addFiles(e.target.files)} />
              </div>

              {documents.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs text-muted-foreground">{t('pm.sheet.projectDocuments')}</p>
                  {documents.map(doc => (
                    <label key={doc.id} className="flex items-center gap-2 text-sm cursor-pointer">
                      <Checkbox
                        checked={documentIds.includes(doc.id)}
                        onCheckedChange={c => toggleDocument(doc.id, c === true)}
                        disabled={send.isPending}
                      />
                      <span className="truncate flex-1">{doc.originalName}</span>
                      {doc.fileSize != null && <span className="text-xs text-muted-foreground shrink-0">{formatSize(doc.fileSize)}</span>}
                    </label>
                  ))}
                </div>
              )}

              {files.length > 0 && (
                <div className="space-y-1">
                  {files.map((f, i) => (
                    <div key={`${f.name}-${i}`} className="flex items-center gap-2 text-sm">
                      <Paperclip className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                      <span className="truncate flex-1">{f.name}</span>
                      <span className="text-xs text-muted-foreground shrink-0">{formatSize(f.size)}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 shrink-0"
                        onClick={() => setFiles(prev => prev.filter((_, j) => j !== i))}
                        disabled={send.isPending}
                        title={t('common.delete')}
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              {extraBytes > 0 && (
                <p className={`text-xs ${tooLarge ? 'text-destructive' : 'text-muted-foreground'}`}>
                  {tooLarge ? t('errors.pm_attachments_too_large') : t('pm.sheet.attachmentsSize', { size: formatSize(extraBytes) })}
                </p>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSendOpen(false)} disabled={send.isPending}>{t('common.cancel')}</Button>
            <Button onClick={() => send.mutate()} disabled={send.isPending || tooLarge}>
              <Mail className="h-4 w-4 mr-2" />{send.isPending ? t('pm.sheet.sending') : t('pm.sheet.sendButton')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DocumentPreviewDialog doc={preview} onClose={() => setPreview(null)} />
    </>
  );
}
