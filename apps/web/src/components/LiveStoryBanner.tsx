import { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  CopyCheck,
  Eye,
  EyeOff,
  Loader2,
  MessageSquareText,
  ShieldAlert,
  Sparkles,
  Wrench,
} from 'lucide-react';
import {
  useEventDetail,
  type ApiAuditLog,
  type ApiIngestionEvent,
} from '../lib/api.ts';
import { Button } from './ui/button.tsx';
import { Card } from './ui/primitives.tsx';

export interface LiveUploadActivity {
  eventId: string;
  filename: string;
  format: 'pdf' | 'csv' | 'json' | 'image';
  dedupReplayConfirmed: boolean;
  statementDetected?: boolean;
  isJsonEvent?: boolean;
  updatedAt: number;
}

interface LiveStoryBannerProps {
  latestEvent: ApiIngestionEvent | null;
  activeUpload: LiveUploadActivity | null;
  onInspectEvent: (eventId: string) => void;
  onOpenDlq: () => void;
}

type StoryTone = 'idle' | 'active' | 'success' | 'healed' | 'dedup' | 'quarantined';

interface PlainEnglishStory {
  tone: StoryTone;
  badge: string;
  headline: string;
  steps: string[];
  sourceLabel: string;
  eventId: string | null;
  showFixInDlq: boolean;
}

const STORY_MODE_STORAGE_KEY = 'resilix_simple_story_mode';

function readStoryModePreference(): boolean {
  try {
    const saved = localStorage.getItem(STORY_MODE_STORAGE_KEY);
    return saved === null ? true : saved === 'true';
  } catch {
    return true;
  }
}

function getFileMeta(payload: Record<string, unknown> | undefined): Record<string, unknown> | null {
  const raw = payload?.['_file_meta'];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

function extractRepairs(auditLogs: ApiAuditLog[]): string[] {
  const repairs: string[] = [];
  for (const log of auditLogs) {
    const list = log.metadata?.['repairs_applied'];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) {
          repairs.push(item.trim());
        }
      }
    }
  }
  return repairs;
}

function summarizeRepairExample(repairs: string[]): string {
  if (repairs.length === 0) return 'messy currency or math formatting';
  const currencyRepair = repairs.find((r) => /currency/i.test(r));
  if (currencyRepair) {
    const match = currencyRepair.match(/"([^"]+)"\s*->\s*"([^"]+)"/);
    if (match?.[1] && match[2]) {
      return `messy currency text ('${match[1]}' → '${match[2]}')`;
    }
    return 'messy currency symbols';
  }
  const mathRepair = repairs.find((r) => /amount|subtotal|grand_total/i.test(r));
  if (mathRepair) {
    return 'mismatched row or total math';
  }
  const dateRepair = repairs.find((r) => /date/i.test(r));
  if (dateRepair) {
    return 'non-standard date formatting';
  }
  return `${repairs.length} formatting issue${repairs.length === 1 ? '' : 's'}`;
}

function summarizeQuarantineReason(event: ApiIngestionEvent): string {
  const code = event.lastErrorCode ?? '';
  if (code.includes('SECURITY') || code.includes('INJECTION') || code.includes('TAMPERING')) {
    return 'hidden tampering or prompt-injection text';
  }
  if (code.includes('MISSING_VENDOR') || code.includes('MISSING_DOCUMENT_ID')) {
    return 'missing vendor name or document ID';
  }
  if (code.includes('HALLUCINATION')) {
    return 'unverified vendor or document ID mismatch';
  }
  if (event.status === 'DLQ_EXHAUSTED') {
    return 'repeated downstream timeouts after max retries';
  }
  return 'broken or invalid data';
}

