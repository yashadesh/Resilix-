import { Queue } from 'bullmq';
import type { IngestionQueueJobData } from '../../../packages/shared/src/schemas.ts';

export const INGESTION_QUEUE_NAME = 'resilix-ingestion';

export interface IngestionQueueProducer {
  enqueue(data: IngestionQueueJobData, options?: { maxAttempts?: number }): Promise<string>;
  close(): Promise<void>;
}

export function createBullMqConnectionOptions() {
  const host = process.env['REDIS_HOST'] ?? '127.0.0.1';
  const port = Number(process.env['REDIS_PORT'] ?? 6379);
  const password = process.env['REDIS_PASSWORD'] || undefined;

  return {
    host,
    port: Number.isFinite(port) ? port : 6379,
    password,
    maxRetriesPerRequest: null as null,
  };
}

export class BullMqIngestionProducer implements IngestionQueueProducer {
  private readonly queue: Queue<IngestionQueueJobData>;

  constructor() {
    this.queue = new Queue<IngestionQueueJobData>(INGESTION_QUEUE_NAME, {
      connection: createBullMqConnectionOptions(),
      defaultJobOptions: {
        attempts: 3,
        backoff: {
          type: 'resilix-full-jitter',
        },
        removeOnComplete: {
          age: 24 * 3600,
          count: 5000,
        },
        removeOnFail: {
          age: 7 * 24 * 3600,
          count: 5000,
        },
      },
    });
  }

  async enqueue(
    data: IngestionQueueJobData,
    options?: { maxAttempts?: number }
  ): Promise<string> {
    // Use eventId as BullMQ jobId as an additional queue-level deduplication barrier.
    const job = await this.queue.add('process-ingestion-event', data, {
      jobId: data.eventId,
      attempts: options?.maxAttempts ?? 3,
    });
    return job.id ?? data.eventId;
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}
