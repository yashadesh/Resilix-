import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  FileText,
  GitCompare,
  Layers,
  ShieldAlert,
  Terminal,
} from 'lucide-react';
import { useEventDetail, type ApiFileMetadata, type ApiTraceSpan } from '../lib/api.ts';
import { StatusIndicator } from './StatusIndicator.tsx';
import { Button } from './ui/button.tsx';
import { Skeleton } from './ui/primitives.tsx';
import { Sheet } from './ui/sheet.tsx';

interface EventInspectorDrawerProps {
  eventId: string | null;
  onClose: () => void;
  onOpenDlq?: () => void;
}

type DrawerTab = 'timeline' | 'trace' | 'diff';

function computePayloadDiff(
  original: Record<string, unknown>,
  current: Record<string, unknown>
): Array<{ key: string; before: string; after: string; changed: boolean }> {
  const keys = Array.from(new Set([...Object.keys(original), ...Object.keys(current)])).sort();
  return keys.map((key) => {
    const before = JSON.stringify(original[key], null, 2) ?? 'undefined';
    const after = JSON.stringify(current[key], null, 2) ?? 'undefined';
    return {
      key,
      before,
      after,
      changed: before !== after,
    };
  });
}

function getServiceBarClass(service: string, status: ApiTraceSpan['status']): string {
  if (status === 'ERROR') return 'bg-rose-500';
  if (service.includes('worker')) return 'bg-[#8B5CF6]';
  return 'bg-[#3B82F6]';
}