export function buildPlainEnglishStory(params: {
  event: ApiIngestionEvent | null;
  auditLogs: ApiAuditLog[];
  activeUpload: LiveUploadActivity | null;
}): PlainEnglishStory {
  const { event, auditLogs, activeUpload } = params;

  // Instant duplicate replay from dropzone / sample button / composer
  if (activeUpload?.dedupReplayConfirmed) {
    const label = activeUpload.filename;
    const steps = [
      activeUpload.isJsonEvent
        ? 'Checked Idempotency-Key & SHA-256 fingerprint'
        : 'Checked file fingerprint (SHA-256)',
      `Found an exact duplicate of ${label} already saved`,
      'Blocked the repeat so your database stays clean!',
    ];
    return {
      tone: 'dedup',
      badge: 'Duplicate Stopped',
      headline: steps.join(' → '),
      steps,
      sourceLabel: label,
      eventId: activeUpload.eventId,
      showFixInDlq: false,
    };
  }

  if (!event) {
    const steps = [
      'Check for duplicates',
      'Read invoices or UPI statements',
      'Auto-fix messy formatting & math',
      'Save safely (or quarantine bad files)',
    ];
    return {
      tone: 'idle',
      badge: 'Ready & Watching',
      headline:
        'Drop any invoice PDF, Paytm/PhonePe UPI statement, CSV, JSON, or receipt below — this banner will narrate every step in plain English.',
      steps,
      sourceLabel: 'Waiting for first file or event',
      eventId: null,
      showFixInDlq: false,
    };
  }

  const fileMeta = getFileMeta(event.sanitizedPayload);
  const filename =
    (typeof fileMeta?.['filename'] === 'string' && fileMeta['filename']) ||
    (activeUpload?.eventId === event.id && !activeUpload.isJsonEvent ? activeUpload.filename : null);
  const formatRaw =
    (typeof fileMeta?.['format'] === 'string' && fileMeta['format']) ||
    (activeUpload?.eventId === event.id && !activeUpload.isJsonEvent ? activeUpload.format : null);
  const statementDetected = Boolean(fileMeta?.['statement_detected']);
  const lineItems = Array.isArray(event.sanitizedPayload?.['line_items'])
    ? (event.sanitizedPayload['line_items'] as unknown[])
    : [];
  const txCount = lineItems.length;
  const vendorName =
    typeof event.sanitizedPayload?.['vendor_name'] === 'string'
      ? event.sanitizedPayload['vendor_name']
      : null;

  const formatLabel =
    formatRaw === 'pdf'
      ? statementDetected
        ? 'UPI/bank statement PDF'
        : 'PDF'
      : formatRaw === 'csv'
        ? statementDetected
          ? 'UPI/bank statement CSV'
          : 'CSV spreadsheet'
        : formatRaw === 'image'
          ? 'receipt image'
          : formatRaw === 'json'
            ? 'JSON file'
            : 'event payload';

  const sourceLabel = filename
    ? `${filename}${vendorName ? ` · ${vendorName}` : ''}`
    : `${event.sourceSystem} · ${event.eventType}`;

  const repairs = extractRepairs(auditLogs);
  const hadHealing =
    event.status === 'HEALING' ||
    repairs.length > 0 ||
    auditLogs.some((log) => log.toState === 'HEALING');

  if (event.status === 'QUEUED' || event.status === 'VALIDATING' || event.status === 'PROCESSING') {
    const readStep =
      txCount > 0
        ? `Reading ${txCount} transaction${txCount === 1 ? '' : 's'} from your ${formatLabel}`
        : `Reading your ${formatLabel}`;
    const steps = [
      'Checked for duplicates (none found)',
      readStep,
      'Double-checking all math and safety rules right now…',
    ];
    return {
      tone: 'active',
      badge: 'Processing Live',
      headline: steps.join(' → '),
      steps,
      sourceLabel,
      eventId: event.id,
      showFixInDlq: false,
    };
  }

  if (event.status === 'HEALING') {
    const steps = [
      `Spotted messy formatting or math drift in your ${formatLabel}`,
      'Automatically cleaning and fixing the numbers right now…',
      'Re-checking before saving safely',
    ];
    return {
      tone: 'healed',
      badge: 'Self-Healing Active',
      headline: steps.join(' → '),
      steps,
      sourceLabel,
      eventId: event.id,
      showFixInDlq: false,
    };
  }

  if (event.status === 'QUARANTINED' || event.status === 'DLQ_EXHAUSTED') {
    const reason = summarizeQuarantineReason(event);
    const steps = [
      `Stopped a broken/tampered file (${reason}) before it could mess up your database`,
      'Sent to DLQ Workbench for 1-click Auto-Clean & manual review.',
    ];
    return {
      tone: 'quarantined',
      badge: event.status === 'QUARANTINED' ? 'Protected & Quarantined' : 'Sent to DLQ',
      headline: steps.join(' → '),
      steps,
      sourceLabel,
      eventId: event.id,
      showFixInDlq: true,
    };
  }

  // SUCCEEDED with self-healing
  if (hadHealing) {
    const repairSummary = summarizeRepairExample(repairs);
    const steps = [
      `Spotted ${repairSummary}`,
      txCount > 0
        ? `Automatically cleaned and fixed ${txCount} transaction${txCount === 1 ? '' : 's'}`
        : 'Automatically cleaned and fixed the numbers',
      'Saved safely to database!',
    ];
    return {
      tone: 'healed',
      badge: 'Auto-Fixed & Saved',
      headline: steps.join(' → '),
      steps,
      sourceLabel,
      eventId: event.id,
      showFixInDlq: false,
    };
  }

  // SUCCEEDED on Attempt 1
  const readStep =
    txCount > 0
      ? `Read ${txCount} transaction${txCount === 1 ? '' : 's'} from your ${formatLabel}`
      : `Read your ${formatLabel}`;
  const steps = [
    'Checked for duplicates (none found)',
    readStep,
    'Double-checked all math',
    'Saved safely to database!',
  ];
  return {
    tone: 'success',
    badge: statementDetected ? 'Statement Verified' : 'Verified & Saved',
    headline: steps.join(' → '),
    steps,
    sourceLabel,
    eventId: event.id,
    showFixInDlq: false,
  };
}

