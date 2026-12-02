import type { Redis } from 'ioredis';
import type { RiskConfig, Rule, WatchlistEntry } from '../engine/policy.js';
import type { RiskStore } from '../db/store.js';
import type { RedisLike } from './redis.js';

export const POLICY_INVALIDATE_CHANNEL = 'risk:policy:invalidate';

export type PolicyCacheKey = 'rules' | 'config' | 'watchlist' | 'all';

export interface PolicyCacheOptions {
  ttlMs?: number;
  redis?: RedisLike;
}

/**
 * Multi-instance L1 in-memory cache with TTL and optional Redis Pub/Sub invalidation.
 * Eliminates repetitive DB reads for rules/config/watchlist on the hot ingest path.
 */
export class PolicyCache {
  private readonly ttlMs: number;
  private readonly redis?: RedisLike;
  private subscriber?: Redis;

  private rulesEntry: { value: Rule[]; expiresAt: number } | null = null;
  private configEntry: { value: RiskConfig; expiresAt: number } | null = null;
  private watchlistEntry: { value: WatchlistEntry[]; expiresAt: number } | null = null;

  constructor(
    private readonly store: RiskStore,
    options: PolicyCacheOptions = {}
  ) {
    this.ttlMs = options.ttlMs ?? 5_000;
    this.redis = options.redis;
  }

  async start(): Promise<void> {
    if (!this.redis?.duplicate) return;
    this.subscriber = this.redis.duplicate();
    await this.subscriber.subscribe(POLICY_INVALIDATE_CHANNEL);
    this.subscriber.on('message', (_channel, message) => {
      this.clearLocal((message as PolicyCacheKey) || 'all');
    });
  }

  async close(): Promise<void> {
    if (this.subscriber) {
      await this.subscriber.unsubscribe(POLICY_INVALIDATE_CHANNEL).catch(() => undefined);
      await this.subscriber.quit().catch(() => undefined);
      this.subscriber = undefined;
    }
  }

  clearLocal(key: PolicyCacheKey = 'all'): void {
    if (key === 'all' || key === 'rules') this.rulesEntry = null;
    if (key === 'all' || key === 'config') this.configEntry = null;
    if (key === 'all' || key === 'watchlist') this.watchlistEntry = null;
  }

  async invalidate(key: PolicyCacheKey = 'all'): Promise<void> {
    this.clearLocal(key);
    if (this.redis) {
      await this.redis.publish(POLICY_INVALIDATE_CHANNEL, key).catch(() => undefined);
    }
  }

  async getRules(db: RiskStore = this.store): Promise<Rule[]> {
    if (db !== this.store) return db.listRules();
    if (this.rulesEntry && this.rulesEntry.expiresAt > Date.now()) {
      return this.rulesEntry.value;
    }
    const value = await this.store.listRules();
    this.rulesEntry = { value, expiresAt: Date.now() + this.ttlMs };
    return value;
  }

  async getConfig(fallback: RiskConfig, db: RiskStore = this.store): Promise<RiskConfig> {
    if (db !== this.store) return (await db.getSetting<RiskConfig>('config')) ?? fallback;
    if (this.configEntry && this.configEntry.expiresAt > Date.now()) {
      return this.configEntry.value;
    }
    const value = (await this.store.getSetting<RiskConfig>('config')) ?? fallback;
    this.configEntry = { value, expiresAt: Date.now() + this.ttlMs };
    return value;
  }

  async getWatchlist(db: RiskStore = this.store): Promise<WatchlistEntry[]> {
    if (db !== this.store) return db.listWatchlist();
    if (this.watchlistEntry && this.watchlistEntry.expiresAt > Date.now()) {
      return this.watchlistEntry.value;
    }
    const value = await this.store.listWatchlist();
    this.watchlistEntry = { value, expiresAt: Date.now() + this.ttlMs };
    return value;
  }
}
