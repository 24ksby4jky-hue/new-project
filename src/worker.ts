import { Queue, Worker } from 'bullmq';
import { loadEnv } from './config/env.js';
import { PgRiskStore } from './db/pg-store.js';
import { SqliteRiskStore } from './db/sqlite-store.js';
import { createRedisClient } from './infra/redis.js';
import {
  ARCHIVE_QUEUE_NAME,
  INGEST_QUEUE_NAME,
  type IngestPersistJob
} from './infra/queue.js';
import { createRiskService } from './service/risk-service.js';

async function main() {
  const env = loadEnv();
  if (!env.redisUrl) {
    console.error('REDIS_URL is required to run the BullMQ worker process.');
    process.exit(1);
  }

  const store = env.databaseUrl
    ? new PgRiskStore(env.databaseUrl)
    : new SqliteRiskStore(env.dataFile || 'data/risk.sqlite');
  await store.init();

  const connection = createRedisClient(env.redisUrl);
  const service = createRiskService(store);

  const ingestWorker = new Worker<IngestPersistJob>(
    INGEST_QUEUE_NAME,
    async job => {
      await service.persistEvaluatedEvent(job.data.event, job.data.result, job.data.actor);
    },
    {
      connection,
      concurrency: 10
    }
  );

  ingestWorker.on('failed', (job, err) => {
    console.error(`[worker] ingest job ${job?.id ?? 'unknown'} failed:`, err);
  });

  const archiveQueue = new Queue(ARCHIVE_QUEUE_NAME, { connection });
  await archiveQueue.upsertJobScheduler(
    'evidence-archiver',
    { every: 5_000 },
    { name: 'archive-evidence' }
  );

  const archiveWorker = new Worker(
    ARCHIVE_QUEUE_NAME,
    async () => {
      const archived = await service.archiveEvidence();
      return { archived };
    },
    {
      connection,
      concurrency: 1
    }
  );

  archiveWorker.on('failed', (job, err) => {
    console.error(`[worker] archive job ${job?.id ?? 'unknown'} failed:`, err);
  });

  console.log(`鉴衡风控台 Worker (${store.kind}) started. Queues: ${INGEST_QUEUE_NAME}, ${ARCHIVE_QUEUE_NAME}`);

  const shutdown = async (signal: string) => {
    console.log(`[worker] received ${signal}, draining jobs...`);
    await Promise.all([ingestWorker.close(), archiveWorker.close(), archiveQueue.close()]);
    await connection.quit();
    await store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
