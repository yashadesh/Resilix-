import { useSyncExternalStore } from 'react';
import {
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { EventStatus } from '../../../../packages/shared/src/schemas.ts';
import { handleStaticApiRequest } from './staticEngine.ts';

export interface ApiIngestionEvent {
  id: string;
  idempotencyKey: string;
  sourceSystem: string;
  eventType: string;
  payloadHash: string;
  sanitizedPayload: Record<string, unknown>;
  rawPayloadEncrypted: string;
  status: EventStatus;
  attemptCount: number;
  maxAttempts: number;
  traceId: string | null;
  lastErrorCode: string | null;
  lastErrorReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ApiAuditLog {
  id: string;
  eventId: string;
  fromState: string | null;
  toState: string;
  workerId: string;
  latencyMs: number;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ApiDeadLetterRecord {
  id: string;
  eventId: string;
  failureCategory: string;
  diagnosticReport: Record<string, unknown>;
  replayedAt: string | null;
  resolvedBy: string | null;
  createdAt: string;
}

export interface ApiDeadLetterItem {
  dlq: ApiDeadLetterRecord;
  event: ApiIngestionEvent;
}

export interface ApiTraceSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  service: string;
  startTimeMs: number;
  endTimeMs: number;
  durationMs: number;
  status: 'OK' | 'ERROR' | 'UNSET';
  attributes: Record<string, string | number | boolean>;
}

export interface ApiTimeSeriesBucket {
  bucket: string;
  SUCCEEDED: number;
  HEALING: number;
  DLQ_EXHAUSTED: number;
  QUARANTINED: number;
  QUEUED: number;
}

export interface ApiRetryBucket {
  attempts: string;
  count: number;
  avg_latency_ms: number;
}

export interface ApiMetricsSummary {
  total_events: number;
  throughput_last_1h: number;
  throughput_last_24h: number;
  status_counts: Record<EventStatus, number>;
  first_pass_success_rate_pct: number;
  avg_processing_latency_ms: number;
  p95_processing_latency_ms: number;
  healing_recovery_rate_pct: number;
  healed_succeeded_count: number;
  healing_attempted_count: number;
  dlq_depth: number;
  quarantined_count: number;
  time_series: ApiTimeSeriesBucket[];
  retry_distribution: ApiRetryBucket[];
  generated_at: string;
}

export interface ApiHealthResponse {
  status: 'ok' | 'degraded';
  timestamp: string;
  security?: {
    api_key_enforced: boolean;
    rate_limit_max: number;
    rate_limit_window_ms: number;
  };
  dependencies: {
    postgres: { ok: boolean; latencyMs: number; error?: string };
    redis: { ok: boolean; latencyMs: number; error?: string; mode?: string };
  };
}

export interface ApiFileMetadata {
  format: 'pdf' | 'csv' | 'json' | 'image';
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256_bytes: string;
  adapter_name: string;
  page_count?: number;
  row_count?: number;
  valid_row_count?: number;
  isolated_rows?: Array<{
    row_number: number;
    raw_values: Record<string, unknown>;
    reason: string;
  }>;
  sanitized_zero_width_count?: number;
  hidden_text_detected?: boolean;
  security_flags?: string[];
  ocr_engine?: string;
  statement_detected?: boolean;
  synthesized_fields?: string[];
}

export interface ApiIngestResponse {
  event_id: string;
  idempotency_key: string;
  payload_hash: string;
  trace_id?: string | null;
  status: EventStatus;
  idempotent_replay: boolean;
  delivery_guarantee: string;
  received_at: string;
}

export interface ApiFileIngestResponse extends ApiIngestResponse {
  file_meta: ApiFileMetadata;
}

export interface ApiResetWorkspaceResponse {
  cleared: true;
  deleted: {
    events: number;
    audit_logs: number;
    dlq_records: number;
  };
  cleared_at: string;
}

export interface EventsListFilters {
  status?: EventStatus | 'ALL';
  source_system?: string;
  idempotency_key?: string;
  limit?: number;
  offset?: number;
}

export interface LiveRateLimitStatus {
  limit: number;
  remaining: number;
  resetAtEpochSec: number;
  retryAfterSeconds: number | null;
  throttled: boolean;
  updatedAt: number;
}

const API_BASE =
  (import.meta as unknown as { env?: Record<string, string> }).env?.['VITE_API_BASE_URL'] ?? '';

// Live sliding-window rate limit telemetry captured strictly from real HTTP response headers
let currentRateLimit: LiveRateLimitStatus | null = null;
const rateLimitListeners = new Set<() => void>();

function updateRateLimitFromHeaders(headers: Headers, status: number): void {
  const limitRaw = headers.get('X-RateLimit-Limit');
  const remainingRaw = headers.get('X-RateLimit-Remaining');
  if (!limitRaw || !remainingRaw) return;

  const limit = Number(limitRaw);
  const remaining = Number(remainingRaw);
  const resetRaw = Number(headers.get('X-RateLimit-Reset') ?? 0);
  const retryAfterRaw = headers.get('Retry-After');
  const retryAfter = retryAfterRaw ? Number(retryAfterRaw) : null;

  if (!Number.isFinite(limit) || !Number.isFinite(remaining)) return;

  currentRateLimit = {
    limit,
    remaining,
    resetAtEpochSec: Number.isFinite(resetRaw) ? resetRaw : 0,
    retryAfterSeconds: retryAfter !== null && Number.isFinite(retryAfter) ? retryAfter : null,
    throttled: status === 429 || remaining === 0,
    updatedAt: Date.now(),
  };

  for (const listener of rateLimitListeners) {
    listener();
  }
}

export function useRateLimitStatus(): LiveRateLimitStatus | null {
  return useSyncExternalStore(
    (listener) => {
      rateLimitListeners.add(listener);
      return () => {
        rateLimitListeners.delete(listener);
      };
    },
    () => currentRateLimit,
    () => null
  );
}

// In-memory-only operator API key (never written to localStorage or sessionStorage)
let sessionApiKey = '';
const apiKeyListeners = new Set<() => void>();

export function setSessionApiKey(value: string): void {
  sessionApiKey = value.trim();
  for (const listener of apiKeyListeners) {
    listener();
  }
}

export function useSessionApiKey(): string {
  return useSyncExternalStore(
    (listener) => {
      apiKeyListeners.add(listener);
      return () => {
        apiKeyListeners.delete(listener);
      };
    },
    () => sessionApiKey,
    () => ''
  );
}

// Latched automatically ONLY when a same-origin /api or /health request returns
// an HTML SPA fallback (e.g. Vercel static SPA rewrite -> /index.html).
let staticSpaMode = false;

export function isStaticSpaMode(): boolean {
  return staticSpaMode;
}

export function resetStaticSpaModeForTests(): void {
  staticSpaMode = false;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  if (staticSpaMode && !API_BASE) {
    return handleStaticApiRequest<T>(url, init);
  }

  const headers = new Headers(init?.headers ?? undefined);
  if (sessionApiKey && !headers.has('X-API-Key')) {
    headers.set('X-API-Key', sessionApiKey);
  }

  const response = await fetch(`${API_BASE}${url}`, {
    ...init,
    headers,
  });

  if (response.headers) {
    updateRateLimitFromHeaders(response.headers, response.status);
  }

  const text = await response.text();
  const contentType = response.headers?.get('content-type')?.toLowerCase() ?? '';
  const trimmedStart = text.trimStart().toLowerCase();
  const isStaticHtmlRewrite =
    !API_BASE &&
    (contentType.includes('text/html') ||
      trimmedStart.startsWith('<!doctype html') ||
      trimmedStart.startsWith('<html') ||
      (response.status === 405 && !contentType.includes('application/json')));

  if (isStaticHtmlRewrite) {
    staticSpaMode = true;
    return handleStaticApiRequest<T>(url, init);
  }

  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!response.ok) {
    const errMsg =
      (parsed &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof (parsed as { error: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : null) ?? `HTTP ${response.status}: Request failed`;
    throw new Error(errMsg);
  }

  return parsed as T;
}

export const resilixApi = {
  getMetricsSummary: () => fetchJson<ApiMetricsSummary>('/api/v1/metrics/summary'),

  getHealth: () => fetchJson<ApiHealthResponse>('/health'),

  listEvents: (filters: EventsListFilters) => {
    const params = new URLSearchParams();
    if (filters.status && filters.status !== 'ALL') params.set('status', filters.status);
    if (filters.source_system?.trim()) params.set('source_system', filters.source_system.trim());
    if (filters.idempotency_key?.trim()) params.set('idempotency_key', filters.idempotency_key.trim());
    params.set('limit', String(filters.limit ?? 25));
    params.set('offset', String(filters.offset ?? 0));
    return fetchJson<{
      items: ApiIngestionEvent[];
      pagination: { total: number; limit: number; offset: number; has_more: boolean };
    }>(`/api/v1/events?${params.toString()}`);
  },

  getEventDetail: (eventId: string) =>
    fetchJson<{
      event: ApiIngestionEvent;
      audit_logs: ApiAuditLog[];
      dead_letter_records: ApiDeadLetterRecord[];
      trace_spans?: ApiTraceSpan[];
    }>(`/api/v1/events/${eventId}`),

  ingestEvent: (params: {
    source_system: string;
    event_type: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
    max_attempts?: number;
  }) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (params.idempotencyKey?.trim()) {
      headers['Idempotency-Key'] = params.idempotencyKey.trim();
    }
    return fetchJson<ApiIngestResponse>('/api/v1/events/ingest', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        source_system: params.source_system,
        event_type: params.event_type,
        payload: params.payload,
        max_attempts: params.max_attempts ?? 3,
      }),
    });
  },

  ingestFile: (params: {
    file: File;
    sourceSystem?: string;
    idempotencyKey?: string;
    maxAttempts?: number;
  }) => {
    const formData = new FormData();
    formData.append('file', params.file, params.file.name);
    if (params.sourceSystem?.trim()) {
      formData.append('source_system', params.sourceSystem.trim());
    }
    if (params.idempotencyKey?.trim()) {
      formData.append('idempotency_key', params.idempotencyKey.trim());
    }
    if (params.maxAttempts) {
      formData.append('max_attempts', String(params.maxAttempts));
    }

    const headers: Record<string, string> = {};
    if (params.idempotencyKey?.trim()) {
      headers['Idempotency-Key'] = params.idempotencyKey.trim();
    }

    return fetchJson<ApiFileIngestResponse>('/api/v1/files/ingest', {
      method: 'POST',
      headers,
      body: formData,
    });
  },

  listDlq: (includeReplayed = false) =>
    fetchJson<{
      items: ApiDeadLetterItem[];
      pagination: { total: number; limit: number; offset: number; has_more: boolean };
    }>(`/api/v1/dlq?include_replayed=${includeReplayed ? 'true' : 'false'}&limit=50`),

  patchDlqPayload: (params: {
    dlqId: string;
    payload: Record<string, unknown>;
    resolvedBy?: string;
  }) =>
    fetchJson<ApiDeadLetterItem>(`/api/v1/dlq/${params.dlqId}/payload`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        payload: params.payload,
        resolved_by: params.resolvedBy ?? 'operator-console',
      }),
    }),

  replayDlq: (params: { dlqId: string; resolvedBy?: string; maxAttempts?: number }) =>
    fetchJson<{
      replayed: boolean;
      dlq_id: string;
      event_id: string;
      status: EventStatus;
    }>(`/api/v1/dlq/${params.dlqId}/replay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolved_by: params.resolvedBy ?? 'operator-console',
        max_attempts: params.maxAttempts ?? 3,
      }),
    }),

  bulkReplayDlq: (params: { dlqIds: string[]; resolvedBy?: string; maxAttempts?: number }) =>
    fetchJson<{
      replayed_count: number;
      results: Array<{ dlq_id: string; event_id?: string; status: string }>;
    }>('/api/v1/dlq/bulk-replay', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dlq_ids: params.dlqIds,
        resolved_by: params.resolvedBy ?? 'operator-console',
        max_attempts: params.maxAttempts ?? 3,
      }),
    }),

  resetWorkspace: () =>
    fetchJson<ApiResetWorkspaceResponse>('/api/v1/admin/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'CLEAR_ALL_DATA' }),
    }),
};

export const queryKeys = {
  metrics: ['resilix', 'metrics'] as const,
  health: ['resilix', 'health'] as const,
  events: (filters: EventsListFilters) => ['resilix', 'events', filters] as const,
  eventDetail: (eventId: string | null) => ['resilix', 'event-detail', eventId] as const,
  dlq: (includeReplayed: boolean) => ['resilix', 'dlq', includeReplayed] as const,
};

export function useMetricsSummary(pollMs = 4000) {
  return useQuery({
    queryKey: queryKeys.metrics,
    queryFn: resilixApi.getMetricsSummary,
    refetchInterval: pollMs,
    refetchIntervalInBackground: false,
  });
}

export function useSystemHealth(pollMs = 10_000) {
  return useQuery({
    queryKey: queryKeys.health,
    queryFn: resilixApi.getHealth,
    refetchInterval: pollMs,
    refetchIntervalInBackground: false,
    retry: 1,
  });
}

export function useEventsList(filters: EventsListFilters, pollMs = 4000) {
  return useQuery({
    queryKey: queryKeys.events(filters),
    queryFn: () => resilixApi.listEvents(filters),
    refetchInterval: pollMs,
    refetchIntervalInBackground: false,
  });
}

export function useEventDetail(eventId: string | null) {
  return useQuery({
    queryKey: queryKeys.eventDetail(eventId),
    queryFn: () => resilixApi.getEventDetail(eventId!),
    enabled: Boolean(eventId),
    retry: false,
    refetchInterval: (query) => {
      if (query.state.error) return false;
      const status = query.state.data?.event?.status;
      if (status === 'SUCCEEDED' || status === 'QUARANTINED' || status === 'DLQ_EXHAUSTED') {
        return false;
      }
      return 3000;
    },
    refetchIntervalInBackground: false,
  });
}

export function useDlqList(includeReplayed = false, pollMs = 4000) {
  return useQuery({
    queryKey: queryKeys.dlq(includeReplayed),
    queryFn: () => resilixApi.listDlq(includeReplayed),
    refetchInterval: pollMs,
    refetchIntervalInBackground: false,
  });
}

export function useIngestEvent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resilixApi.ingestEvent,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.metrics });
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
      setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
        void queryClient.invalidateQueries({ queryKey: queryKeys.metrics });
        void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
      }, 650);
    },
  });
}

export function useIngestFile() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resilixApi.ingestFile,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.metrics });
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
      setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
        void queryClient.invalidateQueries({ queryKey: queryKeys.metrics });
        void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
      }, 700);
    },
  });
}

export function usePatchDlqPayload() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resilixApi.patchDlqPayload,
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'event-detail'] });
      return variables;
    },
  });
}

export function useReplayDlq() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resilixApi.replayDlq,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.metrics });
      setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
        void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
        void queryClient.invalidateQueries({ queryKey: queryKeys.metrics });
      }, 750);
    },
  });
}

export function useBulkReplayDlq() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resilixApi.bulkReplayDlq,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.metrics });
      setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
        void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
        void queryClient.invalidateQueries({ queryKey: queryKeys.metrics });
      }, 800);
    },
  });
}

export function useResetWorkspace() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: resilixApi.resetWorkspace,
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: ['resilix', 'event-detail'] });
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'events'] });
      void queryClient.invalidateQueries({ queryKey: queryKeys.metrics });
      void queryClient.invalidateQueries({ queryKey: ['resilix', 'dlq'] });
    },
  });
}
