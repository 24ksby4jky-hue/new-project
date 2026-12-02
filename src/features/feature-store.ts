import { DAY, ENTITY_FIELDS, type EntityField, type RiskEvent } from '../engine/policy.js';
import type { RiskStore } from '../db/store.js';
import type { RedisLike } from '../infra/redis.js';

export interface FeatureStore {
  readonly kind: 'redis' | 'db';
  recordEvent(event: RiskEvent): Promise<void>;
  findHistory(event: RiskEvent, sinceTs: number, untilTs: number): Promise<RiskEvent[]>;
}

/**
 * Default database-backed feature history reader.
 */
export class DbFeatureStore implements FeatureStore {
  readonly kind = 'db' as const;

  constructor(private readonly store: RiskStore) {}

  async recordEvent(_event: RiskEvent): Promise<void> {
    // DB store persists events during insertEvent()
  }

  findHistory(event: RiskEvent, sinceTs: number, untilTs: number): Promise<RiskEvent[]> {
    return this.store.findHistoryEvents(event, sinceTs, untilTs);
  }
}

const WINDOW_TTL_SECONDS = 25 * 3600; // 24h window + 1h safety buffer

function entityKey(prefix: string, field: EntityField, value: string): string {
  return `${prefix}:win:${field}:${value}`;
}

/**
 * Redis ZSET sliding-window feature store.
 * Maintains a 24h rolling window per entity (userId, phone, ip, deviceId, address)
 * using pipelined ZADD / ZREMRANGEBYSCORE / ZRANGEBYSCORE, with automatic DB fallback on Redis error.
 */
export class RedisFeatureStore implements FeatureStore {
  readonly kind = 'redis' as const;
  private readonly prefix: string;

  constructor(
    private readonly redis: RedisLike,
    private readonly fallback: RiskStore,
    prefix = 'risk'
  ) {
    this.prefix = prefix;
  }

  async recordEvent(event: RiskEvent): Promise<void> {
    const ts = Date.parse(event.timestamp);
    const fields = ENTITY_FIELDS.filter(field => Boolean(event[field]));
    if (!fields.length) return;

    const payload = JSON.stringify(event);
    const pruneBefore = ts - DAY - 60_000;
    const pipe = this.redis.pipeline();
    for (const field of fields) {
      const key = entityKey(this.prefix, field, event[field]);
      pipe.zadd(key, ts, payload);
      pipe.zremrangebyscore(key, '-inf', pruneBefore);
      pipe.expire(key, WINDOW_TTL_SECONDS);
    }
    try {
      await pipe.exec();
    } catch {
      // Non-fatal: DB remains authoritative source of truth
    }
  }

  async findHistory(event: RiskEvent, sinceTs: number, untilTs: number): Promise<RiskEvent[]> {
    const fields = ENTITY_FIELDS.filter(field => Boolean(event[field]));
    if (!fields.length) return [];

    // Only serve recent 24h sliding windows from Redis; older historical queries hit DB directly
    if (sinceTs < Date.now() - DAY - 60_000) {
      return this.fallback.findHistoryEvents(event, sinceTs, untilTs);
    }

    try {
      const pipe = this.redis.pipeline();
      for (const field of fields) {
        pipe.zrangebyscore(entityKey(this.prefix, field, event[field]), sinceTs, untilTs);
      }
      const results = await pipe.exec();
      if (!results) {
        return this.fallback.findHistoryEvents(event, sinceTs, untilTs);
      }

      const byId = new Map<string, RiskEvent>();
      for (const [err, rows] of results) {
        if (err || !Array.isArray(rows)) {
          return this.fallback.findHistoryEvents(event, sinceTs, untilTs);
        }
        for (const raw of rows) {
          if (typeof raw !== 'string') continue;
          const parsed = JSON.parse(raw) as RiskEvent;
          if (!byId.has(parsed.id)) byId.set(parsed.id, parsed);
        }
      }
      return [...byId.values()];
    } catch {
      return this.fallback.findHistoryEvents(event, sinceTs, untilTs);
    }
  }
}
