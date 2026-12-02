import { describe, expect, it } from 'vitest';
import { createRiskApp } from '../src/app.js';
import { HOUR, type Actor } from '../src/engine/policy.js';
import { signGatewayPayload } from '../src/infra/gateway-security.js';
import { POLICY_INVALIDATE_CHANNEL } from '../src/infra/policy-cache.js';
import type { IngestPersistJob, IngestQueue } from '../src/infra/queue.js';
import type { RedisLike, RedisPipelineLike } from '../src/infra/redis.js';
import { RedisFeatureStore } from '../src/features/feature-store.js';

/**
 * Minimal in-memory Redis mock supporting KV, Pub/Sub publish tracking, and ZSET pipelines.
 */
class MockRedis implements RedisLike {
  readonly kv = new Map<string, string>();
  readonly zsets = new Map<string, Array<{ score: number; member: string }>>();
  readonly published: Array<{ channel: string; message: string }> = [];
  failNextPipeline = false;

  async ping(): Promise<string> {
    return 'PONG';
  }

  async get(key: string): Promise<string | null> {
    return this.kv.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<string | null> {
    this.kv.set(key, value);
    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const k of keys) if (this.kv.delete(k)) count++;
    return count;
  }

  async publish(channel: string, message: string): Promise<number> {
    this.published.push({ channel, message });
    return 1;
  }

  pipeline(): RedisPipelineLike {
    const ops: Array<() => unknown> = [];
    const self = this;
    const pipe: RedisPipelineLike = {
      zadd(key: string, score: number, member: string) {
        ops.push(() => {
          const list = self.zsets.get(key) ?? [];
          const filtered = list.filter(item => item.member !== member);
          filtered.push({ score, member });
          filtered.sort((a, b) => a.score - b.score);
          self.zsets.set(key, filtered);
          return 1;
        });
        return pipe;
      },
      zremrangebyscore(key: string, min: number | string, max: number | string) {
        ops.push(() => {
          const minN = min === '-inf' ? -Infinity : Number(min);
          const maxN = max === '+inf' ? Infinity : Number(max);
          const list = self.zsets.get(key) ?? [];
          self.zsets.set(
            key,
            list.filter(item => item.score < minN || item.score > maxN)
          );
          return 1;
        });
        return pipe;
      },
      zrangebyscore(key: string, min: number | string, max: number | string) {
        ops.push(() => {
          const minN = min === '-inf' ? -Infinity : Number(min);
          const maxN = max === '+inf' ? Infinity : Number(max);
          const list = self.zsets.get(key) ?? [];
          return list.filter(item => item.score >= minN && item.score <= maxN).map(i => i.member);
        });
        return pipe;
      },
      expire(_key: string, _seconds: number) {
        ops.push(() => 1);
        return pipe;
      },
      async exec() {
        if (self.failNextPipeline) {
          self.failNextPipeline = false;
          throw new Error('Redis connection reset');
        }
        return ops.map(fn => [null, fn()]);
      }
    };
    return pipe;
  }

  async quit(): Promise<string> {
    return 'OK';
  }
}

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'p2-evt-1',
    type: 'coupon_receive',
    userId: 'u-1',
    deviceId: 'dev-cluster',
    ip: '192.0.2.50',
    businessId: 'biz-1',
    timestamp: new Date().toISOString(),
    amount: 80,
    accountAgeDays: 1,
    proxy: true,
    ...overrides
  };
}