export function EventInspectorDrawer({
  eventId,
  onClose,
  onOpenDlq,
}: EventInspectorDrawerProps) {
  const [tab, setTab] = useState<DrawerTab>('timeline');
  const [copiedField, setCopiedField] = useState<'hash' | 'trace' | null>(null);
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(null);
  const { data, isLoading, isError, error, refetch } = useEventDetail(eventId);

  const initialPayload = useMemo(() => {
    if (!data) return null;
    const queuedLog = data.audit_logs.find((log) => log.toState === 'QUEUED');
    const fromLog = queuedLog?.metadata?.['initial_payload'];
    if (fromLog && typeof fromLog === 'object' && !Array.isArray(fromLog)) {
      return fromLog as Record<string, unknown>;
    }
    return data.event.sanitizedPayload;
  }, [data]);

  const diffRows = useMemo(() => {
    if (!data || !initialPayload) return [];
    return computePayloadDiff(initialPayload, data.event.sanitizedPayload);
  }, [data, initialPayload]);

  const fileMeta = useMemo<ApiFileMetadata | null>(() => {
    const raw = data?.event.sanitizedPayload?.['_file_meta'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (typeof rec['filename'] !== 'string' || typeof rec['format'] !== 'string') return null;
    return rec as unknown as ApiFileMetadata;
  }, [data]);

  const traceSpans = data?.trace_spans ?? [];

  const waterfallBounds = useMemo(() => {
    if (traceSpans.length === 0) {
      return { minStart: 0, totalDurationMs: 1 };
    }
    const minStart = Math.min(...traceSpans.map((s) => s.startTimeMs));
    const maxEnd = Math.max(...traceSpans.map((s) => s.endTimeMs));
    return {
      minStart,
      totalDurationMs: Math.max(0.5, Number((maxEnd - minStart).toFixed(2))),
    };
  }, [traceSpans]);

  const selectedSpan = useMemo(() => {
    if (traceSpans.length === 0) return null;
    if (selectedSpanId) {
      const exact = traceSpans.find((s) => s.spanId === selectedSpanId);
      if (exact) return exact;
    }
    return traceSpans[0] ?? null;
  }, [traceSpans, selectedSpanId]);

  const copyValue = (val: string, field: 'hash' | 'trace') => {
    navigator.clipboard?.writeText(val);
    setCopiedField(field);
    setTimeout(() => setCopiedField(null), 1400);
  };

  return (
    <Sheet
      open={Boolean(eventId)}
      onClose={onClose}
      title={data ? `${data.event.sourceSystem} / ${data.event.eventType}` : 'Event Inspector'}
      subtitle={data ? `ID: ${data.event.id} · Key: ${data.event.idempotencyKey}` : eventId ?? ''}
    >
      {isLoading && (
        <div className="space-y-4">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-10 w-64" />
          <Skeleton className="h-56 w-full" />
        </div>
      )}

      {isError && (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/10 p-4 text-xs text-rose-600 dark:text-rose-300">
          <p className="font-semibold">Failed to load event inspection detail</p>
          <p className="mt-1 font-mono">{error instanceof Error ? error.message : 'Unknown error'}</p>
          <Button variant="outline" size="sm" onClick={() => void refetch()} className="mt-3">
            Retry
          </Button>
        </div>
      )}

      {data && (
        <div className="space-y-6">
          {/* Summary Strip */}
          <div className="grid grid-cols-2 gap-4 rounded-lg border border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#060913] p-4 sm:grid-cols-4">
            <div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">Status</div>
              <div className="mt-1.5">
                <StatusIndicator status={data.event.status} />
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">Attempts</div>
              <div className="mt-1.5 font-mono text-sm font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                {data.event.attemptCount} / {data.event.maxAttempts}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">Payload SHA-256</div>
              <button
                type="button"
                onClick={() => copyValue(data.event.payloadHash, 'hash')}
                className="mt-1.5 inline-flex items-center gap-1.5 font-mono text-xs text-blue-600 dark:text-[#3B82F6] hover:underline"
              >
                <span>
                  {data.event.payloadHash.slice(0, 10)}…{data.event.payloadHash.slice(-6)}
                </span>
                {copiedField === 'hash' ? (
                  <Check className="h-3 w-3 text-emerald-500" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
              </button>
            </div>
            <div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">W3C Trace ID</div>
              {data.event.traceId ? (
                <div className="mt-1.5 flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setTab('trace')}
                    className="font-mono text-xs text-violet-600 dark:text-[#8B5CF6] hover:underline"
                    title="Inspect distributed trace waterfall"
                  >
                    {data.event.traceId.slice(0, 12)}…
                  </button>
                  <button
                    type="button"
                    onClick={() => copyValue(data.event.traceId!, 'trace')}
                    aria-label="Copy W3C Trace ID"
                    className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                  >
                    {copiedField === 'trace' ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </div>
              ) : (
                <div className="mt-1.5 font-mono text-xs text-slate-400">Unassigned</div>
              )}
            </div>
          </div>

          {/* Source File / Document Metadata (when ingested via /api/v1/files/ingest) */}
          {fileMeta && (
            <div className="rounded-lg border border-slate-200 bg-white p-4 dark:border-[#1E293B] dark:bg-[#060913]/80">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2 dark:border-[#1E293B]">
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-slate-100">
                  <FileText className="h-3.5 w-3.5 text-blue-500" aria-hidden="true" />
                  <span>Source Document Metadata</span>
                </div>
                <span className="font-mono text-[11px] uppercase text-blue-600 dark:text-[#60A5FA]">
                  {fileMeta.format} · {fileMeta.adapter_name}
                </span>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                <div>
                  <div className="text-[10px] text-slate-500 dark:text-slate-400">Filename</div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-slate-900 dark:text-slate-100" title={fileMeta.filename}>
                    {fileMeta.filename}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500 dark:text-slate-400">File Size</div>
                  <div className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-900 dark:text-slate-100">
                    {fileMeta.size_bytes < 1024
                      ? `${fileMeta.size_bytes} B`
                      : `${(fileMeta.size_bytes / 1024).toFixed(1)} KB`}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500 dark:text-slate-400">
                    {fileMeta.format === 'pdf'
                      ? 'Pages'
                      : fileMeta.format === 'csv'
                        ? 'Parsed Rows'
                        : fileMeta.format === 'image'
                          ? 'OCR Engine'
                          : 'MIME Type'}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] tabular-nums text-slate-900 dark:text-slate-100">
                    {fileMeta.format === 'pdf'
                      ? `${fileMeta.page_count ?? 1} page(s)`
                      : fileMeta.format === 'csv'
                        ? `${fileMeta.valid_row_count ?? fileMeta.row_count ?? 0}/${fileMeta.row_count ?? 0} valid`
                        : fileMeta.format === 'image'
                          ? fileMeta.ocr_engine ?? 'Gemini Vision'
                          : fileMeta.mime_type}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500 dark:text-slate-400">Sanitization</div>
                  <div className="mt-0.5 font-mono text-[11px] text-slate-900 dark:text-slate-100">
                    {fileMeta.hidden_text_detected
                      ? 'Hidden text flagged'
                      : `${fileMeta.sanitized_zero_width_count ?? 0} hidden chars stripped`}
                  </div>
                </div>
              </div>

              {fileMeta.isolated_rows && fileMeta.isolated_rows.length > 0 && (
                <div className="mt-3 rounded border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                  <span className="font-semibold">
                    {fileMeta.isolated_rows.length} corrupted CSV row(s) isolated
                  </span>{' '}
                  without crashing the batch (rows:{' '}
                  {fileMeta.isolated_rows.map((r) => `#${r.row_number}`).join(', ')}).
                </div>
              )}

              {fileMeta.security_flags && fileMeta.security_flags.length > 0 && (
                <div className="mt-3 flex items-start gap-2 rounded border border-rose-500/30 bg-rose-500/5 px-3 py-2 font-mono text-[11px] text-rose-600 dark:text-rose-400">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>Security Scanner Flags: {fileMeta.security_flags.join(', ')}</span>
                </div>
              )}
            </div>
          )}

          {/* Last Error Banner */}
          {data.event.lastErrorReason && (
            <div className="flex items-start justify-between gap-4 rounded-md border border-rose-500/40 bg-rose-500/10 p-3.5 text-xs">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500" aria-hidden="true" />
                <div>
                  <div className="font-mono font-semibold text-rose-600 dark:text-rose-400">
                    {data.event.lastErrorCode ?? 'PROCESSING_ERROR'}
                  </div>
                  <p className="mt-1 text-slate-700 dark:text-rose-200">
                    {data.event.lastErrorReason}
                  </p>
                </div>
              </div>
              {data.dead_letter_records.length > 0 && onOpenDlq && (
                <Button variant="destructive" size="sm" onClick={onOpenDlq}>
                  Triage in DLQ
                </Button>
              )}
            </div>
          )}

          {/* View Switcher */}
          <div className="flex flex-wrap items-center gap-1 rounded-md border border-slate-200 dark:border-[#1E293B] bg-slate-100 dark:bg-[#060913] p-1 w-fit">
            <button
              type="button"
              onClick={() => setTab('timeline')}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                tab === 'timeline'
                  ? 'bg-white dark:bg-[#1E293B] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Audit Timeline ({data.audit_logs.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('trace')}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                tab === 'trace'
                  ? 'bg-white dark:bg-[#1E293B] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Trace Waterfall ({traceSpans.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('diff')}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                tab === 'diff'
                  ? 'bg-white dark:bg-[#1E293B] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              <GitCompare className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                Payload Diff ({diffRows.filter((r) => r.changed).length} healed)
              </span>
            </button>
          </div>

          {/* Interactive Vertical Audit Timeline */}
          {tab === 'timeline' && (
            <ol className="relative space-y-4 border-l border-slate-200 dark:border-[#1E293B] pl-5">
              {data.audit_logs.map((log) => {
                const repairs = Array.isArray(log.metadata?.['repairs_applied'])
                  ? (log.metadata['repairs_applied'] as string[])
                  : [];
                const action =
                  typeof log.metadata?.['action'] === 'string' ? log.metadata['action'] : null;

                return (
                  <li key={log.id} className="relative">
                    <span
                      aria-hidden="true"
                      className="absolute -left-[25px] top-1.5 h-2.5 w-2.5 rounded-full border-2 border-white dark:border-[#0D1322] bg-[#3B82F6]"
                    />
                    <div className="rounded-md border border-slate-200 dark:border-[#1E293B] bg-slate-50/70 dark:bg-[#060913] p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
                        <div className="flex items-center gap-2">
                          <span className="text-slate-500 dark:text-slate-400">
                            {log.fromState ?? 'INIT'} →
                          </span>
                          <span className="font-semibold text-slate-900 dark:text-slate-100">
                            {log.toState}
                          </span>
                          {action && (
                            <span className="text-violet-600 dark:text-[#8B5CF6]">
                              · {action}
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-3 text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                          <span>{log.workerId}</span>
                          <span className="inline-flex items-center gap-1 text-blue-600 dark:text-[#3B82F6]">
                            <Clock className="h-3 w-3" aria-hidden="true" />
                            {log.latencyMs} ms
                          </span>
                          <span>{new Date(log.createdAt).toLocaleTimeString()}</span>
                        </div>
                      </div>

                      {repairs.length > 0 && (
                        <ul className="mt-2 space-y-1 font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
                          {repairs.map((repair, idx) => (
                            <li key={idx}>+ {repair}</li>
                          ))}
                        </ul>
                      )}

                      {Object.keys(log.metadata ?? {}).length > 0 && (
                        <details className="mt-2">
                          <summary className="cursor-pointer font-mono text-[11px] text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200">
                            Inspect transition metadata
                          </summary>
                          <pre className="mt-2 max-h-40 overflow-auto rounded border border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0D1322] p-2.5 font-mono text-[11px] text-slate-700 dark:text-slate-300">
                            {JSON.stringify(log.metadata, null, 2)}
                          </pre>
                        </details>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}

          {/* OpenTelemetry Trace Span Waterfall Visualizer */}
          {tab === 'trace' && (
            <div className="space-y-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Shows every millisecond spent across the API gateway, file parser, Redis idempotency check, PostgreSQL insert, and background worker under one W3C distributed trace. Click any span row to inspect its attributes.
              </p>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#060913] px-3.5 py-2.5 font-mono text-xs">
                <div>
                  <span className="text-slate-500 dark:text-slate-400">trace_id: </span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">
                    {data.event.traceId ?? 'Not recorded'}
                  </span>
                </div>
                {traceSpans.length > 0 && (
                  <span className="tabular-nums text-blue-600 dark:text-[#3B82F6]">
                    Total Trace Span: {waterfallBounds.totalDurationMs.toFixed(2)} ms · {traceSpans.length} spans
                  </span>
                )}
              </div>

              {traceSpans.length === 0 ? (
                <div className="space-y-3 rounded-md border border-slate-200 dark:border-[#1E293B] bg-slate-50/60 dark:bg-[#060913] p-4">
                  <p className="text-xs text-slate-600 dark:text-slate-300">
                    No live in-memory OpenTelemetry spans are buffered for this event (it may have been ingested before the latest server restart or without an active trace exporter). Below are the persisted PostgreSQL transition timings:
                  </p>
                  <div className="space-y-2">
                    {data.audit_logs.map((log) => (
                      <div
                        key={log.id}
                        className="flex items-center justify-between rounded border border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0D1322] px-3 py-2 font-mono text-[11px]"
                      >
                        <span className="text-slate-800 dark:text-slate-200">
                          {log.fromState ?? 'INIT'} → {log.toState} ({log.workerId})
                        </span>
                        <span className="tabular-nums text-blue-600 dark:text-[#3B82F6]">
                          {log.latencyMs} ms
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  {/* Legend */}
                  <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono text-slate-500 dark:text-slate-400">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2.5 w-2.5 rounded-xs bg-[#3B82F6]" />
                      resilix-api
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2.5 w-2.5 rounded-xs bg-[#8B5CF6]" />
                      resilix-worker
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="h-2.5 w-2.5 rounded-xs bg-rose-500" />
                      error span
                    </span>
                  </div>

                  {/* Waterfall Rows */}
                  <div className="divide-y divide-slate-200 dark:divide-[#1E293B] rounded-md border border-slate-200 dark:border-[#1E293B]">
                    {traceSpans.map((span) => {
                      const offsetPct = Math.max(
                        0,
                        Math.min(
                          96,
                          ((span.startTimeMs - waterfallBounds.minStart) /
                            waterfallBounds.totalDurationMs) *
                            100
                        )
                      );
                      const widthPct = Math.max(
                        2.5,
                        Math.min(
                          100 - offsetPct,
                          (span.durationMs / waterfallBounds.totalDurationMs) * 100
                        )
                      );
                      const isSelected = selectedSpan?.spanId === span.spanId;

                      return (
                        <button
                          key={span.spanId}
                          type="button"
                          onClick={() => setSelectedSpanId(span.spanId)}
                          className={`grid w-full grid-cols-12 items-center gap-2 px-3 py-2.5 text-left transition-colors ${
                            isSelected
                              ? 'bg-blue-500/10 dark:bg-[#3B82F6]/15'
                              : 'bg-white dark:bg-[#0D1322] hover:bg-slate-50 dark:hover:bg-slate-800/40'
                          }`}
                        >
                          <div className="col-span-5 min-w-0">
                            <div className="truncate font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
                              {span.name}
                            </div>
                            <div className="truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                              {span.service} · {span.spanId.slice(0, 8)}
                            </div>
                          </div>

                          <div className="col-span-5">
                            <div className="relative h-3.5 w-full rounded bg-slate-100 dark:bg-[#060913]">
                              <div
                                className={`absolute top-0.5 h-2.5 rounded ${getServiceBarClass(
                                  span.service,
                                  span.status
                                )}`}
                                style={{
                                  left: `${offsetPct}%`,
                                  width: `${widthPct}%`,
                                }}
                              />
                            </div>
                          </div>

                          <div className="col-span-2 text-right font-mono text-[11px] font-medium tabular-nums text-slate-700 dark:text-slate-300">
                            {span.durationMs.toFixed(2)} ms
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Clicked Span Inspector */}
                  {selectedSpan && (
                    <div className="rounded-md border border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#060913] p-3.5 font-mono text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-[#1E293B] pb-2">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          Span: {selectedSpan.name}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400">
                          span_id={selectedSpan.spanId}
                          {selectedSpan.parentSpanId
                            ? ` · parent=${selectedSpan.parentSpanId}`
                            : ' · root'}
                        </span>
                      </div>
                      <pre className="mt-2 max-h-40 overflow-auto text-[11px] text-slate-700 dark:text-slate-300">
                        {JSON.stringify(
                          {
                            service: selectedSpan.service,
                            status: selectedSpan.status,
                            duration_ms: selectedSpan.durationMs,
                            attributes: selectedSpan.attributes,
                          },
                          null,
                          2
                        )}
                      </pre>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* Side-by-Side Sanitized vs Self-Healed Payload Diff Viewer */}
          {tab === 'diff' && (
            <div className="space-y-4">
              <div className="overflow-x-auto rounded-md border border-slate-200 dark:border-[#1E293B]">
                <table className="w-full text-left font-mono text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#060913] text-slate-500 dark:text-slate-400">
                      <th className="px-3 py-2 font-medium">Field</th>
                      <th className="px-3 py-2 font-medium">Initial Sanitized Payload</th>
                      <th className="px-3 py-2 font-medium">Current / Self-Healed Payload</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-[#1E293B]">
                    {diffRows.map((row) => (
                      <tr
                        key={row.key}
                        className={
                          row.changed
                            ? 'bg-emerald-500/5 dark:bg-emerald-500/10'
                            : 'bg-white dark:bg-[#0D1322]'
                        }
                      >
                        <td className="px-3 py-2 align-top font-semibold text-slate-800 dark:text-slate-200">
                          {row.key}
                          {row.changed && (
                            <span className="ml-1.5 text-[10px] text-emerald-600 dark:text-emerald-400">
                              HEALED
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 align-top whitespace-pre-wrap text-[11px] text-slate-600 dark:text-slate-400">
                          {row.before}
                        </td>
                        <td
                          className={`px-3 py-2 align-top whitespace-pre-wrap text-[11px] ${
                            row.changed
                              ? 'font-medium text-emerald-700 dark:text-emerald-300'
                              : 'text-slate-700 dark:text-slate-300'
                          }`}
                        >
                          {row.after}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </Sheet>
  );
}
