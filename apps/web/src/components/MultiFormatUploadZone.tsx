import { useMemo, useRef, useState, type DragEvent } from 'react';
import {
  AlertOctagon,
  ArrowRight,
  CheckCircle2,
  CopyCheck,
  Download,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Loader2,
  Play,
  ShieldAlert,
  Sparkles,
  UploadCloud,
  Wrench,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  generateSampleCleanInvoicePdfBytes,
  generateSampleDuplicateWebhookJson,
  generateSampleMessySettlementCsv,
  generateSamplePaytmUpiStatementPdfBytes,
  generateSampleTamperedInvoicePdfBytes,
  SAMPLE_DATASETS,
  type SampleDatasetDescriptor,
} from '../../../../packages/shared/src/sampleFiles.ts';
import {
  useEventDetail,
  useIngestFile,
  type ApiFileIngestResponse,
} from '../lib/api.ts';
import type { LiveUploadActivity } from './LiveStoryBanner.tsx';
import { Button } from './ui/button.tsx';
import { Card } from './ui/primitives.tsx';

interface MultiFormatUploadZoneProps {
  onInspectEvent: (eventId: string) => void;
  onOpenDlq: () => void;
  onActivityUpdate?: (activity: LiveUploadActivity) => void;
}

const ACCEPTED_EXTENSIONS = ['.pdf', '.csv', '.json', '.png', '.jpg', '.jpeg'];
const MAX_CLIENT_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB

interface ActiveUploadTracker {
  eventId: string;
  filename: string;
  format: 'pdf' | 'csv' | 'json' | 'image';
  sizeBytes: number;
  sha256Bytes: string;
  idempotentReplay: boolean;
  dedupReplayConfirmed?: boolean;
  response: ApiFileIngestResponse;
}

function buildSampleFile(dataset: SampleDatasetDescriptor, uniqueSuffix?: string): File {
  if (dataset.id === 'clean-pdf') {
    const bytes = generateSampleCleanInvoicePdfBytes(uniqueSuffix);
    return new File([bytes.slice().buffer], dataset.filename, { type: dataset.mimeType });
  }
  if (dataset.id === 'paytm-upi-pdf') {
    const bytes = generateSamplePaytmUpiStatementPdfBytes(uniqueSuffix);
    return new File([bytes.slice().buffer], dataset.filename, { type: dataset.mimeType });
  }
  if (dataset.id === 'messy-csv') {
    const csv = generateSampleMessySettlementCsv(uniqueSuffix);
    return new File([csv], dataset.filename, { type: dataset.mimeType });
  }
  if (dataset.id === 'duplicate-json') {
    const json = generateSampleDuplicateWebhookJson(uniqueSuffix);
    return new File([json], dataset.filename, { type: dataset.mimeType });
  }
  const bytes = generateSampleTamperedInvoicePdfBytes(uniqueSuffix);
  return new File([bytes.slice().buffer], dataset.filename, { type: dataset.mimeType });
}

