import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Actor } from '../engine/policy.js';
import type { RedisLike } from './redis.js';

const scrypt = promisify(scryptCb);
const KEY_LEN = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const derived = (await scrypt(password, salt, KEY_LEN)) as Buffer;
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const derived = (await scrypt(password, salt, expected.length)) as Buffer;
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

export interface SessionStore {
  get(sessionId: string): Promise<Required<Actor> | null>;
  set(sessionId: string, actor: Required<Actor>, ttlSeconds: number): Promise<void>;
  delete(sessionId: string): Promise<void>;
}

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, { actor: Required<Actor>; expiresAt: number }>();

  async get(sessionId: string): Promise<Required<Actor> | null> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.sessions.delete(sessionId);
      return null;
    }
    return entry.actor;
  }

  async set(sessionId: string, actor: Required<Actor>, ttlSeconds: number): Promise<void> {
    const now = Date.now();
    for (const [id, item] of this.sessions) {
      if (item.expiresAt <= now) this.sessions.delete(id);
    }
    this.sessions.set(sessionId, { actor, expiresAt: now + ttlSeconds * 1000 });
  }

  async delete(sessionId: string): Promise<void> {
    this.sessions.delete(sessionId);
  }
}

export class RedisSessionStore implements SessionStore {
  private readonly prefix: string;

  constructor(
    private readonly redis: RedisLike,
    prefix = 'risk:sess:'
  ) {
    this.prefix = prefix;
  }

  async get(sessionId: string): Promise<Required<Actor> | null> {
    const raw = await this.redis.get(this.prefix + sessionId);
    if (!raw) return null;
    return JSON.parse(raw) as Required<Actor>;
  }

  async set(sessionId: string, actor: Required<Actor>, ttlSeconds: number): Promise<void> {
    await this.redis.set(this.prefix + sessionId, JSON.stringify(actor), 'EX', ttlSeconds);
  }

  async delete(sessionId: string): Promise<void> {
    await this.redis.del(this.prefix + sessionId);
  }
}
