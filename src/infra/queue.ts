import { Queue, type ConnectionOptions } from 'bullmq';
import type { Actor, EventResult, RiskEvent } from '../engine/policy.js';

export const INGEST_QUEUE_NAME = 'risk-ingest';
export const ARCHIVE_QUEUE_NAME = 'risk-archive';

export interface IngestPersistJob {
  event: RiskEvent;
  result: EventResult;
  actor: Actor;
}

export interface IngestQueue {
  enqueuePersist(job: IngestPersistJob): Promise<void>;
  close(): Promise<void>;
}

export class BullIngestQueue implements IngestQueue {
  private readonly queue: Queue<IngestPersistJob>;

  constructor(connection: ConnectionOptions) {
    this.queue = new Queue<IngestPersistJob>(INGEST_QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 500 },
        removeOnComplete: 1000,
        removeOnFail: 5000
      }
    });
  }

  async enqueuePersist(job: IngestPersistJob): Promise<void> {
    await this.queue.add('persist-event', job, {
      jobId: `evt-${job.event.id}`
    });
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}
