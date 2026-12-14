import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import Fastify from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { Logger } from 'pino';
import {
  checkDbHealth,
  postgresEventRepository,
  type EventRepository,
} from '../../../packages/db/src/index.ts';
import {
  BulkReplayDlqSchema,
  computeBufferSha256,
  computePayloadHash,
  createLogger,
  DEFAULT_FILE_UPLOAD_MAX_BYTES,
  deriveDeterministicIdempotencyKey,
  deriveFileIdempotencyKey,
  DlqIdParamsSchema,
  EventIdParamsSchema,
  extractTraceContext,
  FileValidationError,
  generateUuidV7,
  getRecordedTraceSpans,
  IngestEventRequestSchema,
  initTelemetry,
  injectTraceContext,
  ListDlqQuerySchema,
  ListEventsQuerySchema,
  parseUploadedFile,
  PatchDlqPayloadSchema,
  protectRawPayload,
  redactSensitiveFields,
  ReplayDlqBodySchema,
  resetRecordedTraceSpans,
  ResetWorkspaceRequestSchema,
  withSpan,
  type VisionOcrExtractor,
} from '../../../packages/shared/src/index.ts';
import type { IngestionQueueProducer } from './queue.ts';
import {
  InMemorySlidingWindowRateLimiter,
  type SlidingWindowRateLimiter,
} from './rateLimiter.ts';
import type { IdempotencyStore } from './redis.ts';
import {
  createApiKeyAuthenticator,
  parseAllowedCorsOrigins,
  type ApiKeyAuthenticator,
} from './security.ts';

export interface ApiServerDependencies {
  repository: EventRepository;
  idempotencyStore: IdempotencyStore;
  queueProducer: IngestionQueueProducer;
  checkPostgresHealth?: () => Promise<{ ok: boolean; latencyMs: number; error?: string }>;
  logger?: Logger;
  workerId?: string;
  apiKeyAuthenticator?: ApiKeyAuthenticator;
  rateLimiter?: SlidingWindowRateLimiter;
  allowedCorsOrigins?: string[];
  bodyLimitBytes?: number;
  fileUploadMaxBytes?: number;
  visionOcrExtractor?: VisionOcrExtractor;
}

const IDEMPOTENCY_LOCK_TTL_SECONDS = 30;
const IDEMPOTENCY_RECORD_TTL_SECONDS = 24 * 3600;
const DEFAULT_BODY_LIMIT_BYTES = 1_048_576; // 1 MiB

function isProtectedMutationRoute(method: string, url: string): boolean {
  const path = url.split('?')[0] ?? url;
  if (method === 'POST' && path === '/api/v1/events/ingest') return true;
  if (method === 'POST' && path === '/api/v1/files/ingest') return true;
  if (method === 'PATCH' && /^\/api\/v1\/dlq\/[^/]+\/payload$/.test(path)) return true;
  if (method === 'POST' && /^\/api\/v1\/dlq\/[^/]+\/replay$/.test(path)) return true;
  if (method === 'POST' && path === '/api/v1/dlq/bulk-replay') return true;
  if (method === 'POST' && path === '/api/v1/admin/reset') return true;
  return false;
}

/**
 * Builds the hardened RESILIX Fastify REST API server with:
 * - @fastify/helmet security headers, strict CORS allowlist, and payload size caps
 * - SHA-256 constant-time X-API-Key authentication on ingestion & DLQ mutations
 * - Redis-backed sliding-window rate limiter with standard X-RateLimit-* & Retry-After headers
 * - End-to-end W3C traceparent OpenTelemetry propagation across API -> BullMQ -> Worker
 * - Redis SET NX EX + PostgreSQL unique constraint idempotent ingestion
 */