export function LiveStoryBanner({
  latestEvent,
  activeUpload,
  onInspectEvent,
  onOpenDlq,
}: LiveStoryBannerProps) {
  const [expanded, setExpanded] = useState<boolean>(readStoryModePreference);

  useEffect(() => {
    try {
      localStorage.setItem(STORY_MODE_STORAGE_KEY, String(expanded));
    } catch {
      // Ignore storage failures in restricted contexts
    }
  }, [expanded]);

  const targetEventId = activeUpload?.eventId ?? latestEvent?.id ?? null;
  const detailQuery = useEventDetail(targetEventId);

  const staleActiveUpload = Boolean(activeUpload && detailQuery.isError);
  const effectiveActiveUpload = staleActiveUpload ? null : activeUpload;
  const effectiveEvent = detailQuery.isError
    ? latestEvent
    : (detailQuery.data?.event ?? latestEvent);
  const auditLogs = detailQuery.isError ? [] : (detailQuery.data?.audit_logs ?? []);

  const story = useMemo(
    () =>
      buildPlainEnglishStory({
        event: effectiveEvent,
        auditLogs,
        activeUpload: effectiveActiveUpload,
      }),
    [effectiveEvent, auditLogs, effectiveActiveUpload]
  );

  const toneStyles: Record<
    StoryTone,
    { border: string; bg: string; badge: string; iconColor: string }
  > = {
    idle: {
      border: 'border-slate-200 dark:border-[#1E293B]',
      bg: 'bg-white dark:bg-[#0D1322]',
      badge: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
      iconColor: 'text-blue-500',
    },
    active: {
      border: 'border-blue-500/40 dark:border-[#3B82F6]/40',
      bg: 'bg-blue-500/5 dark:bg-[#3B82F6]/10',
      badge: 'bg-blue-500/15 text-blue-700 dark:text-blue-300',
      iconColor: 'text-blue-500',
    },
    success: {
      border: 'border-emerald-500/35 dark:border-emerald-500/30',
      bg: 'bg-emerald-500/5 dark:bg-emerald-500/8',
      badge: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
      iconColor: 'text-emerald-500',
    },
    healed: {
      border: 'border-amber-500/40 dark:border-amber-500/35',
      bg: 'bg-amber-500/5 dark:bg-amber-500/8',
      badge: 'bg-amber-500/15 text-amber-700 dark:text-amber-300',
      iconColor: 'text-amber-500',
    },
    dedup: {
      border: 'border-sky-500/40 dark:border-sky-500/35',
      bg: 'bg-sky-500/5 dark:bg-sky-500/8',
      badge: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
      iconColor: 'text-sky-500',
    },
    quarantined: {
      border: 'border-rose-500/40 dark:border-rose-500/35',
      bg: 'bg-rose-500/5 dark:bg-rose-500/8',
      badge: 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
      iconColor: 'text-rose-500',
    },
  };

  const styles = toneStyles[story.tone];

  const renderToneIcon = () => {
    switch (story.tone) {
      case 'active':
        return <Loader2 className={`h-4 w-4 animate-spin ${styles.iconColor}`} aria-hidden="true" />;
      case 'success':
        return <CheckCircle2 className={`h-4 w-4 ${styles.iconColor}`} aria-hidden="true" />;
      case 'healed':
        return <Sparkles className={`h-4 w-4 ${styles.iconColor}`} aria-hidden="true" />;
      case 'dedup':
        return <CopyCheck className={`h-4 w-4 ${styles.iconColor}`} aria-hidden="true" />;
      case 'quarantined':
        return <ShieldAlert className={`h-4 w-4 ${styles.iconColor}`} aria-hidden="true" />;
      default:
        return <MessageSquareText className={`h-4 w-4 ${styles.iconColor}`} aria-hidden="true" />;
    }
  };

  return (
    <Card
      role="status"
      aria-live="polite"
      aria-label="What Is Happening Right Now plain-English live story"
      className={`overflow-hidden border transition-colors ${styles.border} ${styles.bg}`}
    >
      <div className="px-4 py-3.5 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {renderToneIcon()}
            <span className="text-xs font-semibold tracking-tight text-slate-900 dark:text-slate-100">
              What Is Happening Right Now?
            </span>
            <span className={`rounded px-2 py-0.5 text-[11px] font-semibold ${styles.badge}`}>
              {story.badge}
            </span>
            <span className="hidden font-mono text-[11px] text-slate-500 dark:text-slate-400 md:inline">
              · {story.sourceLabel}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {story.showFixInDlq && (
              <Button size="sm" variant="destructive" onClick={onOpenDlq} className="h-7 px-2.5 text-[11px]">
                <Wrench className="h-3 w-3" aria-hidden="true" />
                <span>Fix in DLQ (1-Click)</span>
              </Button>
            )}
            {story.eventId && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => onInspectEvent(story.eventId!)}
                className="h-7 px-2.5 text-[11px]"
              >
                <span>Inspect</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </Button>
            )}
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              aria-pressed={expanded}
              className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white/80 px-2 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:text-slate-900 dark:border-[#1E293B] dark:bg-[#060913]/80 dark:text-slate-300 dark:hover:text-slate-100"
            >
              {expanded ? (
                <>
                  <EyeOff className="h-3 w-3" aria-hidden="true" />
                  <span>Compact</span>
                </>
              ) : (
                <>
                  <Eye className="h-3 w-3" aria-hidden="true" />
                  <span>Simple Story</span>
                </>
              )}
            </button>
          </div>
        </div>

        {expanded && (
          <div className="mt-2.5 space-y-2">
            <p className="text-sm font-medium leading-relaxed text-slate-900 dark:text-slate-100">
              {story.headline}
            </p>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
              {story.steps.map((step, idx) => (
                <span key={idx} className="inline-flex items-center gap-1.5">
                  <span className="rounded border border-slate-200/90 bg-white/80 px-2 py-0.5 dark:border-[#1E293B] dark:bg-[#060913]/70">
                    {idx + 1}. {step}
                  </span>
                  {idx < story.steps.length - 1 && (
                    <ArrowRight className="h-3 w-3 shrink-0 text-slate-400" aria-hidden="true" />
                  )}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
