import { Redis, type RedisOptions } from 'ioredis';

export interface RedisPipelineLike {
  zadd(key: string, score: number, member: string): this;
  zremrangebyscore(key: string, min: number | string, max: number | string): this;
  zrangebyscore(key: string, min: number | string, max: number | string): this;
  expire(key: string, seconds: number): this;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

export interface RedisLike {
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, secondsToken: 'EX', seconds: number): Promise<string | null>;
  del(...keys: string[]): Promise<number>;
  publish(channel: string, message: string): Promise<number>;
  pipeline(): RedisPipelineLike;
  duplicate?(): Redis;
  quit(): Promise<string>;
}

export function createRedisClient(url: string, options: RedisOptions = {}): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
    ...options
  });
}
