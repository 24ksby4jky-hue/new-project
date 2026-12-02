import { z } from 'zod';
import type { FailMode } from '../infra/gateway-security.js';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  RISK_HOST: z.string().default('127.0.0.1'),
  RISK_PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: z
    .string()
    .optional()
    .transform(v => v === 'true' || v === '1'),
  ALLOWED_ORIGINS: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  RISK_DATA_FILE: z.string().optional(),
  REDIS_URL: z.string().optional(),
  RISK_ASYNC_INGEST: z
    .string()
    .optional()
    .transform(v => v === 'true' || v === '1'),
  RISK_GATEWAY_HMAC_SECRET: z.string().optional(),
  RISK_FAIL_MODE: z.enum(['off', 'open', 'closed']).default('off'),
  RISK_DECISION_TIMEOUT_MS: z.coerce.number().int().min(0).max(30000).default(1500),
  RISK_MODEL_URL: z.string().optional(),
  RISK_MODEL_API_KEY: z.string().optional(),
  RISK_MODEL_TIMEOUT_MS: z.coerce.number().int().min(10).max(10000).default(200),
  RISK_DEMO: z.string().optional(),
  RISK_SEED: z.string().optional(),
  RISK_GATEWAY_TOKEN: z.string().optional(),
  RISK_REVIEWER_TOKEN: z.string().optional(),
  RISK_STRATEGIST_TOKEN: z.string().optional(),
  RISK_ADMIN_TOKEN: z.string().optional()
});

export type EnvConfig = {
  nodeEnv: 'development' | 'production' | 'test';
  host: string;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  trustProxy: boolean;
  allowedOrigins: string[];
  databaseUrl?: string;
  dataFile?: string;
  redisUrl?: string;
  asyncIngest: boolean;
  gatewayHmacSecret?: string;
  failMode: FailMode;
  decisionTimeoutMs: number;
  modelUrl?: string;
  modelApiKey?: string;
  modelTimeoutMs: number;
  demo: boolean;
  seed: boolean;
  gatewayToken: string;
  tokens: {
    reviewer?: string;
    strategist?: string;
    admin?: string;
  };
};

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): EnvConfig {
  const parsed = envSchema.parse(raw);
  const demo = parsed.RISK_DEMO !== '0';
  const seed = demo && parsed.RISK_SEED !== '0';
  const allowedOrigins = (parsed.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  return {
    nodeEnv: parsed.NODE_ENV,
    host: parsed.RISK_HOST,
    port: parsed.RISK_PORT,
    logLevel: parsed.LOG_LEVEL,
    trustProxy: Boolean(parsed.TRUST_PROXY),
    allowedOrigins,
    databaseUrl: parsed.DATABASE_URL || undefined,
    dataFile: parsed.RISK_DATA_FILE || undefined,
    redisUrl: parsed.REDIS_URL || undefined,
    asyncIngest: Boolean(parsed.RISK_ASYNC_INGEST),
    gatewayHmacSecret: parsed.RISK_GATEWAY_HMAC_SECRET || undefined,
    failMode: parsed.RISK_FAIL_MODE,
    decisionTimeoutMs: parsed.RISK_DECISION_TIMEOUT_MS,
    modelUrl: parsed.RISK_MODEL_URL || undefined,
    modelApiKey: parsed.RISK_MODEL_API_KEY || undefined,
    modelTimeoutMs: parsed.RISK_MODEL_TIMEOUT_MS,
    demo,
    seed,
    gatewayToken: parsed.RISK_GATEWAY_TOKEN ?? (demo ? 'demo-ingest-token' : ''),
    tokens: {
      reviewer: parsed.RISK_REVIEWER_TOKEN || undefined,
      strategist: parsed.RISK_STRATEGIST_TOKEN || undefined,
      admin: parsed.RISK_ADMIN_TOKEN || undefined
    }
  };
}
