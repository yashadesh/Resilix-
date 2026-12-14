import 'dotenv/config';
import { closeDbPool, postgresEventRepository } from '../../../packages/db/src/index.ts';
import { createLogger, shutdownTelemetry } from '../../../packages/shared/src/index.ts';
import { BullMqIngestionProducer } from './queue.ts';
import { RedisSlidingWindowRateLimiter } from './rateLimiter.ts';
import { createRedisClient, RedisIdempotencyStore } from './redis.ts';
import { buildApiServer } from './server.ts';

async function main() {
  const logger = createLogger('resilix-api');
  const redisClient = createRedisClient();
  const idempotencyStore = new RedisIdempotencyStore(redisClient);
  const rateLimiter = new RedisSlidingWindowRateLimiter(redisClient);
  const queueProducer = new BullMqIngestionProducer();

  const server = buildApiServer({
    repository: postgresEventRepository,
    idempotencyStore,
    queueProducer,
    rateLimiter,
    logger,
  });

  const port = Number(process.env['API_PORT'] ?? 4000);
  const host = process.env['API_HOST'] ?? '0.0.0.0';

  const gracefulShutdown = async (signal: string) => {
    logger.info({ signal }, 'Received shutdown signal — draining RESILIX API server');
    try {
      await server.close();
      await queueProducer.close();
      await idempotencyStore.close();
      await closeDbPool();
      await shutdownTelemetry();
      logger.info('RESILIX API shutdown complete');
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, 'Error during RESILIX API graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));

  await server.listen({ port, host });
  logger.info({ port, host }, 'RESILIX Fastify API server listening');
}

main().catch((error) => {
  console.error('Fatal error starting RESILIX API server:', error);
  process.exit(1);
});