function formatIcon(format: 'pdf' | 'csv' | 'json' | 'image') {
  switch (format) {
    case 'pdf':
      return FileText;
    case 'csv':
      return FileSpreadsheet;
    case 'json':
      return FileCode2;
    case 'image':
      return ImageIcon;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function MultiFormatUploadZone({
  onInspectEvent,
  onOpenDlq,
  onActivityUpdate,
}: MultiFormatUploadZoneProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [clientError, setClientError] = useState<string | null>(null);
  const [runningSampleId, setRunningSampleId] = useState<string | null>(null);
  const [activeUpload, setActiveUpload] = useState<ActiveUploadTracker | null>(null);

  const ingestFileMutation = useIngestFile();
  const detailQuery = useEventDetail(activeUpload?.eventId ?? null);

  const validateClientFile = (file: File): string | null => {
    const lower = file.name.toLowerCase();
    const validExt = ACCEPTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
    if (!validExt) {
      return `Unsupported file "${file.name}". Please upload a PDF, CSV, JSON, PNG, or JPG file.`;
    }
    if (file.size === 0) {
      return `File "${file.name}" is empty (0 bytes).`;
    }
    if (file.size > MAX_CLIENT_FILE_BYTES) {
      return `File "${file.name}" is ${formatBytes(file.size)}, which exceeds the 10 MB limit.`;
    }
    return null;
  };

  const handleUploadFile = async (
    file: File,
    options?: { idempotencyKey?: string; sourceSystem?: string; sendTwiceForDedup?: boolean }
  ) => {
    const validationErr = validateClientFile(file);
    if (validationErr) {
      setClientError(validationErr);
      toast.error(validationErr);
      return;
    }

    setClientError(null);
    try {
      const first = await ingestFileMutation.mutateAsync({
        file,
        sourceSystem: options?.sourceSystem,
        idempotencyKey: options?.idempotencyKey,
      });

      let finalResponse = first;
      let dedupReplayConfirmed = first.idempotent_replay;

      if (options?.sendTwiceForDedup) {
        const second = await ingestFileMutation.mutateAsync({
          file,
          sourceSystem: options?.sourceSystem,
          idempotencyKey: first.idempotency_key,
        });
        finalResponse = second;
        dedupReplayConfirmed = second.idempotent_replay;
      }

      setActiveUpload({
        eventId: finalResponse.event_id,
        filename: finalResponse.file_meta.filename,
        format: finalResponse.file_meta.format,
        sizeBytes: finalResponse.file_meta.size_bytes,
        sha256Bytes: finalResponse.file_meta.sha256_bytes,
        idempotentReplay: finalResponse.idempotent_replay,
        dedupReplayConfirmed,
        response: finalResponse,
      });

      onActivityUpdate?.({
        eventId: finalResponse.event_id,
        filename: finalResponse.file_meta.filename,
        format: finalResponse.file_meta.format,
        dedupReplayConfirmed,
        statementDetected: finalResponse.file_meta.statement_detected,
        updatedAt: Date.now(),
      });

      if (dedupReplayConfirmed) {
        toast.info('Duplicate file detected via SHA-256 fingerprint — zero duplicate rows created.');
      } else {
        toast.success(`Uploaded ${file.name} — pipeline verification started.`);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'File upload failed';
      setClientError(msg);
      toast.error(msg);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleUploadFile(file);
    }
  };

  const handleRunSample = async (dataset: SampleDatasetDescriptor) => {
    setRunningSampleId(dataset.id);
    try {
      const suffix = String(Date.now()).slice(-5);
      const file = buildSampleFile(dataset, suffix);
      await handleUploadFile(file, {
        sourceSystem: `sample-${dataset.format}`,
        sendTwiceForDedup: dataset.sendTwiceForDedup,
      });
    } finally {
      setRunningSampleId(null);
    }
  };

  const handleDownloadSample = (dataset: SampleDatasetDescriptor) => {
    const file = buildSampleFile(dataset);
    const url = URL.createObjectURL(file);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = dataset.filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    toast.success(`Downloaded ${dataset.filename} — drag & drop it to test live.`);
  };

  const liveEvent = detailQuery.data?.event ?? null;
  const liveAuditLogs = detailQuery.data?.audit_logs ?? [];

  const stepperStages = useMemo(() => {
    if (!activeUpload) return [];
    const status = liveEvent?.status ?? activeUpload.response.status;
    const hadHealing =
      status === 'HEALING' || liveAuditLogs.some((log) => log.toState === 'HEALING');
    const repairsCount = liveAuditLogs.reduce((acc, log) => {
      const repairs = log.metadata?.['repairs_applied'];
      return acc + (Array.isArray(repairs) ? repairs.length : 0);
    }, 0);
    const isQuarantined = status === 'QUARANTINED';
    const isDlqExhausted = status === 'DLQ_EXHAUSTED';
    const isSucceeded = status === 'SUCCEEDED';
    const isTerminal = isSucceeded || isQuarantined || isDlqExhausted;

    const parserMeta = activeUpload.response.file_meta;
    const parserDetail =
      parserMeta.format === 'pdf'
        ? `${parserMeta.statement_detected ? 'UPI/Bank Statement PDF' : 'PDF parser'} · ${parserMeta.page_count ?? 1} page${(parserMeta.page_count ?? 1) === 1 ? '' : 's'}`
        : parserMeta.format === 'csv'
          ? `${parserMeta.statement_detected ? 'UPI/Bank CSV' : 'CSV ledger'} · ${parserMeta.valid_row_count ?? parserMeta.row_count ?? 0} rows`
          : parserMeta.format === 'image'
            ? `Vision OCR · ${parserMeta.ocr_engine ?? 'Gemini Vision'}`
            : 'JSON schema parser';

    return [
      {
        step: 1,
        label: 'Fingerprint & Security Check',
        detail: activeUpload.dedupReplayConfirmed
          ? `SHA-256 ${activeUpload.sha256Bytes.slice(0, 10)}… matched existing event`
          : parserMeta.hidden_text_detected
            ? 'Hidden PDF directive flagged for security quarantine'
            : `SHA-256 ${activeUpload.sha256Bytes.slice(0, 10)}… verified unique`,
        state: parserMeta.hidden_text_detected
          ? ('error' as const)
          : ('done' as const),
      },
      {
        step: 2,
        label: 'Format Parser',
        detail: parserDetail,
        state: 'done' as const,
      },
      {
        step: 3,
        label: 'Math & Schema Verification',
        detail: isQuarantined
          ? liveEvent?.lastErrorCode ?? 'Blocked by security invariant'
          : hadHealing
            ? 'Detected recoverable format/math drift'
            : isSucceeded
              ? 'All row, subtotal & grand-total invariants passed'
              : 'Checking schema & financial arithmetic…',
        state: isQuarantined
          ? ('error' as const)
          : isTerminal || hadHealing
            ? ('done' as const)
            : ('active' as const),
      },
      {
        step: 4,
        label: 'Self-Healing',
        detail: isQuarantined
          ? 'Bypassed (permanent security failure — 0 retries)'
          : hadHealing && isSucceeded
            ? `Repaired ${repairsCount > 0 ? repairsCount : 1} field drift${repairsCount === 1 ? '' : 's'} automatically`
            : status === 'HEALING'
              ? 'Applying deterministic repairs…'
              : isSucceeded
                ? 'Not needed (passed on Attempt 1)'
                : 'Standby',
        state: isQuarantined
          ? ('skipped' as const)
          : status === 'HEALING'
            ? ('active' as const)
            : hadHealing
              ? ('healed' as const)
              : isSucceeded
                ? ('skipped' as const)
                : ('pending' as const),
      },
      {
        step: 5,
        label: 'Verified Commit / DLQ',
        detail: activeUpload.dedupReplayConfirmed
          ? 'Deduplicated — returned existing event without creating duplicate'
          : isSucceeded
            ? 'Committed as SUCCEEDED in PostgreSQL'
            : isQuarantined
              ? 'Isolated to QUARANTINED · Ready in DLQ Workbench'
              : isDlqExhausted
                ? 'Exhausted retries · Routed to DLQ Workbench'
                : 'Awaiting worker commit…',
        state: isSucceeded
          ? ('done' as const)
          : isQuarantined || isDlqExhausted
            ? ('error' as const)
            : ('active' as const),
      },
    ];
  }, [activeUpload, liveEvent, liveAuditLogs]);

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Universal File &amp; Transaction Intake
          </h2>
          <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
            Drop an invoice PDF, Paytm/PhonePe UPI statement, bank CSV, JSON webhook, or receipt image — or run one of the sample files below.
          </p>
        </div>
        <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
          PDF · CSV · JSON · PNG · JPG · Max 10 MB
        </div>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-5 xl:grid-cols-12">
        {/* Left: Drag-and-Drop Zone & Live Plain-English Stepper */}
        <div className="space-y-4 xl:col-span-6">
          <div
            role="region"
            aria-label="Multi-format file upload dropzone"
            onDragOver={(e) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            className={`group flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed px-5 py-7 text-center transition-colors ${
              dragActive
                ? 'border-blue-500 bg-blue-500/5 dark:border-[#3B82F6] dark:bg-[#3B82F6]/10'
                : 'border-slate-300 bg-slate-50/70 hover:border-blue-400 dark:border-[#26344B] dark:bg-[#060913]/60 dark:hover:border-[#3B82F6]/70'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              aria-label="Upload document file"
              accept=".pdf,.csv,.json,.png,.jpg,.jpeg,application/pdf,text/csv,application/json,image/png,image/jpeg"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  void handleUploadFile(file);
                }
                e.target.value = '';
              }}
            />

            <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 bg-white text-blue-600 shadow-xs transition-transform group-hover:scale-105 dark:border-[#1E293B] dark:bg-[#0D1322] dark:text-[#60A5FA]">
              {ingestFileMutation.isPending ? (
                <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
              ) : (
                <UploadCloud className="h-5 w-5" aria-hidden="true" />
              )}
            </div>

            <div className="mt-3 text-xs font-semibold text-slate-900 dark:text-slate-100">
              {ingestFileMutation.isPending
                ? 'Uploading & fingerprinting file…'
                : 'Drag & drop any file here, or click to browse'}
            </div>
            <p className="mt-1 max-w-sm text-[11px] text-slate-500 dark:text-slate-400">
              Files are parsed in memory, fingerprinted with SHA-256, verified for financial invariants, and self-healed automatically.
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-3 font-mono text-[10px] text-slate-500 dark:text-slate-400">
              <span className="inline-flex items-center gap-1">
                <FileText className="h-3 w-3 text-blue-500" aria-hidden="true" />
                .pdf
              </span>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <FileSpreadsheet className="h-3 w-3 text-emerald-500" aria-hidden="true" />
                .csv
              </span>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <FileCode2 className="h-3 w-3 text-violet-500" aria-hidden="true" />
                .json
              </span>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <ImageIcon className="h-3 w-3 text-amber-500" aria-hidden="true" />
                .png / .jpg
              </span>
            </div>
          </div>

          {clientError && (
            <div className="flex items-start gap-2 rounded-md border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              <AlertOctagon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{clientError}</span>
            </div>
          )}

          {/* Live Plain-English Processing Stepper */}
          {activeUpload && (
            <div
              aria-label="Live file processing stepper"
              className="rounded-lg border border-slate-200 bg-slate-50/80 p-4 dark:border-[#1E293B] dark:bg-[#060913]/80"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2.5 dark:border-[#1E293B]">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                    <span className="truncate">{activeUpload.filename}</span>
                    <span className="font-mono text-[10px] font-normal uppercase text-slate-500 dark:text-slate-400">
                      {activeUpload.format} · {formatBytes(activeUpload.sizeBytes)}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                    Event {activeUpload.eventId.slice(0, 8)}… · Status:{' '}
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {liveEvent?.status ?? activeUpload.response.status}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  {(liveEvent?.status === 'QUARANTINED' ||
                    liveEvent?.status === 'DLQ_EXHAUSTED') && (
                    <Button size="sm" variant="destructive" onClick={onOpenDlq}>
                      <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Fix in DLQ</span>
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onInspectEvent(activeUpload.eventId)}
                  >
                    <span>Inspect Trace</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>

              <ol className="mt-3 space-y-2">
                {stepperStages.map((stage) => {
                  const iconColor =
                    stage.state === 'done'
                      ? 'text-emerald-500'
                      : stage.state === 'healed'
                        ? 'text-amber-500'
                        : stage.state === 'error'
                          ? 'text-rose-500'
                          : stage.state === 'active'
                            ? 'text-blue-500'
                            : 'text-slate-400 dark:text-slate-600';

                  return (
                    <li
                      key={stage.step}
                      className="flex items-start justify-between gap-3 text-xs"
                    >
                      <div className="flex items-start gap-2.5">
                        <span className={`mt-0.5 shrink-0 ${iconColor}`}>
                          {stage.state === 'active' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          ) : stage.state === 'error' ? (
                            <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : stage.state === 'healed' ? (
                            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </span>
                        <div>
                          <span className="font-medium text-slate-900 dark:text-slate-100">
                            {stage.step}. {stage.label}
                          </span>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400">
                            {stage.detail}
                          </p>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}
        </div>

        {/* Right: One-Click "Try With Sample Data" Library */}
        <div className="xl:col-span-6">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Try With Sample Data (1-Click Live Upload or Download)
            </h3>
          </div>
          <div className="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {SAMPLE_DATASETS.map((sample) => {
              const Icon = formatIcon(sample.format);
              const isRunning = runningSampleId === sample.id && ingestFileMutation.isPending;

              const outcomeTone =
                sample.id === 'clean-pdf' || sample.id === 'paytm-upi-pdf'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : sample.id === 'messy-csv'
                    ? 'text-amber-600 dark:text-amber-400'
                    : sample.id === 'duplicate-json'
                      ? 'text-blue-600 dark:text-blue-400'
                      : 'text-rose-600 dark:text-rose-400';

              return (
                <div
                  key={sample.id}
                  className={`flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-3.5 transition-colors hover:border-slate-300 dark:border-[#1E293B] dark:bg-[#060913]/60 dark:hover:border-slate-700 ${
                    sample.id === 'paytm-upi-pdf' ? 'sm:col-span-2' : ''
                  }`}
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Icon className="h-4 w-4 shrink-0 text-slate-500 dark:text-slate-400" aria-hidden="true" />
                        <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {sample.title}
                        </div>
                      </div>
                      <span className="font-mono text-[10px] uppercase text-slate-400">
                        {sample.format}
                      </span>
                    </div>
                    <div className="mt-1 truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      {sample.filename}
                    </div>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
                      {sample.description}
                    </p>
                  </div>

                  <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-100 pt-2.5 dark:border-[#1E293B]">
                    <span className={`font-mono text-[10px] font-semibold ${outcomeTone}`}>
                      {sample.expectedOutcome}
                    </span>
                    <div className="flex items-center gap-1">
                      <Button
                        size="icon"
                        variant="ghost"
                        onClick={() => handleDownloadSample(sample)}
                        aria-label={`Download ${sample.filename}`}
                        title={`Download ${sample.filename}`}
                        className="h-7 w-7"
                      >
                        <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={ingestFileMutation.isPending}
                        onClick={() => void handleRunSample(sample)}
                        className="h-7 px-2.5 text-[11px]"
                      >
                        {isRunning ? (
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        ) : sample.sendTwiceForDedup ? (
                          <CopyCheck className="h-3 w-3" aria-hidden="true" />
                        ) : (
                          <Play className="h-3 w-3" aria-hidden="true" />
                        )}
                        <span>Run</span>
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </Card>
  );
}
