import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { motion } from 'motion/react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertTriangle,
  Database,
  Info,
  Play,
  RefreshCw,
  Search,
} from 'lucide-react';
import type { EventStatus } from '../../../../packages/shared/src/schemas.ts';
import {
  queryKeys,
  useEventsList,
  useMetricsSummary,
  type ApiIngestResponse,
} from '../lib/api.ts';
import { useTheme } from '../lib/theme.tsx';
import { CustomEventPayloadComposer } from './CustomEventPayloadComposer.tsx';
import { LiveStoryBanner, type LiveUploadActivity } from './LiveStoryBanner.tsx';
import { MultiFormatUploadZone } from './MultiFormatUploadZone.tsx';
import { PipelineTopology } from './PipelineTopology.tsx';
import { StatusIndicator } from './StatusIndicator.tsx';
import { Button } from './ui/button.tsx';
import { Card, CardContent, CardHeader, Input, Skeleton } from './ui/primitives.tsx';

interface CommandCenterViewProps {
  onSelectEvent: (eventId: string) => void;
  onOpenSimulator: () => void;
  onOpenDlq?: () => void;
}

function MetricHelpTooltip({ label, description }: { label: string; description: string }) {
  return (
    <span className="group relative inline-flex items-center">
      <button
        type="button"
        aria-label={`About ${label}`}
        className="ml-1 inline-flex rounded text-slate-400 hover:text-slate-600 focus:outline-none focus:ring-1 focus:ring-[#3B82F6] dark:text-slate-500 dark:hover:text-slate-300"
      >
        <Info className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
      <span
        role="tooltip"
        className="pointer-events-none absolute bottom-full left-1/2 z-30 mb-2 hidden w-60 -translate-x-1/2 rounded-md border border-slate-200 bg-white p-2.5 text-[11px] font-normal leading-relaxed text-slate-600 shadow-lg group-hover:block group-focus-within:block dark:border-[#1E293B] dark:bg-[#0D1322] dark:text-slate-300"
      >
        {description}
      </span>
    </span>
  );
}

const STATUS_FILTERS: ReadonlyArray<{ value: EventStatus | 'ALL'; label: string }> = [
  { value: 'ALL', label: 'All' },
  { value: 'SUCCEEDED', label: 'Succeeded' },
  { value: 'HEALING', label: 'Healing' },
  { value: 'PROCESSING', label: 'Processing' },
  { value: 'DLQ_EXHAUSTED', label: 'DLQ' },
  { value: 'QUARANTINED', label: 'Quarantined' },
];

