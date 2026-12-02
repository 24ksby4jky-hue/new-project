import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './config/env.js';
import { createRiskApp } from './app.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function main() {
  const env = loadEnv();
  const dataFile = env.dataFile || resolve(ROOT_DIR, 'data/risk.sqlite');
  if (!env.databaseUrl && dataFile !== ':memory:') {
    mkdirSync(dirname(dataFile), { recursive: true });
  }

  const { app, store } = await createRiskApp({
    databaseUrl: env.databaseUrl,
    redisUrl: env.redisUrl,
    asyncIngest: env.asyncIngest,
    gatewayHmacSecret: env.gatewayHmacSecret,
    failMode: env.failMode,
    decisionTimeoutMs: env.decisionTimeoutMs,
    modelUrl: env.modelUrl,
    modelApiKey: env.modelApiKey,
    modelTimeoutMs: env.modelTimeoutMs,
    file: dataFile,
    seed: env.seed,
    demo: env.demo,
    gatewayToken: env.gatewayToken,
    tokens: env.tokens,
    logLevel: env.logLevel,
    trustProxy: env.trustProxy,
    allowedOrigins: env.allowedOrigins
  });

  const address = await app.listen({ host: env.host, port: env.port });
  console.log(`鉴衡风控台 (${store.kind}) listening at ${address}`);

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Gracefully shutting down...');
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