export function buildApiServer(deps: ApiServerDependencies) {
  const logger = deps.logger ?? createLogger('resilix-api');
  const { tracer } = initTelemetry('resilix-api');
  const workerId = deps.workerId ?? 'api-gateway';
  const dbHealthFn = deps.checkPostgresHealth ?? checkDbHealth;
  const apiKeyAuth = deps.apiKeyAuthenticator ?? createApiKeyAuthenticator();
  const rateLimiter = deps.rateLimiter ?? new InMemorySlidingWindowRateLimiter();
  const bodyLimit =
    deps.bodyLimitBytes ??
    (Number(process.env['API_BODY_LIMIT_BYTES']) || DEFAULT_BODY_LIMIT_BYTES);
  const fileUploadMaxBytes =
    deps.fileUploadMaxBytes ??
    (Number(process.env['FILE_UPLOAD_MAX_BYTES']) || DEFAULT_FILE_UPLOAD_MAX_BYTES);

  const app = Fastify({
    loggerInstance: logger,
    bodyLimit,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
  });

  app.register(cors, {
    origin: parseAllowedCorsOrigins(deps.allowedCorsOrigins),
    methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Idempotency-Key', 'X-API-Key', 'traceparent', 'tracestate'],
    exposedHeaders: [
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
      'traceparent',
    ],
  });

  app.register(multipart, {
    limits: {
      fileSize: fileUploadMaxBytes,
      files: 1,
      fields: 10,
    },
  });

  // Global security & sliding-window rate-limiting hook (keeps /health public)
  app.addHook('onRequest', async (request, reply) => {
    const pathname = request.url.split('?')[0] ?? request.url;
    if (pathname === '/health' || request.method === 'OPTIONS') {
      return;
    }

    const authResult = apiKeyAuth.verify(request.headers['x-api-key']);
    if (isProtectedMutationRoute(request.method, request.url) && !authResult.authorized) {
      request.log.warn(
        { method: request.method, url: pathname, reason: authResult.reason },
        'Rejected unauthorized mutation request'
      );
      return reply.status(401).send({
        error: authResult.reason ?? 'Unauthorized: valid X-API-Key header required.',
      });
    }

    const clientBucketKey =
      authResult.keyFingerprint !== 'dev-unauthenticated' &&
      authResult.keyFingerprint !== 'missing' &&
      authResult.keyFingerprint !== 'invalid'
        ? authResult.keyFingerprint
        : request.ip || 'anonymous';

    const decision = await rateLimiter.consume(clientBucketKey);
    reply.header('X-RateLimit-Limit', String(decision.limit));
    reply.header('X-RateLimit-Remaining', String(decision.remaining));
    reply.header('X-RateLimit-Reset', String(decision.resetAtEpochSec));

    if (!decision.allowed) {
      reply.header('Retry-After', String(decision.retryAfterSeconds));
      request.log.warn(
        {
          client: clientBucketKey,
          limit: decision.limit,
          retry_after_seconds: decision.retryAfterSeconds,
        },
        'Sliding-window rate limit exceeded'
      );
      return reply.status(429).send({
        error: 'Too Many Requests: sliding-window rate limit exceeded.',
        limit: decision.limit,
        retry_after_seconds: decision.retryAfterSeconds,
      });
    }
  });

  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  /**
   * POST /api/v1/events/ingest
   * Propagates W3C traceparent from HTTP -> Redis -> PostgreSQL -> BullMQ -> Worker.
   */
  typedApp.post(
    '/api/v1/events/ingest',
    {
      schema: {
        body: IngestEventRequestSchema,
      },
    },
    async (request, reply) => {
      const parentContext = extractTraceContext(request.headers as Record<string, unknown>);

      return withSpan(
        tracer,
        'http.ingest',
        {
          'resilix.service': 'resilix-api',
          'http.method': 'POST',
          'http.route': '/api/v1/events/ingest',
          'resilix.source_system': request.body.source_system,
          'resilix.event_type': request.body.event_type,
        },
        async (rootSpan) => {
          const traceId = rootSpan.spanContext().traceId;
          const responseCarrier = injectTraceContext({});
          if (responseCarrier['traceparent']) {
            reply.header('traceparent', responseCarrier['traceparent']);
          }

          const { source_system, event_type, payload, max_attempts } = request.body;
          const payloadHash = computePayloadHash(payload);

          const rawHeaderKey = request.headers['idempotency-key'];
          const headerKey =
            typeof rawHeaderKey === 'string' && rawHeaderKey.trim().length > 0
              ? rawHeaderKey.trim()
              : null;

          const idempotencyKey =
            headerKey ?? deriveDeterministicIdempotencyKey(source_system, event_type, payloadHash);

          rootSpan.setAttribute('resilix.idempotency_key', idempotencyKey);

          // Step 1 & 2: Redis fast-path cache lookup & SET NX EX lock inside child span
          const redisCheck = await withSpan(
            tracer,
            'redis.idempotency_check',
            {
              'resilix.service': 'resilix-api',
              'resilix.idempotency_key': idempotencyKey,
            },
            async (redisSpan) => {
              const cached = await deps.idempotencyStore.getCachedRecord(idempotencyKey);
              if (cached) {
                redisSpan.setAttribute('resilix.cache_hit', true);
                return { cached, lockAcquired: false };
              }
              const lockAcquired = await deps.idempotencyStore.acquireLock(
                idempotencyKey,
                IDEMPOTENCY_LOCK_TTL_SECONDS
              );
              redisSpan.setAttribute('resilix.cache_hit', false);
              redisSpan.setAttribute('resilix.lock_acquired', lockAcquired);
              return { cached: null, lockAcquired };
            }
          );

          if (redisCheck.cached) {
            request.log.info(
              {
                event_id: redisCheck.cached.event_id,
                idempotency_key: idempotencyKey,
                trace_id: traceId,
                source: 'redis_cache',
              },
              'Idempotent replay served from Redis cache'
            );
            return reply.status(200).send({
              event_id: redisCheck.cached.event_id,
              idempotency_key: idempotencyKey,
              payload_hash: redisCheck.cached.payload_hash,
              trace_id: traceId,
              status: redisCheck.cached.status,
              idempotent_replay: true,
              delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
              received_at: redisCheck.cached.received_at,
            });
          }

          const { lockAcquired } = redisCheck;

          if (!lockAcquired) {
            const existing = await deps.repository.findByIdempotencyKey(idempotencyKey);
            if (existing) {
              return reply.status(200).send({
                event_id: existing.id,
                idempotency_key: existing.idempotencyKey,
                payload_hash: existing.payloadHash,
                trace_id: existing.traceId ?? traceId,
                status: existing.status,
                idempotent_replay: true,
                delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
                received_at: existing.createdAt.toISOString(),
              });
            }

            await new Promise((resolve) => setTimeout(resolve, 40));
            const retryLookup =
              (await deps.idempotencyStore.getCachedRecord(idempotencyKey)) ??
              (await deps.repository.findByIdempotencyKey(idempotencyKey));

            if (retryLookup) {
              const eventId = 'event_id' in retryLookup ? retryLookup.event_id : retryLookup.id;
              const status = retryLookup.status;
              const hash =
                'payload_hash' in retryLookup ? retryLookup.payload_hash : retryLookup.payloadHash;
              const receivedAt =
                'received_at' in retryLookup
                  ? retryLookup.received_at
                  : retryLookup.createdAt.toISOString();
              const resolvedTraceId =
                'traceId' in retryLookup ? retryLookup.traceId ?? traceId : traceId;

              return reply.status(200).send({
                event_id: eventId,
                idempotency_key: idempotencyKey,
                payload_hash: hash,
                trace_id: resolvedTraceId,
                status,
                idempotent_replay: true,
                delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
                received_at: receivedAt,
              });
            }
          }

          try {
            // Step 3: PostgreSQL authoritative transactional insert (ON CONFLICT DO NOTHING)
            const sanitizedPayload = redactSensitiveFields(payload);
            const rawPayloadEncrypted = protectRawPayload(payload);
            const eventId = generateUuidV7();

            const { event, created } = await withSpan(
              tracer,
              'postgres.insert_event',
              {
                'resilix.service': 'resilix-api',
                'resilix.event_id': eventId,
              },
              async (pgSpan) => {
                const res = await deps.repository.insertIdempotentEvent({
                  id: eventId,
                  idempotencyKey,
                  sourceSystem: source_system,
                  eventType: event_type,
                  payloadHash,
                  sanitizedPayload,
                  rawPayloadEncrypted,
                  maxAttempts: max_attempts ?? 3,
                  workerId,
                  traceId,
                });
                pgSpan.setAttribute('resilix.row_created', res.created);
                return res;
              }
            );

            await deps.idempotencyStore.setCachedRecord(
              idempotencyKey,
              {
                event_id: event.id,
                status: event.status,
                payload_hash: event.payloadHash,
                received_at: event.createdAt.toISOString(),
              },
              IDEMPOTENCY_RECORD_TTL_SECONDS
            );

            // Step 4: Enqueue BullMQ job carrying W3C traceparent/tracestate context
            if (created) {
              await withSpan(
                tracer,
                'bullmq.enqueue',
                {
                  'resilix.service': 'resilix-api',
                  'resilix.event_id': event.id,
                },
                async () => {
                  const traceContext = injectTraceContext({});
                  await deps.queueProducer.enqueue(
                    {
                      eventId: event.id,
                      idempotencyKey: event.idempotencyKey,
                      sourceSystem: event.sourceSystem,
                      eventType: event.eventType,
                      traceId,
                      traceContext,
                    },
                    { maxAttempts: event.maxAttempts }
                  );
                }
              );

              request.log.info(
                {
                  event_id: event.id,
                  idempotency_key: idempotencyKey,
                  status: event.status,
                  trace_id: traceId,
                },
                'Event persisted to PostgreSQL and enqueued to BullMQ'
              );

              return reply.status(202).send({
                event_id: event.id,
                idempotency_key: event.idempotencyKey,
                payload_hash: event.payloadHash,
                trace_id: event.traceId ?? traceId,
                status: event.status,
                idempotent_replay: false,
                delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
                received_at: event.createdAt.toISOString(),
              });
            }

            request.log.info(
              {
                event_id: event.id,
                idempotency_key: idempotencyKey,
                trace_id: event.traceId ?? traceId,
                source: 'postgres_unique',
              },
              'Idempotent replay resolved via PostgreSQL unique constraint'
            );

            return reply.status(200).send({
              event_id: event.id,
              idempotency_key: event.idempotencyKey,
              payload_hash: event.payloadHash,
              trace_id: event.traceId ?? traceId,
              status: event.status,
              idempotent_replay: true,
              delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
              received_at: event.createdAt.toISOString(),
            });
          } finally {
            if (lockAcquired) {
              await deps.idempotencyStore.releaseLock(idempotencyKey).catch(() => {});
            }
          }
        },
        parentContext
      );
    }
  );

  /**
   * POST /api/v1/files/ingest
   * Universal Multi-Format File Ingestion (.pdf, .csv, .json, .png, .jpg)
   * Enforces strict size limits, MIME & magic-byte validation, SHA-256 raw-byte
   * idempotency (Redis + PostgreSQL), W3C traceparent propagation, and BullMQ enqueue.
   */
  app.post('/api/v1/files/ingest', async (request, reply) => {
    const parentContext = extractTraceContext(request.headers as Record<string, unknown>);

    return withSpan(
      tracer,
      'http.ingest_file',
      {
        'resilix.service': 'resilix-api',
        'http.method': 'POST',
        'http.route': '/api/v1/files/ingest',
      },
      async (rootSpan) => {
        const traceId = rootSpan.spanContext().traceId;
        const responseCarrier = injectTraceContext({});
        if (responseCarrier['traceparent']) {
          reply.header('traceparent', responseCarrier['traceparent']);
        }

        let fileBuffer: Buffer | null = null;
        let filename = 'upload.bin';
        let mimeType = 'application/octet-stream';
        let sourceSystemField: string | undefined;
        let formIdempotencyKey: string | undefined;
        let maxAttempts = 3;

        try {
          const parts = request.parts();
          for await (const part of parts) {
            if (part.type === 'file') {
              filename = part.filename || 'upload.bin';
              mimeType = part.mimetype || 'application/octet-stream';
              fileBuffer = await part.toBuffer();
            } else if (part.type === 'field' && typeof part.value === 'string') {
              if (part.fieldname === 'source_system' && part.value.trim()) {
                sourceSystemField = part.value.trim();
              } else if (part.fieldname === 'idempotency_key' && part.value.trim()) {
                formIdempotencyKey = part.value.trim();
              } else if (part.fieldname === 'max_attempts') {
                const parsedMax = Number(part.value);
                if (Number.isInteger(parsedMax) && parsedMax >= 1 && parsedMax <= 3) {
                  maxAttempts = parsedMax;
                }
              }
            }
          }
        } catch (err: unknown) {
          const code = (err as { code?: string })?.code;
          if (code === 'FST_REQ_FILE_TOO_LARGE') {
            return reply.status(413).send({
              error: `Uploaded file exceeds maximum allowed size of ${Math.round(fileUploadMaxBytes / (1024 * 1024))} MiB.`,
              code: 'FILE_TOO_LARGE',
            });
          }
          request.log.warn({ err }, 'Malformed multipart file upload');
          return reply.status(400).send({
            error: 'Invalid multipart/form-data upload. Attach a file under the "file" field.',
          });
        }

        if (!fileBuffer || fileBuffer.length === 0) {
          return reply.status(400).send({
            error: 'No file attached. Send multipart/form-data with a non-empty "file" field.',
          });
        }

        let parsedDoc;
        try {
          parsedDoc = await withSpan(
            tracer,
            'adapter.parse_file',
            {
              'resilix.service': 'resilix-api',
              'resilix.filename': filename,
              'resilix.mime_type': mimeType,
              'resilix.size_bytes': fileBuffer.length,
            },
            async (parseSpan) => {
              const doc = await parseUploadedFile(
                {
                  filename,
                  mimeType,
                  bytes: fileBuffer!,
                  sourceSystem: sourceSystemField,
                },
                {
                  maxBytes: fileUploadMaxBytes,
                  visionOcrExtractor: deps.visionOcrExtractor,
                }
              );
              parseSpan.setAttribute('resilix.format', doc.format);
              parseSpan.setAttribute('resilix.adapter', doc.fileMeta.adapter_name);
              return doc;
            }
          );
        } catch (err) {
          if (err instanceof FileValidationError) {
            return reply.status(err.statusCode).send({
              error: err.message,
              code: err.code,
            });
          }
          request.log.error({ err, filename }, 'Adapter failed while parsing uploaded file');
          return reply.status(422).send({
            error: err instanceof Error ? err.message : 'Unable to parse uploaded file.',
          });
        }

        const rawFileSha256 = computeBufferSha256(fileBuffer);
        const rawHeaderKey = request.headers['idempotency-key'];
        const headerKey =
          typeof rawHeaderKey === 'string' && rawHeaderKey.trim().length > 0
            ? rawHeaderKey.trim()
            : null;
        const idempotencyKey =
          headerKey ??
          formIdempotencyKey ??
          deriveFileIdempotencyKey(rawFileSha256, parsedDoc.format);

        rootSpan.setAttribute('resilix.idempotency_key', idempotencyKey);
        rootSpan.setAttribute('resilix.file_format', parsedDoc.format);

        const redisCheck = await withSpan(
          tracer,
          'redis.idempotency_check',
          {
            'resilix.service': 'resilix-api',
            'resilix.idempotency_key': idempotencyKey,
          },
          async (redisSpan) => {
            const cached = await deps.idempotencyStore.getCachedRecord(idempotencyKey);
            if (cached) {
              redisSpan.setAttribute('resilix.cache_hit', true);
              return { cached, lockAcquired: false };
            }
            const lockAcquired = await deps.idempotencyStore.acquireLock(
              idempotencyKey,
              IDEMPOTENCY_LOCK_TTL_SECONDS
            );
            redisSpan.setAttribute('resilix.cache_hit', false);
            redisSpan.setAttribute('resilix.lock_acquired', lockAcquired);
            return { cached: null, lockAcquired };
          }
        );

        if (redisCheck.cached) {
          return reply.status(200).send({
            event_id: redisCheck.cached.event_id,
            idempotency_key: idempotencyKey,
            payload_hash: redisCheck.cached.payload_hash,
            trace_id: traceId,
            status: redisCheck.cached.status,
            idempotent_replay: true,
            delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
            received_at: redisCheck.cached.received_at,
            file_meta: parsedDoc.fileMeta,
          });
        }

        const { lockAcquired } = redisCheck;

        try {
          const sanitizedPayload = redactSensitiveFields(parsedDoc.payload);
          const rawPayloadEncrypted = protectRawPayload(parsedDoc.payload);
          const eventId = generateUuidV7();

          const { event, created } = await withSpan(
            tracer,
            'postgres.insert_event',
            {
              'resilix.service': 'resilix-api',
              'resilix.event_id': eventId,
              'resilix.file_format': parsedDoc.format,
            },
            async (pgSpan) => {
              const res = await deps.repository.insertIdempotentEvent({
                id: eventId,
                idempotencyKey,
                sourceSystem: parsedDoc.sourceSystem,
                eventType: parsedDoc.eventType,
                payloadHash: rawFileSha256,
                sanitizedPayload,
                rawPayloadEncrypted,
                maxAttempts,
                workerId,
                traceId,
              });
              pgSpan.setAttribute('resilix.row_created', res.created);
              return res;
            }
          );

          await deps.idempotencyStore.setCachedRecord(
            idempotencyKey,
            {
              event_id: event.id,
              status: event.status,
              payload_hash: event.payloadHash,
              received_at: event.createdAt.toISOString(),
            },
            IDEMPOTENCY_RECORD_TTL_SECONDS
          );

          if (created) {
            await withSpan(
              tracer,
              'bullmq.enqueue',
              {
                'resilix.service': 'resilix-api',
                'resilix.event_id': event.id,
                'resilix.file_format': parsedDoc.format,
              },
              async () => {
                const traceContext = injectTraceContext({});
                await deps.queueProducer.enqueue(
                  {
                    eventId: event.id,
                    idempotencyKey: event.idempotencyKey,
                    sourceSystem: event.sourceSystem,
                    eventType: event.eventType,
                    traceId,
                    traceContext,
                  },
                  { maxAttempts: event.maxAttempts }
                );
              }
            );

            return reply.status(202).send({
              event_id: event.id,
              idempotency_key: event.idempotencyKey,
              payload_hash: event.payloadHash,
              trace_id: event.traceId ?? traceId,
              status: event.status,
              idempotent_replay: false,
              delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
              received_at: event.createdAt.toISOString(),
              file_meta: parsedDoc.fileMeta,
            });
          }

          return reply.status(200).send({
            event_id: event.id,
            idempotency_key: event.idempotencyKey,
            payload_hash: event.payloadHash,
            trace_id: event.traceId ?? traceId,
            status: event.status,
            idempotent_replay: true,
            delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
            received_at: event.createdAt.toISOString(),
            file_meta: parsedDoc.fileMeta,
          });
        } finally {
          if (lockAcquired) {
            await deps.idempotencyStore.releaseLock(idempotencyKey).catch(() => {});
          }
        }
      },
      parentContext
    );
  });

  typedApp.get(
    '/api/v1/events',
    {
      schema: {
        querystring: ListEventsQuerySchema,
      },
    },
    async (request, reply) => {
      try {
        const { status, source_system, idempotency_key, limit, offset } = request.query;
        const result = await deps.repository.listEvents({
          status,
          sourceSystem: source_system,
          idempotencyKey: idempotency_key,
          limit,
          offset,
        });

        return reply.status(200).send({
          items: result.items,
          pagination: {
            total: result.total,
            limit,
            offset,
            has_more: offset + result.items.length < result.total,
          },
        });
      } catch (error) {
        request.log.error({ err: error }, 'Failed to list ingestion events');
        return reply.status(500).send({ error: 'Failed to retrieve ingestion events.' });
      }
    }
  );

  typedApp.get(
    '/api/v1/events/:id',
    {
      schema: {
        params: EventIdParamsSchema,
      },
    },
    async (request, reply) => {
      try {
        const history = await deps.repository.getEventWithHistory(request.params.id);
        if (!history) {
          return reply.status(404).send({ error: 'Ingestion event not found.' });
        }
        const traceSpans = getRecordedTraceSpans(history.event.traceId);
        return reply.status(200).send({
          event: history.event,
          audit_logs: history.auditLogs,
          dead_letter_records: history.deadLetterRecords,
          trace_spans: traceSpans,
        });
      } catch (error) {
        request.log.error({ err: error }, 'Failed to fetch event detail');
        return reply.status(500).send({ error: 'Failed to retrieve ingestion event detail.' });
      }
    }
  );

  typedApp.get('/api/v1/metrics/summary', async (request, reply) => {
    try {
      const summary = await deps.repository.getMetricsSummary();
      return reply.status(200).send(summary);
    } catch (error) {
      request.log.error({ err: error }, 'Failed to compute SQL metrics summary');
      return reply.status(500).send({ error: 'Failed to aggregate metrics summary.' });
    }
  });

  typedApp.get(
    '/api/v1/dlq',
    {
      schema: {
        querystring: ListDlqQuerySchema,
      },
    },
    async (request, reply) => {
      try {
        const { include_replayed, limit, offset } = request.query;
        const result = await deps.repository.listDeadLetterEvents({
          includeReplayed: include_replayed,
          limit,
          offset,
        });
        return reply.status(200).send({
          items: result.items,
          pagination: {
            total: result.total,
            limit,
            offset,
            has_more: offset + result.items.length < result.total,
          },
        });
      } catch (error) {
        request.log.error({ err: error }, 'Failed to list DLQ events');
        return reply.status(500).send({ error: 'Failed to retrieve dead-letter events.' });
      }
    }
  );

  typedApp.patch(
    '/api/v1/dlq/:id/payload',
    {
      schema: {
        params: DlqIdParamsSchema,
        body: PatchDlqPayloadSchema,
      },
    },
    async (request, reply) => {
      try {
        const updated = await deps.repository.updateDeadLetterPayload({
          dlqId: request.params.id,
          payload: request.body.payload,
          workerId,
          resolvedBy: request.body.resolved_by,
        });
        if (!updated) {
          return reply.status(404).send({ error: 'Dead-letter event not found.' });
        }
        return reply.status(200).send(updated);
      } catch (error) {
        request.log.error({ err: error }, 'Failed to patch DLQ payload');
        return reply.status(500).send({ error: 'Failed to update dead-letter payload.' });
      }
    }
  );

  typedApp.post(
    '/api/v1/dlq/:id/replay',
    {
      schema: {
        params: DlqIdParamsSchema,
        body: ReplayDlqBodySchema.optional(),
      },
    },
    async (request, reply) => {
      const parentContext = extractTraceContext(request.headers as Record<string, unknown>);
      return withSpan(
        tracer,
        'http.dlq.replay',
        { 'resilix.service': 'resilix-api', 'resilix.dlq_id': request.params.id },
        async (span) => {
          try {
            const resolvedBy = request.body?.resolved_by ?? 'operator-console';
            const maxAttempts = request.body?.max_attempts ?? 3;

            const replayed = await deps.repository.replayDeadLetterEvent({
              dlqId: request.params.id,
              workerId,
              resolvedBy,
              maxAttempts,
            });
            if (!replayed) {
              return reply.status(404).send({ error: 'Dead-letter event not found.' });
            }

            const traceContext = injectTraceContext({});
            await deps.queueProducer.enqueue(
              {
                eventId: replayed.event.id,
                idempotencyKey: replayed.event.idempotencyKey,
                sourceSystem: replayed.event.sourceSystem,
                eventType: replayed.event.eventType,
                traceId: span.spanContext().traceId,
                traceContext,
              },
              { maxAttempts }
            );

            return reply.status(202).send({
              replayed: true,
              dlq_id: replayed.dlq.id,
              event_id: replayed.event.id,
              status: replayed.event.status,
              replayed_at: replayed.dlq.replayedAt,
              resolved_by: resolvedBy,
            });
          } catch (error) {
            request.log.error({ err: error }, 'Failed to replay DLQ event');
            return reply.status(500).send({ error: 'Failed to replay dead-letter event.' });
          }
        },
        parentContext
      );
    }
  );

  typedApp.post(
    '/api/v1/dlq/bulk-replay',
    {
      schema: {
        body: BulkReplayDlqSchema,
      },
    },
    async (request, reply) => {
      const parentContext = extractTraceContext(request.headers as Record<string, unknown>);
      return withSpan(
        tracer,
        'http.dlq.bulk_replay',
        { 'resilix.service': 'resilix-api', 'resilix.batch_size': request.body.dlq_ids.length },
        async (span) => {
          try {
            const resolvedBy = request.body.resolved_by ?? 'operator-console';
            const maxAttempts = request.body.max_attempts ?? 3;
            const results: Array<{ dlq_id: string; event_id?: string; status: string }> = [];
            const traceContext = injectTraceContext({});

            for (const dlqId of request.body.dlq_ids) {
              const replayed = await deps.repository.replayDeadLetterEvent({
                dlqId,
                workerId,
                resolvedBy,
                maxAttempts,
              });
              if (!replayed) {
                results.push({ dlq_id: dlqId, status: 'NOT_FOUND' });
                continue;
              }
              await deps.queueProducer.enqueue(
                {
                  eventId: replayed.event.id,
                  idempotencyKey: replayed.event.idempotencyKey,
                  sourceSystem: replayed.event.sourceSystem,
                  eventType: replayed.event.eventType,
                  traceId: span.spanContext().traceId,
                  traceContext,
                },
                { maxAttempts }
              );
              results.push({
                dlq_id: replayed.dlq.id,
                event_id: replayed.event.id,
                status: 'QUEUED',
              });
            }

            return reply.status(202).send({
              replayed_count: results.filter((r) => r.status === 'QUEUED').length,
              results,
            });
          } catch (error) {
            request.log.error({ err: error }, 'Failed to bulk replay DLQ events');
            return reply.status(500).send({ error: 'Failed to bulk replay dead-letter events.' });
          }
        },
        parentContext
      );
    }
  );

  typedApp.post(
    '/api/v1/admin/reset',
    {
      schema: {
        body: ResetWorkspaceRequestSchema,
      },
    },
    async (request, reply) => {
      try {
        const deleted = await deps.repository.clearAllData();
        await deps.idempotencyStore.clearAll();
        resetRecordedTraceSpans();

        request.log.info(
          {
            events_deleted: deleted.eventsDeleted,
            audit_logs_deleted: deleted.auditLogsDeleted,
            dlq_deleted: deleted.dlqDeleted,
          },
          'Workspace operational ingestion data cleared'
        );

        return reply.status(200).send({
          cleared: true,
          deleted: {
            events: deleted.eventsDeleted,
            audit_logs: deleted.auditLogsDeleted,
            dlq_records: deleted.dlqDeleted,
          },
          cleared_at: new Date().toISOString(),
        });
      } catch (error) {
        request.log.error({ err: error }, 'Failed to clear workspace ingestion data');
        return reply.status(500).send({ error: 'Failed to clear workspace data.' });
      }
    }
  );

  typedApp.get('/health', async (_request, reply) => {
    const [postgres, redis] = await Promise.all([
      dbHealthFn(),
      deps.idempotencyStore.ping(),
    ]);

    const healthy = postgres.ok && redis.ok;
    return reply.status(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      security: {
        api_key_enforced: apiKeyAuth.isEnforced(),
        rate_limit_max: rateLimiter.getConfig().limit,
        rate_limit_window_ms: rateLimiter.getConfig().windowMs,
      },
      dependencies: {
        postgres,
        redis,
      },
    });
  });

  return app;
}

export function createDefaultApiDependencies(): ApiServerDependencies {
  return {
    repository: postgresEventRepository,
    idempotencyStore: undefined as unknown as IdempotencyStore,
    queueProducer: undefined as unknown as IngestionQueueProducer,
  };
}