export function CommandCenterView({
  onSelectEvent,
  onOpenSimulator,
  onOpenDlq,
}: CommandCenterViewProps) {
  const { theme } = useTheme();
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<EventStatus | 'ALL'>('ALL');
  const [sourceFilter, setSourceFilter] = useState('');
  const [searchKey, setSearchKey] = useState('');
  const [activeUpload, setActiveUpload] = useState<LiveUploadActivity | null>(null);

  const metricsQuery = useMetricsSummary();
  const eventsQuery = useEventsList({
    status: statusFilter,
    source_system: sourceFilter,
    idempotency_key: searchKey,
    limit: 30,
    offset: 0,
  });

  const refetchTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);

  useEffect(() => {
    return () => {
      for (const timer of refetchTimersRef.current) {
        clearTimeout(timer);
      }
      refetchTimersRef.current = [];
    };
  }, []);

  const handleComposerDispatched = (
    response: ApiIngestResponse,
    meta: { sourceSystem: string; eventType: string }
  ) => {
    setActiveUpload({
      eventId: response.event_id,
      filename: `${meta.sourceSystem} · ${meta.eventType}`,
      format: 'json',
      dedupReplayConfirmed: response.idempotent_replay,
      isJsonEvent: true,
      updatedAt: Date.now(),
    });
    const refreshNow = () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.eventDetail(response.event_id) });
      void metricsQuery.refetch();
      void eventsQuery.refetch();
    };
    refreshNow();

    for (const delayMs of [650, 1600]) {
      const timer = setTimeout(() => {
        refetchTimersRef.current = refetchTimersRef.current.filter((t) => t !== timer);
        refreshNow();
      }, delayMs);
      refetchTimersRef.current.push(timer);
    }
  };

  const metrics = metricsQuery.data;
  const totalEvents = metrics?.total_events ?? 0;

  const gridStroke = theme === 'dark' ? '#1E293B' : '#E2E8F0';
  const axisTick = theme === 'dark' ? '#94A3B8' : '#64748B';
  const tooltipStyle = {
    backgroundColor: theme === 'dark' ? '#0D1322' : '#FFFFFF',
    borderColor: theme === 'dark' ? '#1E293B' : '#E2E8F0',
    color: theme === 'dark' ? '#F1F5F9' : '#0F172A',
    borderRadius: '6px',
    fontSize: '12px',
    fontFamily: 'JetBrains Mono, monospace',
  };

  const latestEvent = eventsQuery.data?.items[0] ?? null;

  return (
    <div className="space-y-6">
      {/* Plain-English "What Is Happening Right Now?" Live Story Banner */}
      <LiveStoryBanner
        latestEvent={latestEvent}
        activeUpload={activeUpload}
        onInspectEvent={onSelectEvent}
        onOpenDlq={onOpenDlq ?? (() => {})}
      />

      {/* Front-and-Center Universal Multi-Format Upload Zone & Sample Library */}
      <MultiFormatUploadZone
        onInspectEvent={onSelectEvent}
        onOpenDlq={onOpenDlq ?? (() => {})}
        onActivityUpdate={setActiveUpload}
      />

      {/* Custom Event Payload Composer directly beneath Universal File & Transaction Intake */}
      <CustomEventPayloadComposer
        idPrefix="cc"
        compact
        onDispatched={handleComposerDispatched}
      />

      {/* KPI Telemetry Strip (Strictly Derived from PostgreSQL) */}
      <section aria-label="Pipeline telemetry metrics">
        {metricsQuery.isError ? (
          <Card className="border-rose-500/40 bg-rose-500/5 p-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3 text-xs text-rose-600 dark:text-rose-300">
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  Unable to load PostgreSQL metrics:{' '}
                  {metricsQuery.error instanceof Error
                    ? metricsQuery.error.message
                    : 'Request failed'}
                </span>
              </div>
              <Button variant="outline" size="sm" onClick={() => void metricsQuery.refetch()}>
                Retry Metrics
              </Button>
            </div>
          </Card>
        ) : (
          <Card className="grid grid-cols-1 divide-y divide-slate-200 dark:divide-[#1E293B] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-5 lg:divide-x">
            <div className="p-5">
              <div className="flex items-center text-xs font-medium text-slate-500 dark:text-slate-400">
                <span>Total Events Ingested</span>
                <MetricHelpTooltip
                  label="Total Events Ingested"
                  description="Unique files and JSON webhooks persisted in PostgreSQL. Identical SHA-256 duplicates are deduplicated and never inflate this count."
                />
              </div>
              {metricsQuery.isLoading ? (
                <Skeleton className="mt-2 h-8 w-20" />
              ) : (
                <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                  {totalEvents}
                </div>
              )}
              <div className="mt-1 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                {metrics ? `${metrics.throughput_last_1h} in last 1h` : 'Live SQL count'}
              </div>
            </div>

            <div className="p-5">
              <div className="flex items-center text-xs font-medium text-slate-500 dark:text-slate-400">
                <span>First-Pass Success Rate</span>
                <MetricHelpTooltip
                  label="First-Pass Success Rate"
                  description="Percentage of incoming documents that passed every schema, math, and security invariant on Attempt 1 without needing self-healing or retries."
                />
              </div>
              {metricsQuery.isLoading ? (
                <Skeleton className="mt-2 h-8 w-24" />
              ) : (
                <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                  {totalEvents > 0 ? `${metrics!.first_pass_success_rate_pct.toFixed(1)}%` : 'N/A'}
                </div>
              )}
              <div className="mt-1 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                Zero-retry fast path
              </div>
            </div>

            <div className="p-5">
              <div className="flex items-center text-xs font-medium text-slate-500 dark:text-slate-400">
                <span>Self-Healed Recovery Rate</span>
                <MetricHelpTooltip
                  label="Self-Healed Recovery Rate"
                  description="Share of messy or drifted payloads (e.g. ₹ currency symbols, DD/MM/YYYY dates, math skew) automatically repaired into verified records without human intervention."
                />
              </div>
              {metricsQuery.isLoading ? (
                <Skeleton className="mt-2 h-8 w-24" />
              ) : (
                <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                  {(metrics?.healing_attempted_count ?? 0) > 0
                    ? `${metrics!.healing_recovery_rate_pct.toFixed(1)}%`
                    : 'N/A'}
                </div>
              )}
              <div className="mt-1 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                {metrics
                  ? `${metrics.healed_succeeded_count}/${metrics.healing_attempted_count} recovered`
                  : 'Deterministic repair'}
              </div>
            </div>

            <div className="p-5">
              <div className="flex items-center text-xs font-medium text-slate-500 dark:text-slate-400">
                <span>Active DLQ Depth</span>
                <MetricHelpTooltip
                  label="Active DLQ Depth"
                  description="Unresolved events isolated for manual triage (security quarantines or retry exhaustion). Open DLQ Workbench to fix fields visually and replay."
                />
              </div>
              {metricsQuery.isLoading ? (
                <Skeleton className="mt-2 h-8 w-16" />
              ) : (
                <div
                  className={`mt-2 font-mono text-2xl font-semibold tabular-nums ${
                    (metrics?.dlq_depth ?? 0) > 0
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-slate-900 dark:text-slate-100'
                  }`}
                >
                  {metrics?.dlq_depth ?? 0}
                </div>
              )}
              <div className="mt-1 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                {metrics ? `${metrics.quarantined_count} quarantined` : 'Unresolved records'}
              </div>
            </div>

            <div className="p-5">
              <div className="flex items-center text-xs font-medium text-slate-500 dark:text-slate-400">
                <span>p95 Processing Latency</span>
                <MetricHelpTooltip
                  label="p95 Processing Latency"
                  description="95th percentile end-to-end worker transition time computed directly by PostgreSQL percentile_cont over real audit log durations."
                />
              </div>
              {metricsQuery.isLoading ? (
                <Skeleton className="mt-2 h-8 w-24" />
              ) : (
                <div className="mt-2 font-mono text-2xl font-semibold tabular-nums text-blue-600 dark:text-[#3B82F6]">
                  {totalEvents > 0 ? `${metrics!.p95_processing_latency_ms} ms` : 'N/A'}
                </div>
              )}
              <div className="mt-1 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                {totalEvents > 0
                  ? `avg ${metrics!.avg_processing_latency_ms} ms`
                  : 'PostgreSQL percentile_cont'}
              </div>
            </div>
          </Card>
        )}
      </section>

      {/* Animated SVG Pipeline Topology Visualizer */}
      <PipelineTopology metrics={metrics} isLoading={metricsQuery.isLoading} />

      {/* Recharts Analytics Row */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <Card className="lg:col-span-7">
          <CardHeader>
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Event Outcomes Over Time
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                PostgreSQL minute-bucketed outcomes across terminal and active states
              </p>
            </div>
          </CardHeader>
          <CardContent className="h-[260px] min-w-0">
            {metricsQuery.isLoading ? (
              <Skeleton className="h-full w-full" />
            ) : !metrics || metrics.time_series.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center text-center">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  No time-series buckets recorded yet. Dispatch events via the simulator to populate live charts.
                </p>
                <Button variant="outline" size="sm" onClick={onOpenSimulator} className="mt-3">
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Open Event Simulator</span>
                </Button>
              </div>
            ) : (
              <ResponsiveContainer
                width="100%"
                height={220}
                minWidth={0}
                initialDimension={{ width: 520, height: 220 }}
              >
                <AreaChart data={metrics.time_series} margin={{ top: 8, right: 12, left: -18, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} />
                  <XAxis dataKey="bucket" stroke={axisTick} fontSize={11} fontFamily="JetBrains Mono, monospace" />
                  <YAxis allowDecimals={false} stroke={axisTick} fontSize={11} fontFamily="JetBrains Mono, monospace" />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Area type="monotone" dataKey="SUCCEEDED" stackId="1" stroke="#10B981" fill="#10B981" fillOpacity={0.28} />
                  <Area type="monotone" dataKey="HEALING" stackId="1" stroke="#F59E0B" fill="#F59E0B" fillOpacity={0.35} />
                  <Area type="monotone" dataKey="DLQ_EXHAUSTED" stackId="1" stroke="#F43F5E" fill="#F43F5E" fillOpacity={0.35} />
                  <Area type="monotone" dataKey="QUARANTINED" stackId="1" stroke="#8B5CF6" fill="#8B5CF6" fillOpacity={0.35} />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-5">
          <CardHeader>
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Retry Attempt &amp; Latency Distribution
              </h2>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Event volume and mean transition latency grouped by attempt count
              </p>
            </div>
          </CardHeader>
          <CardContent className="h-[260px] min-w-0">
            {metricsQuery.isLoading ? (
              <Skeleton className="h-full w-full" />
            ) : !metrics || metrics.retry_distribution.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-slate-500 dark:text-slate-400">
                No retry telemetry recorded yet.
              </div>
            ) : (
              <ResponsiveContainer
                width="100%"
                height={220}
                minWidth={0}
                initialDimension={{ width: 420, height: 220 }}
              >
                <BarChart data={metrics.retry_distribution} margin={{ top: 8, right: 12, left: -18, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke={gridStroke} />
                  <XAxis dataKey="attempts" stroke={axisTick} fontSize={10} fontFamily="JetBrains Mono, monospace" />
                  <YAxis allowDecimals={false} stroke={axisTick} fontSize={11} fontFamily="JetBrains Mono, monospace" />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Bar dataKey="count" name="Events" fill="#3B82F6" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="avg_latency_ms" name="Avg Latency (ms)" fill="#8B5CF6" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Live Event Stream Table */}
      <Card>
        <CardHeader>
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Live Event Stream
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Click any row to inspect its vertical audit timeline and self-healed payload diff
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <Input
                value={searchKey}
                onChange={(e) => setSearchKey(e.target.value)}
                placeholder="Search Idempotency-Key..."
                aria-label="Search by Idempotency-Key"
                className="w-52 pl-8 font-mono"
              />
            </div>

            <Input
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              placeholder="Filter source_system..."
              aria-label="Filter by source system"
              className="w-40 font-mono"
            />

            <div className="flex items-center gap-1 rounded-md border border-slate-200 dark:border-[#1E293B] bg-slate-100 dark:bg-[#060913] p-0.5">
              {STATUS_FILTERS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setStatusFilter(opt.value)}
                  className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                    statusFilter === opt.value
                      ? 'bg-white dark:bg-[#1E293B] text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <Button
              variant="outline"
              size="icon"
              onClick={() => {
                void eventsQuery.refetch();
                void metricsQuery.refetch();
              }}
              aria-label="Refresh event stream"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${eventsQuery.isFetching ? 'animate-spin' : ''}`}
              />
            </Button>
          </div>
        </CardHeader>

        {eventsQuery.isLoading ? (
          <div className="space-y-2 p-5">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-11 w-full" />
            ))}
          </div>
        ) : eventsQuery.isError ? (
          <div className="p-8 text-center">
            <AlertTriangle className="mx-auto mb-2 h-6 w-6 text-rose-500" aria-hidden="true" />
            <p className="text-sm font-medium text-rose-600 dark:text-rose-400">
              Failed to load event stream
            </p>
            <p className="mt-1 font-mono text-xs text-slate-500 dark:text-slate-400">
              {eventsQuery.error instanceof Error ? eventsQuery.error.message : 'API error'}
            </p>
            <Button variant="outline" size="sm" onClick={() => void eventsQuery.refetch()} className="mt-3">
              Retry
            </Button>
          </div>
        ) : !eventsQuery.data || eventsQuery.data.items.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
            <Database className="mb-3 h-8 w-8 text-slate-400 dark:text-slate-500" aria-hidden="true" />
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              No Ingestion Events Found
            </h3>
            <p className="mt-1 max-w-md text-xs text-slate-500 dark:text-slate-400">
              The PostgreSQL ledger has no matching events yet. Launch the Event Simulator to inject valid, duplicate, self-healing, or quarantined events in real time.
            </p>
            <Button onClick={onOpenSimulator} className="mt-4">
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Dispatch First Event</span>
            </Button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-[#1E293B] bg-slate-50/70 dark:bg-[#060913]/60 text-slate-500 dark:text-slate-400">
                  <th className="px-5 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium">Source / Event Type</th>
                  <th className="px-4 py-3 font-medium">Idempotency Key</th>
                  <th className="px-4 py-3 font-medium">Payload Hash</th>
                  <th className="px-4 py-3 text-right font-medium">Attempts</th>
                  <th className="px-5 py-3 text-right font-medium">Timestamp</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-[#1E293B] font-mono tabular-nums">
                {eventsQuery.data.items.map((ev) => {
                  const rawMeta = ev.sanitizedPayload?.['_file_meta'];
                  const fileMeta =
                    rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
                      ? (rawMeta as Record<string, unknown>)
                      : null;
                  const formatTag =
                    fileMeta && typeof fileMeta['format'] === 'string'
                      ? fileMeta['format'].toUpperCase()
                      : null;
                  const fileName =
                    fileMeta && typeof fileMeta['filename'] === 'string'
                      ? fileMeta['filename']
                      : null;

                  return (
                    <motion.tr
                      key={ev.id}
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.16 }}
                      onClick={() => onSelectEvent(ev.id)}
                      className="cursor-pointer transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/40"
                    >
                      <td className="px-5 py-3">
                        <StatusIndicator status={ev.status} />
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-sans font-medium text-slate-900 dark:text-slate-100">
                          {ev.sourceSystem}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          {formatTag && fileName ? (
                            <span>
                              <span className="font-semibold text-blue-600 dark:text-[#60A5FA]">
                                {formatTag}
                              </span>{' '}
                              · {fileName}
                            </span>
                          ) : (
                            ev.eventType
                          )}
                        </div>
                      </td>
                      <td className="max-w-[220px] truncate px-4 py-3 text-slate-700 dark:text-slate-300" title={ev.idempotencyKey}>
                        {ev.idempotencyKey}
                      </td>
                      <td className="px-4 py-3 text-slate-500 dark:text-slate-400" title={ev.payloadHash}>
                        {ev.payloadHash.slice(0, 10)}…{ev.payloadHash.slice(-6)}
                      </td>
                      <td className="px-4 py-3 text-right text-slate-700 dark:text-slate-200">
                        {ev.attemptCount}/{ev.maxAttempts}
                      </td>
                      <td className="px-5 py-3 text-right text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {new Date(ev.createdAt).toLocaleTimeString()}
                      </td>
                    </motion.tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
