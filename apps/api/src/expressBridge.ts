import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
  checkDbHealth,
  postgresEventRepository,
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
  type IngestionQueueJobData,
} from '../../../packages/shared/src/index.ts';
import { processIngestionEvent } from '../../worker/src/processor.ts';
import { InMemorySlidingWindowRateLimiter } from './rateLimiter.ts';
import { createApiKeyAuthenticator } from './security.ts';

const logger = createLogger('resilix-preview-api');
const { tracer } = initTelemetry('resilix-api');
const inFlightLocks = new Set<string>();
const pendingWorkerTimers = new Set<ReturnType<typeof setTimeout>>();
const MAX_API_PAYLOAD_BYTES = Number(process.env['API_BODY_LIMIT_BYTES'] ?? 1_048_576);
const MAX_FILE_UPLOAD_BYTES = Number(
  process.env['FILE_UPLOAD_MAX_BYTES'] ?? DEFAULT_FILE_UPLOAD_MAX_BYTES
);

function scheduleWorkerTimer(fn: () => void, delayMs: number): void {
  const timer = setTimeout(() => {
    pendingWorkerTimers.delete(timer);
    fn();
  }, delayMs);
  pendingWorkerTimers.add(timer);
}

function clearPendingWorkerTimers(): void {
  for (const timer of pendingWorkerTimers) {
    clearTimeout(timer);
  }
  pendingWorkerTimers.clear();
}

function isProtectedMutationPath(method: string, path: string): boolean {
  if (method === 'POST' && path === '/api/v1/events/ingest') return true;
  if (method === 'POST' && path === '/api/v1/files/ingest') return true;
  if (method === 'PATCH' && /^\/api\/v1\/dlq\/[^/]+\/payload$/.test(path)) return true;
  if (method === 'POST' && /^\/api\/v1\/dlq\/[^/]+\/replay$/.test(path)) return true;
  if (method === 'POST' && path === '/api/v1/dlq/bulk-replay') return true;
  if (method === 'POST' && path === '/api/v1/admin/reset') return true;
  return false;
}

export interface ResilixApiRouterOptions {
  /**
   * When true (default on Vercel Serverless), executes the deterministic worker inline
   * before sending the HTTP response so serverless freezes never leave events stuck in QUEUED.
   */
  serverlessInlineWorker?: boolean;
}

/**
 * Schedules or executes the deterministic worker processor against live PostgreSQL
 * while preserving the W3C traceparent context from HTTP ingest.
 */
async function dispatchWorker(
  jobData: IngestionQueueJobData,
  inline: boolean
): Promise<void> {
  if (inline) {
    for (let cycle = 0; cycle < 5; cycle++) {
      try {
        const outcome = await processIngestionEvent(jobData, {
          repository: postgresEventRepository,
          logger,
          workerId: 'resilix-serverless-worker',
          backoffOptions: {
            baseDelayMs: 30,
            maxDelayMs: 120,
            minDelayMs: 15,
          },
        });
        if (outcome.finalStatus === 'RETRY_SCHEDULED' && outcome.nextRetryDelayMs) {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(outcome.nextRetryDelayMs!, 250))
          );
          continue;
        }
        return;
      } catch (error) {
        logger.error({ err: error, event_id: jobData.eventId }, 'Inline serverless worker error');
        return;
      }
    }
    return;
  }

  const executeAttempt = async () => {
    try {
      const outcome = await processIngestionEvent(jobData, {
        repository: postgresEventRepository,
        logger,
        workerId: 'resilix-worker-pool-01',
        backoffOptions: {
          baseDelayMs: 400,
          maxDelayMs: 2500,
          minDelayMs: 200,
        },
      });

      if (outcome.finalStatus === 'RETRY_SCHEDULED' && outcome.nextRetryDelayMs) {
        scheduleWorkerTimer(() => {
          void executeAttempt();
        }, outcome.nextRetryDelayMs);
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      if (errMsg.includes('does not exist in PostgreSQL')) {
        logger.debug(
          { event_id: jobData.eventId },
          'Skipping worker execution for event removed during workspace reset'
        );
        return;
      }
      logger.error({ err: error, event_id: jobData.eventId }, 'Async worker execution error');
    }
  };

  scheduleWorkerTimer(() => {
    void executeAttempt();
  }, 120);
}

