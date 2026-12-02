# Repository Guidelines

## Project Structure

- `src/main.ts`: Fastify HTTP server entrypoint and graceful shutdown.
- `src/app.ts`: Fastify 5 application factory, middleware (`helmet`, `cors`, `cookie`, `rate-limit`, `static`), auth guards, and `/api/*` routes.
- `src/config/env.ts`: Zod-validated environment configuration.
- `src/engine/`: Strongly typed domain logic (`policy.ts`, `engine.ts`, `scenarios.ts`).
- `src/db/`: PostgreSQL Drizzle schema (`schema.ts`), async `RiskStore` interface (`store.ts`), production PostgreSQL adapter (`pg-store.ts`), local/test SQLite adapter (`sqlite-store.ts`), and migration runner (`migrate.ts`).
- `src/service/risk-service.ts`: Core async risk decisioning, case workflow, metrics, and audit orchestration.
- `src/infra/metrics.ts`: Prometheus metrics registry (`/metrics`).
- `public/`: Frontend workbench static assets served by Fastify.
- `tests/`: Vitest integration and unit test suite (`tests/risk.test.ts`).
- `scripts/`: Dataset generator (`build-dataset.ts`) and end-to-end HTTP demo (`demo.ts`).

## Build and Local Development

Requires Node.js >= 24. Copy `.env.example` to `.env` as needed.

```sh
npm install
npm run typecheck   # TypeScript strict type checking
npm run build       # Compile TypeScript to dist/
npm run dev         # Start dev server with tsx watch
npm start           # Run compiled dist/main.js
npm test            # Run Vitest test suite
npm run demo        # Run end-to-end HTTP demo flow
npm run db:migrate  # Initialize PostgreSQL schema and triggers (requires DATABASE_URL)
```

For local PostgreSQL 16 + Redis 7 + App containers:

```sh
docker compose up -d
```

## Coding Style and Testing

- TypeScript strict mode (`strict: true`, `noUncheckedIndexedAccess: true`) with ESM (`NodeNext` module resolution; use `.js` extensions on relative imports).
- Use Vitest (`npm test`, or `npx vitest run tests/risk.test.ts` for a single file). Add regression tests for any bug fix or new API behavior.
- Review changes with `git status --short` and `git diff --check` before committing.

## Commits and Pull Requests

Use a short, descriptive commit subject such as `Migrate backend to TypeScript, Fastify 5, and PostgreSQL`. Keep each pull request focused and document how it was verified.