describe('Phase 2: Redis Features, PolicyCache, Async Queue & Gateway Security', () => {
  it('computes sliding-window features via Redis ZSETs and falls back to DB on Redis error', async () => {
    const redis = new MockRedis();
    const { app, service, store } = await createRiskApp({
      seed: false,
      enableArchiveTimer: false,
      redis
    });

    try {
      expect(service.metadata().featureStore).toBe('redis');
      const now = Date.now();
      for (let i = 1; i <= 4; i++) {
        const res = await service.ingest(
          fixture({
            id: `c-${i}`,
            userId: `user-${i}`,
            businessId: `biz-${i}`,
            timestamp: new Date(now - (4 - i) * 1000).toISOString()
          })
        );
        expect(res.features.deviceCouponUsers1h).toBe(i);
        if (i === 4) {
          expect(res.decision.action).toBe('Reject');
        }
      }

      // Verify Redis error triggers seamless fallback to DB history
      redis.failNextPipeline = true;
      const featureStore = new RedisFeatureStore(redis, store);
      const probeEvent = (await service.ingest(fixture({ id: 'c-5', userId: 'user-5', businessId: 'biz-5' }))).event;
      const fallbackHistory = await featureStore.findHistory(probeEvent, now - HOUR, Date.now());
      expect(fallbackHistory.length).toBeGreaterThanOrEqual(4);
    } finally {
      await app.close();
    }
  });

  it('publishes PolicyCache invalidations to Redis on rule/watchlist/config mutations', async () => {
    const redis = new MockRedis();
    const strategist: Actor = { role: 'strategist', name: '陈策' };
    const { app, service } = await createRiskApp({
      seed: false,
      enableArchiveTimer: false,
      redis
    });

    try {
      await service.addLists([{ kind: 'black', field: 'userId', value: 'bad-user' }], strategist);
      await service.settings({ reviewAt: 55, rejectAt: 85, challengeOnLogin: true }, strategist, 'policy');

      expect(redis.published).toEqual([
        { channel: POLICY_INVALIDATE_CHANNEL, message: 'watchlist' },
        { channel: POLICY_INVALIDATE_CHANNEL, message: 'config' }
      ]);

      // Watchlist cache was invalidated so new entry takes effect immediately
      const res = await service.ingest(fixture({ id: 'blk-1', userId: 'bad-user', businessId: 'biz-blk' }));
      expect(res.decision.action).toBe('Reject');
      expect(res.decision.basis).toBe('list');
    } finally {
      await app.close();
    }
  });

  it('supports async fast-path ingestion with Redis idempotency and BullMQ worker persistence', async () => {
    const redis = new MockRedis();
    const jobs: IngestPersistJob[] = [];
    const mockQueue: IngestQueue = {
      async enqueuePersist(job) {
        jobs.push(job);
      },
      async close() {}
    };

    const { app, service, store } = await createRiskApp({
      seed: false,
      enableArchiveTimer: false,
      redis,
      ingestQueue: mockQueue
    });

    try {
      expect(service.metadata().asyncIngest).toBe(true);
      const payload = fixture({ id: 'async-1', userId: 'async-u1', businessId: 'async-biz-1' });
      const res = await service.ingest(payload);
      expect(res.decision.action).toBe('Pass');
      expect(jobs.length).toBe(1);

      // Not persisted to DB yet before worker runs
      expect(await store.getEventWithResult('async-1')).toBeNull();

      // Idempotent retry hits Redis cache without re-enqueueing
      const retry = await service.ingest(payload);
      expect(retry).toEqual(res);
      expect(jobs.length).toBe(1);

      // Conflicting payload with same ID returns 409 from Redis idempotency check
      await expect(service.ingest({ ...payload, amount: 999 })).rejects.toMatchObject({ status: 409 });

      // Worker consumes job and persists to DB idempotently
      await service.persistEvaluatedEvent(jobs[0]!.event, jobs[0]!.result, jobs[0]!.actor);
      expect(await store.getEventWithResult('async-1')).not.toBeNull();
    } finally {
      await app.close();
    }
  });

  it('enforces HMAC-SHA256 signature and anti-replay timestamp on POST /api/events', async () => {
    const secret = 'super-secret-gateway-hmac-key-2026';
    const { app } = await createRiskApp({
      seed: false,
      enableArchiveTimer: false,
      gatewayHmacSecret: secret
    });

    try {
      const payload = fixture({ id: 'hmac-1', businessId: 'hmac-biz-1' });
      const rawBody = JSON.stringify(payload);
      const nowSec = String(Math.floor(Date.now() / 1000));
      const validSig = signGatewayPayload(secret, nowSec, rawBody);

      // Missing signature -> 401
      const noSig = await app.inject({
        method: 'POST',
        url: '/api/events',
        headers: { authorization: 'Bearer demo-ingest-token', 'content-type': 'application/json' },
        payload: rawBody
      });
      expect(noSig.statusCode).toBe(401);

      // Expired timestamp (10 minutes ago) -> 401
      const staleSec = String(Math.floor((Date.now() - 10 * 60_000) / 1000));
      const staleSig = signGatewayPayload(secret, staleSec, rawBody);
      const expired = await app.inject({
        method: 'POST',
        url: '/api/events',
        headers: {
          authorization: 'Bearer demo-ingest-token',
          'content-type': 'application/json',
          'x-risk-timestamp': staleSec,
          'x-risk-signature': staleSig
        },
        payload: rawBody
      });
      expect(expired.statusCode).toBe(401);

      // Valid HMAC signature -> 200
      const ok = await app.inject({
        method: 'POST',
        url: '/api/events',
        headers: {
          authorization: 'Bearer demo-ingest-token',
          'content-type': 'application/json',
          'x-risk-timestamp': nowSec,
          'x-risk-signature': validSig
        },
        payload: rawBody
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().event.id).toBe('hmac-1');
    } finally {
      await app.close();
    }
  });

  it('supports fail-open and fail-closed degradation on internal fault without masking 4xx client errors', async () => {
    const failingQueue: IngestQueue = {
      async enqueuePersist() {
        throw new Error('Queue broker unreachable');
      },
      async close() {}
    };

    for (const mode of ['open', 'closed'] as const) {
      const { app } = await createRiskApp({
        seed: false,
        enableArchiveTimer: false,
        ingestQueue: failingQueue,
        failMode: mode
      });

      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/events',
          headers: { authorization: 'Bearer demo-ingest-token', 'content-type': 'application/json' },
          payload: fixture({ id: `deg-${mode}`, businessId: `deg-biz-${mode}` })
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.decision.action).toBe(mode === 'open' ? 'Pass' : 'Reject');
        expect(body.decision.reason).toContain(`fail-${mode}`);

        // Client 400 error should NOT be degraded
        const badReq = await app.inject({
          method: 'POST',
          url: '/api/events',
          headers: { authorization: 'Bearer demo-ingest-token', 'content-type': 'application/json' },
          payload: { id: 'bad', type: 'unknown_type' }
        });
        expect(badReq.statusCode).toBe(400);

        // Metrics should record degradation counter
        const metricsText = (await app.inject({ method: 'GET', url: '/metrics' })).body;
        expect(metricsText).toContain(`risk_ingest_degraded_total{mode="${mode}"} 1`);
      } finally {
        await app.close();
      }
    }
  });
});
