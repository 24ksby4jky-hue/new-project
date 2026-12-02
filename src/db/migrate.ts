import { loadEnv } from '../config/env.js';
import { PgRiskStore } from './pg-store.js';

async function main() {
  const env = loadEnv();
  if (!env.databaseUrl) {
    console.error('DATABASE_URL is required to run PostgreSQL migrations.');
    process.exit(1);
  }
  const store = new PgRiskStore(env.databaseUrl);
  try {
    await store.init();
    console.log('PostgreSQL schema and triggers initialized successfully.');
  } finally {
    await store.close();
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
