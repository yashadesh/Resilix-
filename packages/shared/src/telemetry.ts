import {
  context,
  propagation,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
  type TextMapGetter,
  type TextMapSetter,
  type Tracer,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { NodeSDK } from '@opentelemetry/sdk-node';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';

export interface SerializedTraceSpan {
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

const MAX_RETAINED_SPANS = 4000;

let sdkInstance: NodeSDK | null = null;
let memoryExporter: InMemorySpanExporter | null = null;
let propagatorInitialized = false;
const capturedSpans: SerializedTraceSpan[] = [];

const recordGetter: TextMapGetter<Record<string, unknown>> = {
  keys(carrier) {
    return Object.keys(carrier);
  },
  get(carrier, key) {
    const raw = carrier[key] ?? carrier[key.toLowerCase()];
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
    return undefined;
  },
};

const recordSetter: TextMapSetter<Record<string, string>> = {
  set(carrier, key, value) {
    carrier[key] = value;
  },
};

function ensurePropagator(): void {
  if (!propagatorInitialized) {
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    propagatorInitialized = true;
  }
}

function hrTimeToMs(hr: [number, number]): number {
  return hr[0] * 1000 + hr[1] / 1_000_000;
}

function serializeSpan(span: ReadableSpan): SerializedTraceSpan {
  const startTimeMs = hrTimeToMs(span.startTime);
  const endTimeMs = hrTimeToMs(span.endTime);
  const durationMs = Math.max(0.01, Number((endTimeMs - startTimeMs).toFixed(2)));
  const parentSpanContext = span.parentSpanContext;

  const cleanAttrs: Record<string, string | number | boolean> = {};
  for (const [key, val] of Object.entries(span.attributes)) {
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      cleanAttrs[key] = val;
    }
  }

  const serviceAttr =
    typeof cleanAttrs['resilix.service'] === 'string'
      ? cleanAttrs['resilix.service']
      : span.instrumentationScope.name || 'resilix';

  const status: 'OK' | 'ERROR' | 'UNSET' =
    span.status.code === SpanStatusCode.OK
      ? 'OK'
      : span.status.code === SpanStatusCode.ERROR
        ? 'ERROR'
        : 'UNSET';

  return {
    traceId: span.spanContext().traceId,
    spanId: span.spanContext().spanId,
    parentSpanId: parentSpanContext?.spanId ?? null,
    name: span.name,
    service: serviceAttr,
    startTimeMs: Number(startTimeMs.toFixed(2)),
    endTimeMs: Number(endTimeMs.toFixed(2)),
    durationMs,
    status,
    attributes: cleanAttrs,
  };
}

/**
 * Synchronous bounded ring-buffer SpanProcessor so finished OpenTelemetry spans
 * are immediately queryable via GET /api/v1/events/:id without waiting on async
 * resource attribute promises.
 */
class RingBufferSpanProcessor implements SpanProcessor {
  onStart(): void {}

  onEnd(span: ReadableSpan): void {
    capturedSpans.push(serializeSpan(span));
    if (capturedSpans.length > MAX_RETAINED_SPANS) {
      capturedSpans.splice(0, capturedSpans.length - MAX_RETAINED_SPANS);
    }
  }

  async forceFlush(): Promise<void> {}
  async shutdown(): Promise<void> {}
}

/**
 * Initializes OpenTelemetry tracing for RESILIX services (API & Worker) with
 * W3C Trace Context (`traceparent` / `tracestate`) propagation enabled globally.
 */
export function initTelemetry(serviceName: string): {
  tracer: Tracer;
  exporter: InMemorySpanExporter;
} {
  ensurePropagator();

  if (!sdkInstance) {
    memoryExporter = new InMemorySpanExporter();
    sdkInstance = new NodeSDK({
      serviceName: process.env['OTEL_SERVICE_NAME'] ?? serviceName,
      spanProcessors: [
        new RingBufferSpanProcessor(),
        new SimpleSpanProcessor(memoryExporter),
      ],
    });
    sdkInstance.start();
  }

  return {
    tracer: trace.getTracer(serviceName, '1.0.0'),
    exporter: memoryExporter!,
  };
}

export async function shutdownTelemetry(): Promise<void> {
  if (sdkInstance) {
    await sdkInstance.shutdown();
    sdkInstance = null;
  }
}

/**
 * Extracts W3C traceparent/tracestate context from an incoming HTTP headers
 * object or BullMQ job carrier so child spans join the exact upstream trace.
 */
export function extractTraceContext(
  carrier?: Record<string, unknown> | null
): Context {
  ensurePropagator();
  if (!carrier) {
    return context.active();
  }
  return propagation.extract(context.active(), carrier, recordGetter);
}

/**
 * Injects the active OpenTelemetry span context into a plain key-value carrier
 * (`{ traceparent, tracestate }`) for cross-process BullMQ or HTTP propagation.
 */
export function injectTraceContext(
  target: Record<string, string> = {},
  ctx: Context = context.active()
): Record<string, string> {
  ensurePropagator();
  propagation.inject(ctx, target, recordSetter);
  return target;
}

export async function withSpan<T>(
  tracer: Tracer,
  spanName: string,
  attributes: Record<string, string | number | boolean>,
  fn: (span: Span) => Promise<T>,
  parentContext?: Context
): Promise<T> {
  const run = async (span: Span): Promise<T> => {
    try {
      const result = await fn(span);
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : 'Unknown error',
      });
      if (error instanceof Error) {
        span.recordException(error);
      }
      throw error;
    } finally {
      span.end();
    }
  };

  if (parentContext) {
    return tracer.startActiveSpan(spanName, { attributes }, parentContext, run);
  }
  return tracer.startActiveSpan(spanName, { attributes }, run);
}

/**
 * Returns real finished OpenTelemetry spans matching a given W3C traceId,
 * sorted chronologically by start timestamp. Zero synthetic/fabricated spans.
 */
export function getRecordedTraceSpans(traceId: string | null | undefined): SerializedTraceSpan[] {
  if (!traceId) return [];
  return capturedSpans
    .filter((s) => s.traceId === traceId)
    .sort((a, b) => a.startTimeMs - b.startTimeMs);
}

export function resetRecordedTraceSpans(): void {
  capturedSpans.length = 0;
  memoryExporter?.reset();
}
