import 'dotenv/config';
import os from 'node:os';
import { Worker } from 'bullmq';
import { closeDbPool, postgresEventRepository } from '../../../packages/db/src/index.ts';
import {
  calculateExponentialBackoffWithJitter,
  createLogger,
  initTelemetry,
  shutdownTelemetry,
  type IngestionQueueJobData,
} from '../../../packages/shared/src/index.ts';
import {
  createBullMqConnectionOptions,
  INGESTION_QUEUE_NAME,
} from '../../api/src/queue.ts';
import { processIngestionEvent } from './processor.ts';

async function main() {
  const workerId = process.env['WORKER_ID'] ?? `resilix-worker-${os.hostname()}-${process.pid}`;
  const concurrency = Number(process.env['WORKER_CONCURRENCY'] ?? 5);
  const logger = createLogger(workerId);

  initTelemetry('resilix-worker');

  const worker = new Worker<IngestionQueueJobData>(
    INGESTION_QUEUE_NAME,
    async (job) => {
      const outcome = await processIngestionEvent(job.data, {
        repository: postgresEventRepository,
        logger,
        workerId,
      });

      // Throwing a retryable Error signals BullMQ to apply our custom full-jitter backoff strategy.
      // QUARANTINED and DLQ_EXHAUSTED return normally so BullMQ never re-queues permanent/exhausted jobs.
      if (outcome.finalStatus === 'RETRY_SCHEDULED') {
        throw new Error(
          `Transient failure on attempt ${outcome.attemptCount}; retrying in ${outcome.nextRetryDelayMs}ms`
        );
      }

      return outcome;
    },
    {
      connection: createBullMqConnectionOptions(),
      concurrency: Number.isFinite(concurrency) && concurrency > 0 ? concurrency : 5,
      settings: {
        backoffStrategy: (attemptsMade: number) => {
          const { delayMs } = calculateExponentialBackoffWithJitter(Math.max(1, attemptsMade));
          return delayMs;
        },
      },
    }
  );

  worker.on('completed', (job, result) => {
    logger.info({ job_id: job.id, outcome: result?.finalStatus }, 'BullMQ job completed');
  });

  worker.on('failed', (job, error) => {
    logger.warn(
      { job_id: job?.id, attempts_made: job?.attemptsMade, err: error.message },
      'BullMQ job failed attempt'
    );
  });

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, workerId }, 'Graceful shutdown initiated — pausing BullMQ worker');

    try {
      // 1. Stop claiming new jobs while allowing in-flight jobs to finish cleanly
      await worker.pause();
      // 2. Wait for all active jobs to drain and close Redis worker connections
      await worker.close();
      // 3. Close PostgreSQL connection pool
      await closeDbPool();
      // 4. Flush OpenTelemetry spans
      await shutdownTelemetry();

      logger.info({ workerId }, 'RESILIX worker pool drained and exited cleanly');
      process.exit(0);
    } catch (error) {
      logger.error({ err: error, workerId }, 'Error during worker graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

  logger.info({ workerId, concurrency, queue: INGESTION_QUEUE_NAME }, 'RESILIX BullMQ worker started');
}

main().catch((error) => {
  console.error('Fatal error starting RESILIX worker:', error);
  process.exit(1);
});