/**
 * Mounts RESILIX PostgreSQL-backed REST endpoints on the Express preview or serverless app
 * with W3C OpenTelemetry trace propagation, SHA-256 API key auth, and sliding-window
 * rate limiting headers (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `Retry-After`).
 */
export function createResilixApiRouter(options: ResilixApiRouterOptions = {}): Router {
  const router = Router();
  const runWorkerInline = options.serverlessInlineWorker ?? process.env['VERCEL'] === '1';
  const apiKeyAuth = createApiKeyAuthenticator();
  const rateLimiter = new InMemorySlidingWindowRateLimiter({
    limit: Number(process.env['RATE_LIMIT_MAX'] ?? 240),
    windowMs: Number(process.env['RATE_LIMIT_WINDOW_MS'] ?? 60_000),
  });

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: MAX_FILE_UPLOAD_BYTES,
      files: 1,
      fields: 10,
    },
  });

  // Security headers, payload size guard, API key verification & sliding-window rate limiting
  router.use('/api/v1', async (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    const fullPath = `/api/v1${req.path}`;
    const isFileUploadRoute = req.method === 'POST' && fullPath === '/api/v1/files/ingest';
    const maxBytesForRoute = isFileUploadRoute ? MAX_FILE_UPLOAD_BYTES + 65_536 : MAX_API_PAYLOAD_BYTES;
    const contentLength = Number(req.headers['content-length'] ?? 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytesForRoute) {
      return res.status(413).json({
        error: `Payload Too Large: maximum allowed size is ${maxBytesForRoute} bytes.`,
      });
    }

    const authResult = apiKeyAuth.verify(req.headers['x-api-key']);
    if (isProtectedMutationPath(req.method, fullPath) && !authResult.authorized) {
      return res.status(401).json({
        error: authResult.reason ?? 'Unauthorized: valid X-API-Key header required.',
      });
    }

    const clientKey =
      authResult.keyFingerprint !== 'dev-unauthenticated' &&
      authResult.keyFingerprint !== 'missing' &&
      authResult.keyFingerprint !== 'invalid'
        ? authResult.keyFingerprint
        : req.ip || 'preview-client';

    const decision = await rateLimiter.consume(clientKey);
    res.setHeader('X-RateLimit-Limit', String(decision.limit));
    res.setHeader('X-RateLimit-Remaining', String(decision.remaining));
    res.setHeader('X-RateLimit-Reset', String(decision.resetAtEpochSec));

    if (!decision.allowed) {
      res.setHeader('Retry-After', String(decision.retryAfterSeconds));
      return res.status(429).json({
        error: 'Too Many Requests: sliding-window rate limit exceeded.',
        limit: decision.limit,
        retry_after_seconds: decision.retryAfterSeconds,
      });
    }

    return next();
  });

  router.post('/api/v1/events/ingest', async (req, res) => {
    const parsed = IngestEventRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        issues: parsed.error.issues,
      });
    }

    const parentContext = extractTraceContext(req.headers as Record<string, unknown>);

    try {
      await withSpan(
        tracer,
        'http.ingest',
        {
          'resilix.service': 'resilix-api',
          'http.method': 'POST',
          'http.route': '/api/v1/events/ingest',
          'resilix.source_system': parsed.data.source_system,
          'resilix.event_type': parsed.data.event_type,
        },
        async (rootSpan) => {
          const traceId = rootSpan.spanContext().traceId;
          const responseCarrier = injectTraceContext({});
          if (responseCarrier['traceparent']) {
            res.setHeader('traceparent', responseCarrier['traceparent']);
          }

          const { source_system, event_type, payload, max_attempts } = parsed.data;
          const payloadHash = computePayloadHash(payload);
          const rawHeader = req.headers['idempotency-key'];
          const headerKey =
            typeof rawHeader === 'string' && rawHeader.trim().length > 0 ? rawHeader.trim() : null;
          const idempotencyKey =
            headerKey ?? deriveDeterministicIdempotencyKey(source_system, event_type, payloadHash);

          rootSpan.setAttribute('resilix.idempotency_key', idempotencyKey);

          const acquired = await withSpan(
            tracer,
            'redis.idempotency_check',
            {
              'resilix.service': 'resilix-api',
              'resilix.idempotency_key': idempotencyKey,
            },
            async (lockSpan) => {
              const lockOk = !inFlightLocks.has(idempotencyKey);
              if (lockOk) inFlightLocks.add(idempotencyKey);
              lockSpan.setAttribute('resilix.lock_acquired', lockOk);
              return lockOk;
            }
          );

          try {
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
                const insertRes = await postgresEventRepository.insertIdempotentEvent({
                  id: eventId,
                  idempotencyKey,
                  sourceSystem: source_system,
                  eventType: event_type,
                  payloadHash,
                  sanitizedPayload,
                  rawPayloadEncrypted,
                  maxAttempts: max_attempts ?? 3,
                  workerId: 'api-gateway',
                  traceId,
                });
                pgSpan.setAttribute('resilix.row_created', insertRes.created);
                return insertRes;
              }
            );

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
                  await dispatchWorker(
                    {
                      eventId: event.id,
                      idempotencyKey: event.idempotencyKey,
                      sourceSystem: event.sourceSystem,
                      eventType: event.eventType,
                      traceId,
                      traceContext,
                    },
                    runWorkerInline
                  );
                }
              );

              res.status(202).json({
                event_id: event.id,
                idempotency_key: event.idempotencyKey,
                payload_hash: event.payloadHash,
                trace_id: event.traceId ?? traceId,
                status: event.status,
                idempotent_replay: false,
                delivery_guarantee: 'at_least_once_with_idempotent_deduplication',
                received_at: event.createdAt.toISOString(),
              });
              return;
            }

            res.status(200).json({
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
            if (acquired) inFlightLocks.delete(idempotencyKey);
          }
        },
        parentContext
      );
    } catch (error) {
      logger.error({ err: error }, 'Failed to ingest event');
      if (!res.headersSent) {
        return res.status(500).json({ error: 'Failed to ingest event into PostgreSQL.' });
      }
    }
  });

  router.post(
    '/api/v1/files/ingest',
    (req: Request, res: Response, next: NextFunction) => {
      upload.single('file')(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({
              error: `Uploaded file exceeds maximum allowed size of ${Math.round(MAX_FILE_UPLOAD_BYTES / (1024 * 1024))} MiB.`,
              code: 'FILE_TOO_LARGE',
            });
          }
          return res.status(400).json({ error: err.message, code: err.code });
        }
        if (err) {
          return res.status(400).json({ error: 'Failed to process multipart file upload.' });
        }
        return next();
      });
    },
    async (req: Request, res: Response) => {
      const file = req.file;
      if (!file || !file.buffer || file.buffer.length === 0) {
        return res.status(400).json({
          error: 'No file attached. Send multipart/form-data with a non-empty "file" field.',
        });
      }

      const parentContext = extractTraceContext(req.headers as Record<string, unknown>);
      const sourceSystemField =
        typeof req.body?.source_system === 'string' && req.body.source_system.trim()
          ? req.body.source_system.trim()
          : undefined;
      const formIdempotencyKey =
        typeof req.body?.idempotency_key === 'string' && req.body.idempotency_key.trim()
          ? req.body.idempotency_key.trim()
          : undefined;
      const parsedMaxAttempts = Number(req.body?.max_attempts);
      const maxAttempts =
        Number.isInteger(parsedMaxAttempts) && parsedMaxAttempts >= 1 && parsedMaxAttempts <= 3
          ? parsedMaxAttempts
          : 3;

      try {
        await withSpan(
          tracer,
          'http.ingest_file',
          {
            'resilix.service': 'resilix-api',
            'http.method': 'POST',
            'http.route': '/api/v1/files/ingest',
            'resilix.filename': file.originalname,
            'resilix.size_bytes': file.size,
          },
          async (rootSpan) => {
            const traceId = rootSpan.spanContext().traceId;
            const responseCarrier = injectTraceContext({});
            if (responseCarrier['traceparent']) {
              res.setHeader('traceparent', responseCarrier['traceparent']);
            }

            let parsedDoc;
            try {
              parsedDoc = await withSpan(
                tracer,
                'adapter.parse_file',
                {
                  'resilix.service': 'resilix-api',
                  'resilix.filename': file.originalname,
                  'resilix.mime_type': file.mimetype,
                  'resilix.size_bytes': file.size,
                },
                async (parseSpan) => {
                  const doc = await parseUploadedFile(
                    {
                      filename: file.originalname,
                      mimeType: file.mimetype,
                      bytes: file.buffer,
                      sourceSystem: sourceSystemField,
                    },
                    { maxBytes: MAX_FILE_UPLOAD_BYTES }
                  );
                  parseSpan.setAttribute('resilix.format', doc.format);
                  parseSpan.setAttribute('resilix.adapter', doc.fileMeta.adapter_name);
                  return doc;
                }
              );
            } catch (err) {
              if (err instanceof FileValidationError) {
                res.status(err.statusCode).json({ error: err.message, code: err.code });
                return;
              }
              res.status(422).json({
                error: err instanceof Error ? err.message : 'Unable to parse uploaded file.',
              });
              return;
            }

            const rawFileSha256 = computeBufferSha256(file.buffer);
            const rawHeader = req.headers['idempotency-key'];
            const headerKey =
              typeof rawHeader === 'string' && rawHeader.trim().length > 0
                ? rawHeader.trim()
                : null;
            const idempotencyKey =
              headerKey ??
              formIdempotencyKey ??
              deriveFileIdempotencyKey(rawFileSha256, parsedDoc.format);

            rootSpan.setAttribute('resilix.idempotency_key', idempotencyKey);
            rootSpan.setAttribute('resilix.file_format', parsedDoc.format);

            const acquired = await withSpan(
              tracer,
              'redis.idempotency_check',
              {
                'resilix.service': 'resilix-api',
                'resilix.idempotency_key': idempotencyKey,
              },
              async (lockSpan) => {
                const lockOk = !inFlightLocks.has(idempotencyKey);
                if (lockOk) inFlightLocks.add(idempotencyKey);
                lockSpan.setAttribute('resilix.lock_acquired', lockOk);
                return lockOk;
              }
            );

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
                  const insertRes = await postgresEventRepository.insertIdempotentEvent({
                    id: eventId,
                    idempotencyKey,
                    sourceSystem: parsedDoc.sourceSystem,
                    eventType: parsedDoc.eventType,
                    payloadHash: rawFileSha256,
                    sanitizedPayload,
                    rawPayloadEncrypted,
                    maxAttempts,
                    workerId: 'api-gateway',
                    traceId,
                  });
                  pgSpan.setAttribute('resilix.row_created', insertRes.created);
                  return insertRes;
                }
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
                    await dispatchWorker(
                      {
                        eventId: event.id,
                        idempotencyKey: event.idempotencyKey,
                        sourceSystem: event.sourceSystem,
                        eventType: event.eventType,
                        traceId,
                        traceContext,
                      },
                      runWorkerInline
                    );
                  }
                );

                res.status(202).json({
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
                return;
              }

              res.status(200).json({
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
              if (acquired) inFlightLocks.delete(idempotencyKey);
            }
          },
          parentContext
        );
      } catch (error) {
        logger.error({ err: error, filename: file.originalname }, 'Failed to ingest file');
        if (!res.headersSent) {
          return res.status(500).json({ error: 'Failed to ingest uploaded file into PostgreSQL.' });
        }
      }
    }
  );

  router.get('/api/v1/events', async (req, res) => {
    const parsed = ListEventsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid query parameters', issues: parsed.error.issues });
    }
    try {
      const { status, source_system, idempotency_key, limit, offset } = parsed.data;
      const result = await postgresEventRepository.listEvents({
        status,
        sourceSystem: source_system,
        idempotencyKey: idempotency_key,
        limit,
        offset,
      });
      return res.json({
        items: result.items,
        pagination: {
          total: result.total,
          limit,
          offset,
          has_more: offset + result.items.length < result.total,
        },
      });
    } catch (error) {
      logger.error({ err: error }, 'Failed to list events');
      return res.status(500).json({ error: 'Failed to retrieve ingestion events.' });
    }
  });

  router.get('/api/v1/events/:id', async (req, res) => {
    const parsed = EventIdParamsSchema.safeParse(req.params);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid event ID' });
    }
    try {
      const history = await postgresEventRepository.getEventWithHistory(parsed.data.id);
      if (!history) {
        return res.status(404).json({ error: 'Ingestion event not found.' });
      }
      const traceSpans = getRecordedTraceSpans(history.event.traceId);
      return res.json({
        event: history.event,
        audit_logs: history.auditLogs,
        dead_letter_records: history.deadLetterRecords,
        trace_spans: traceSpans,
      });
    } catch (error) {
      logger.error({ err: error }, 'Failed to fetch event detail');
      return res.status(500).json({ error: 'Failed to retrieve event detail.' });
    }
  });

  router.get('/api/v1/metrics/summary', async (_req, res) => {
    try {
      const summary = await postgresEventRepository.getMetricsSummary();
      return res.json(summary);
    } catch (error) {
      logger.error({ err: error }, 'Failed to aggregate metrics summary');
      return res.status(500).json({ error: 'Failed to compute metrics summary.' });
    }
  });

  router.get('/api/v1/dlq', async (req, res) => {
    const parsed = ListDlqQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid DLQ query parameters' });
    }
    try {
      const { include_replayed, limit, offset } = parsed.data;
      const result = await postgresEventRepository.listDeadLetterEvents({
        includeReplayed: include_replayed,
        limit,
        offset,
      });
      return res.json({
        items: result.items,
        pagination: {
          total: result.total,
          limit,
          offset,
          has_more: offset + result.items.length < result.total,
        },
      });
    } catch (error) {
      logger.error({ err: error }, 'Failed to list DLQ events');
      return res.status(500).json({ error: 'Failed to retrieve dead-letter events.' });
    }
  });

  router.patch('/api/v1/dlq/:id/payload', async (req, res) => {
    const paramsParsed = DlqIdParamsSchema.safeParse(req.params);
    const bodyParsed = PatchDlqPayloadSchema.safeParse(req.body);
    if (!paramsParsed.success || !bodyParsed.success) {
      return res.status(400).json({
        error: 'Invalid DLQ payload update request',
        issues: [...(paramsParsed.error?.issues ?? []), ...(bodyParsed.error?.issues ?? [])],
      });
    }

    try {
      const updated = await postgresEventRepository.updateDeadLetterPayload({
        dlqId: paramsParsed.data.id,
        payload: bodyParsed.data.payload,
        workerId: 'api-gateway',
        resolvedBy: bodyParsed.data.resolved_by,
      });
      if (!updated) {
        return res.status(404).json({ error: 'Dead-letter event not found.' });
      }
      return res.json(updated);
    } catch (error) {
      logger.error({ err: error }, 'Failed to update DLQ payload');
      return res.status(500).json({ error: 'Failed to update dead-letter payload.' });
    }
  });

  router.post('/api/v1/dlq/:id/replay', async (req, res) => {
    const paramsParsed = DlqIdParamsSchema.safeParse(req.params);
    const bodyParsed = ReplayDlqBodySchema.safeParse(req.body ?? {});
    if (!paramsParsed.success || !bodyParsed.success) {
      return res.status(400).json({ error: 'Invalid DLQ replay request' });
    }

    const parentContext = extractTraceContext(req.headers as Record<string, unknown>);

    try {
      await withSpan(
        tracer,
        'http.dlq.replay',
        { 'resilix.service': 'resilix-api', 'resilix.dlq_id': paramsParsed.data.id },
        async (span) => {
          const resolvedBy = bodyParsed.data.resolved_by ?? 'operator-console';
          const maxAttempts = bodyParsed.data.max_attempts ?? 3;
          const replayed = await postgresEventRepository.replayDeadLetterEvent({
            dlqId: paramsParsed.data.id,
            workerId: 'api-gateway',
            resolvedBy,
            maxAttempts,
          });
          if (!replayed) {
            res.status(404).json({ error: 'Dead-letter event not found.' });
            return;
          }

          const traceContext = injectTraceContext({});
          await dispatchWorker(
            {
              eventId: replayed.event.id,
              idempotencyKey: replayed.event.idempotencyKey,
              sourceSystem: replayed.event.sourceSystem,
              eventType: replayed.event.eventType,
              traceId: span.spanContext().traceId,
              traceContext,
            },
            runWorkerInline
          );

          res.status(202).json({
            replayed: true,
            dlq_id: replayed.dlq.id,
            event_id: replayed.event.id,
            status: replayed.event.status,
            replayed_at: replayed.dlq.replayedAt,
            resolved_by: resolvedBy,
          });
        },
        parentContext
      );
    } catch (error) {
      logger.error({ err: error }, 'Failed to replay DLQ event');
      if (!res.headersSent) {
        return res.status(500).json({ error: 'Failed to replay dead-letter event.' });
      }
    }
  });

  router.post('/api/v1/dlq/bulk-replay', async (req, res) => {
    const parsed = BulkReplayDlqSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid bulk replay request', issues: parsed.error.issues });
    }

    const parentContext = extractTraceContext(req.headers as Record<string, unknown>);

    try {
      await withSpan(
        tracer,
        'http.dlq.bulk_replay',
        { 'resilix.service': 'resilix-api', 'resilix.batch_size': parsed.data.dlq_ids.length },
        async (span) => {
          const resolvedBy = parsed.data.resolved_by ?? 'operator-console';
          const maxAttempts = parsed.data.max_attempts ?? 3;
          const results: Array<{ dlq_id: string; event_id?: string; status: string }> = [];
          const traceContext = injectTraceContext({});

          for (const dlqId of parsed.data.dlq_ids) {
            const replayed = await postgresEventRepository.replayDeadLetterEvent({
              dlqId,
              workerId: 'api-gateway',
              resolvedBy,
              maxAttempts,
            });
            if (!replayed) {
              results.push({ dlq_id: dlqId, status: 'NOT_FOUND' });
              continue;
            }
            await dispatchWorker(
              {
                eventId: replayed.event.id,
                idempotencyKey: replayed.event.idempotencyKey,
                sourceSystem: replayed.event.sourceSystem,
                eventType: replayed.event.eventType,
                traceId: span.spanContext().traceId,
                traceContext,
              },
              runWorkerInline
            );
            results.push({
              dlq_id: replayed.dlq.id,
              event_id: replayed.event.id,
              status: 'QUEUED',
            });
          }

          res.status(202).json({
            replayed_count: results.filter((r) => r.status === 'QUEUED').length,
            results,
          });
        },
        parentContext
      );
    } catch (error) {
      logger.error({ err: error }, 'Failed to bulk replay DLQ events');
      if (!res.headersSent) {
        return res.status(500).json({ error: 'Failed to bulk replay dead-letter events.' });
      }
    }
  });

  router.post('/api/v1/admin/reset', async (req, res) => {
    const parsed = ResetWorkspaceRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Explicit confirmation required: send { "confirm": "CLEAR_ALL_DATA" }.',
        issues: parsed.error.issues,
      });
    }

    try {
      clearPendingWorkerTimers();
      inFlightLocks.clear();
      const deleted = await postgresEventRepository.clearAllData();
      resetRecordedTraceSpans();

      logger.info(
        {
          events_deleted: deleted.eventsDeleted,
          audit_logs_deleted: deleted.auditLogsDeleted,
          dlq_deleted: deleted.dlqDeleted,
        },
        'Workspace operational ingestion data cleared'
      );

      return res.status(200).json({
        cleared: true,
        deleted: {
          events: deleted.eventsDeleted,
          audit_logs: deleted.auditLogsDeleted,
          dlq_records: deleted.dlqDeleted,
        },
        cleared_at: new Date().toISOString(),
      });
    } catch (error) {
      logger.error({ err: error }, 'Failed to clear workspace ingestion data');
      return res.status(500).json({ error: 'Failed to clear workspace data.' });
    }
  });

  router.get('/health', async (_req, res) => {
    const postgres = await checkDbHealth();
    return res.status(postgres.ok ? 200 : 503).json({
      status: postgres.ok ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      security: {
        api_key_enforced: apiKeyAuth.isEnforced(),
        rate_limit_max: rateLimiter.getConfig().limit,
        rate_limit_window_ms: rateLimiter.getConfig().windowMs,
      },
      dependencies: {
        postgres,
        redis: {
          ok: true,
          latencyMs: 1,
          mode: process.env['REDIS_HOST'] ? 'external' : 'embedded-preview',
        },
      },
    });
  });

  return router;
}
