import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { check, normalizeEvent, RequestError } from './engine/engine.js';
import type { Actor, ModelArtifact, Role } from './engine/policy.js';
import {
  HttpModelProvider,
  LocalLogisticModelProvider,
  type ModelProvider
} from './engine/model-provider.js';
import type { RiskStore } from './db/store.js';
import { SqliteRiskStore } from './db/sqlite-store.js';
import { PgRiskStore } from './db/pg-store.js';
import { createRiskService, type RiskService } from './service/risk-service.js';
import { createRiskMetrics } from './infra/metrics.js';
import { createRedisClient, type RedisLike } from './infra/redis.js';
import { PolicyCache } from './infra/policy-cache.js';
import { RedisFeatureStore, type FeatureStore } from './features/feature-store.js';
import { BullIngestQueue, type IngestQueue } from './infra/queue.js';
import {
  MemorySessionStore,
  RedisSessionStore,
  type SessionStore
} from './infra/auth.js';
import { WebhookDispatcher } from './infra/webhook.js';
import {
  buildDegradedResult,
  verifyHmacSignature,
  withTimeout,
  type FailMode
} from './infra/gateway-security.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawJsonBody?: string;
  }
}

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SESSION_TTL_SECONDS = 8 * 3600;
const defaultModelArtifact = JSON.parse(
  readFileSync(resolve(ROOT_DIR, 'data/model.json'), 'utf8')
) as ModelArtifact;

const ROLES: Record<Role, Required<Actor>> = {
  reviewer: { role: 'reviewer', name: '林晓', label: '风控审核员' },
  strategist: { role: 'strategist', name: '陈策', label: '风控策略师' },
  admin: { role: 'admin', name: '周宁', label: '系统管理员' }
};

const secureEqual = (actual: unknown, expected?: string): boolean => {
  if (typeof actual !== 'string' || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export interface CreateRiskAppOptions {
  store?: RiskStore;
  databaseUrl?: string;
  redisUrl?: string;
  redis?: RedisLike;
  featureStore?: FeatureStore;
  policyCache?: PolicyCache;
  ingestQueue?: IngestQueue;
  sessionStore?: SessionStore;
  modelProvider?: ModelProvider;
  webhookDispatcher?: WebhookDispatcher;
  modelUrl?: string;
  modelApiKey?: string;
  modelTimeoutMs?: number;
  asyncIngest?: boolean;
  gatewayHmacSecret?: string;
  failMode?: FailMode;
  decisionTimeoutMs?: number;
  file?: string;
  seed?: boolean;
  demo?: boolean;
  gatewayToken?: string;
  tokens?: Partial<Record<Role, string>>;
  logLevel?: string;
  trustProxy?: boolean;
  allowedOrigins?: string[];
  enableArchiveTimer?: boolean;
}

export interface RiskAppBundle {
  app: FastifyInstance;
  service: RiskService;
  store: RiskStore;
  policyCache: PolicyCache;
}

export async function createRiskApp(options: CreateRiskAppOptions = {}): Promise<RiskAppBundle> {
  const {
    databaseUrl,
    redisUrl,
    asyncIngest = false,
    gatewayHmacSecret,
    failMode = 'off',
    decisionTimeoutMs = 1500,
    file = ':memory:',
    seed = true,
    demo = true,
    gatewayToken = 'demo-ingest-token',
    tokens = {},
    logLevel = 'silent',
    trustProxy = false,
    allowedOrigins = [],
    enableArchiveTimer = true
  } = options;

  if (!demo) {
    const secrets = [gatewayToken, ...(Object.keys(ROLES) as Role[]).map(role => tokens[role])];
    if (secrets.some(secret => !secret || secret.length < 20) || new Set(secrets).size !== secrets.length) {
      throw new Error('RISK_DEMO=0 requires four different tokens of at least 20 characters.');
    }
  }

  const store: RiskStore =
    options.store ?? (databaseUrl ? new PgRiskStore(databaseUrl) : new SqliteRiskStore(file));
  await store.init();

  const ownedRedis = !options.redis && redisUrl ? createRedisClient(redisUrl) : undefined;
  const redis: RedisLike | undefined = options.redis ?? ownedRedis;

  const policyCache = options.policyCache ?? new PolicyCache(store, { redis });
  await policyCache.start();

  const featureStore: FeatureStore | undefined =
    options.featureStore ?? (redis ? new RedisFeatureStore(redis, store) : undefined);

  const ownedQueue =
    !options.ingestQueue && asyncIngest && ownedRedis ? new BullIngestQueue(ownedRedis) : undefined;
  const ingestQueue: IngestQueue | undefined = options.ingestQueue ?? ownedQueue;

  const sessionStore: SessionStore =
    options.sessionStore ?? (redis ? new RedisSessionStore(redis) : new MemorySessionStore());

  const localModel = new LocalLogisticModelProvider(defaultModelArtifact);
  const modelProvider: ModelProvider =
    options.modelProvider ??
    (options.modelUrl
      ? new HttpModelProvider(options.modelUrl, localModel, {
          apiKey: options.modelApiKey,
          timeoutMs: options.modelTimeoutMs
        })
      : localModel);

  const webhookDispatcher = options.webhookDispatcher ?? new WebhookDispatcher(store);

  const service = createRiskService(store, {
    featureStore,
    policyCache,
    ingestQueue,
    redis,
    modelProvider,
    webhookDispatcher
  });
  if (seed) await service.seed();

  const metrics = createRiskMetrics();
  const telemetry: Array<{ at: number; elapsed: number; status: number }> = [];
  const startedAt = new Date().toISOString();

  const app = Fastify({
    logger: logLevel === 'silent' ? false : { level: logLevel },
    trustProxy,
    bodyLimit: 256_000
  });

  // Preserve raw JSON body string for HMAC-SHA256 verification on gateway endpoints
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    request.rawJsonBody = raw;
    try {
      done(null, JSON.parse(raw));
    } catch {
      done(new RequestError(400, '请求体不是有效的 JSON'));
    }
  });

  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"]
      }
    }
  });

  if (allowedOrigins.length > 0) {
    await app.register(cors, {
      origin: allowedOrigins,
      credentials: true
    });
  }

  await app.register(rateLimit, {
    global: false
  });

  await app.register(fastifyStatic, {
    root: resolve(ROOT_DIR, 'public'),
    prefix: '/',
    index: ['index.html'],
    setHeaders: res => {
      res.setHeader('Cache-Control', 'no-store');
    }
  });

  app.addHook('preValidation', async request => {
    if (!request.url.startsWith('/api/')) return;
    if (!['POST', 'PUT', 'PATCH'].includes(request.method)) return;
    if (request.url === '/api/auth/logout') return;
    const contentType = request.headers['content-type']?.split(';')[0]?.trim();
    check(contentType === 'application/json', '请使用 application/json', 415);
    check(
      request.body && typeof request.body === 'object' && !Array.isArray(request.body),
      '请求必须为 JSON 对象',
      400
    );
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof RequestError) {
      return reply.status(error.status).send({ error: error.message });
    }
    const fastifyErr = error as { statusCode?: number; code?: string; message?: string };
    if (fastifyErr.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.status(413).send({ error: '请求体过大' });
    }
    if (fastifyErr.code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
      return reply.status(400).send({ error: '请求体不是有效的 JSON' });
    }
    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply.status(fastifyErr.statusCode).send({ error: fastifyErr.message ?? '请求无效' });
    }
    app.log.error(error);
    return reply.status(500).send({ error: '服务处理失败' });
  });

  async function getSession(request: FastifyRequest): Promise<Required<Actor> | null> {
    const id = request.cookies.risk_session;
    if (!id) return null;
    return sessionStore.get(id);
  }

  async function setSession(
    request: FastifyRequest,
    reply: FastifyReply,
    actor: Required<Actor>
  ): Promise<Required<Actor>> {
    const previous = request.cookies.risk_session;
    if (previous) await sessionStore.delete(previous);
    const id = randomUUID();
    await sessionStore.set(id, actor, SESSION_TTL_SECONDS);
    reply.setCookie('risk_session', id, {
      path: '/',
      maxAge: SESSION_TTL_SECONDS,
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production' && trustProxy
    });
    return actor;
  }

  async function enforce(request: FastifyRequest, ...permitted: Role[]): Promise<Required<Actor>> {
    const actor = await getSession(request);
    check(
      actor && (!permitted.length || permitted.includes(actor.role as Role)),
      actor ? '当前角色无此权限' : '请先登录',
      actor ? 403 : 401
    );
    return actor;
  }

  async function healthSummary() {
    const lastMinute = telemetry.filter(item => item.at >= Date.now() - 60_000);
    const timings = lastMinute.map(item => item.elapsed).sort((a, b) => a - b);
    const config = await service.config();
    return {
      status: 'ok',
      startedAt,
      storage: store.kind,
      featureStore: featureStore?.kind ?? 'db',
      asyncIngest: Boolean(ingestQueue),
      failMode,
      ingestPerMin: lastMinute.length,
      gateway5xx: lastMinute.filter(item => item.status >= 500).length,
      p95Ms: Math.round((timings[Math.max(0, Math.ceil(timings.length * 0.95) - 1)] ?? 0) * 10) / 10,
      ingestionEnabled: config.ingestionEnabled
    };
  }

  // Health & Observability
  app.get('/api/health', async () => ({ status: 'ok', storage: store.kind }));
  app.get('/api/health/live', async () => ({ status: 'ok' }));
  app.get('/api/health/ready', async (_req, reply) => {
    const dbOk = await store.ping();
    const redisOk = redis ? await redis.ping().then(r => r === 'PONG').catch(() => false) : true;
    if (!dbOk || !redisOk) {
      return reply.status(503).send({ status: 'degraded', db: dbOk, redis: redisOk });
    }
    return { status: 'ok', db: true, redis: Boolean(redis), storage: store.kind };
  });

  app.get('/metrics', async (_req, reply) => {
    reply.header('Content-Type', metrics.registry.contentType);
    return metrics.registry.metrics();
  });

  // Session & Auth
  app.get('/api/session', async (request, reply) => {
    let actor = await getSession(request);
    if (!actor && demo) actor = await setSession(request, reply, ROLES.reviewer);
    return {
      actor,
      demo,
      roles: Object.values(ROLES).map(({ role, label }) => ({ role, label }))
    };
  });

  app.post('/api/session', async (request, reply) => {
    const input = request.body as Record<string, unknown>;
    check(
      typeof input.role === 'string' &&
        Object.hasOwn(ROLES, input.role) &&
        (demo || secureEqual(input.token, tokens[input.role as Role])),
      '角色或访问口令无效',
      401
    );
    return { actor: await setSession(request, reply, ROLES[input.role as Role]) };
  });

  app.post('/api/auth/login', async (request, reply) => {
    const input = request.body as Record<string, unknown>;
    check(typeof input.username === 'string' && typeof input.password === 'string', '请输入用户名和密码', 400);
    const user = await service.authenticateUser(input.username, input.password);
    const actor: Required<Actor> = {
      role: user.role,
      name: user.displayName,
      label: ROLES[user.role].label
    };
    return { actor: await setSession(request, reply, actor) };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const sid = request.cookies.risk_session;
    if (sid) await sessionStore.delete(sid);
    reply.clearCookie('risk_session', { path: '/' });
    return { ok: true };
  });

  // Event Ingestion Gateway
  app.post(
    '/api/events',
    {
      config: {
        rateLimit: {
          max: 2000,
          timeWindow: '1 minute'
        }
      }
    },
    async request => {
      check(secureEqual(request.headers.authorization, 'Bearer ' + gatewayToken), '事件网关凭证无效', 401);
      if (gatewayHmacSecret) {
        verifyHmacSignature({
          secret: gatewayHmacSecret,
          timestampHeader: request.headers['x-risk-timestamp'],
          signatureHeader: request.headers['x-risk-signature'],
          rawBody: request.rawJsonBody ?? JSON.stringify(request.body)
        });
      }

      const started = performance.now();
      let status = 200;
      try {
        const result = await withTimeout(
          service.ingest(request.body),
          decisionTimeoutMs,
          `决策超时 (${decisionTimeoutMs}ms)`
        );
        metrics.ingestTotal.inc({
          action: result.decision.action,
          level: result.decision.level,
          type: result.event.type
        });
        return result;
      } catch (error) {
        if (error instanceof RequestError) {
          status = error.status;
          throw error;
        }
        if (failMode !== 'off') {
          const normalized = normalizeEvent(request.body);
          const reason = error instanceof Error ? error.message : '内部异常';
          const degraded = buildDegradedResult(normalized, failMode, reason);
          metrics.ingestDegraded.inc({ mode: failMode });
          metrics.ingestTotal.inc({
            action: degraded.decision.action,
            level: degraded.decision.level,
            type: degraded.event.type
          });
          app.log.warn({ err: error, eventId: normalized.id, failMode }, 'Risk ingest degraded');
          return degraded;
        }
        status = 500;
        throw error;
      } finally {
        const elapsed = performance.now() - started;
        metrics.ingestDuration.observe({ status: String(status) }, elapsed / 1000);
        telemetry.push({ at: Date.now(), elapsed, status });
        if (telemetry.length > 5000) telemetry.shift();
      }
    }
  );

  // Metadata & Dashboard
  app.get('/api/metadata', async request => {
    await enforce(request);
    return service.metadata();
  });

  app.get('/api/dashboard', async request => {
    await enforce(request);
    const query = request.query as { range?: string };
    return service.metrics(query.range);
  });

  // Cases
  app.get('/api/cases', async request => {
    await enforce(request, 'reviewer');
    return service.queryCases(request.query as Record<string, string | undefined>);
  });

  app.get('/api/cases/:id', async request => {
    await enforce(request, 'reviewer');
    const { id } = request.params as { id: string };
    check(/^[A-Z0-9-]+$/.test(id), '案件编号无效', 404);
    return service.detail(id);
  });

  app.post('/api/cases/:id', async request => {
    const actor = await enforce(request, 'reviewer');
    const { id } = request.params as { id: string };
    check(/^[A-Z0-9-]+$/.test(id), '案件编号无效', 404);
    return service.transition(id, request.body as Record<string, unknown>, actor);
  });

  // Rules & Versioning
  app.get('/api/rules', async request => {
    await enforce(request, 'strategist');
    return service.rules();
  });

  app.post('/api/rules', async request => {
    const actor = await enforce(request, 'strategist');
    return service.saveRule(request.body, actor);
  });

  app.put('/api/rules/:code', async request => {
    const actor = await enforce(request, 'strategist');
    const { code } = request.params as { code: string };
    check(/^[a-zA-Z0-9_-]+$/.test(code), '规则编码无效', 404);
    return service.saveRule(request.body, actor, code);
  });

  app.delete('/api/rules/:code', async request => {
    const actor = await enforce(request, 'strategist');
    const { code } = request.params as { code: string };
    check(/^[a-zA-Z0-9_-]+$/.test(code), '规则编码无效', 404);
    return service.removeRule(code, actor);
  });

  app.get('/api/rules/:code/versions', async request => {
    await enforce(request, 'strategist');
    const { code } = request.params as { code: string };
    check(/^[a-zA-Z0-9_-]+$/.test(code), '规则编码无效', 404);
    return service.ruleVersions(code);
  });

  app.post('/api/rules/:code/rollback', async request => {
    const actor = await enforce(request, 'strategist');
    const { code } = request.params as { code: string };
    check(/^[a-zA-Z0-9_-]+$/.test(code), '规则编码无效', 404);
    const body = request.body as { version?: unknown };
    return service.rollbackRule(code, Number(body.version), actor);
  });

  // Watchlist
  app.get('/api/watchlist', async request => {
    await enforce(request, 'strategist');
    return service.lists();
  });

  app.post('/api/watchlist', async request => {
    const actor = await enforce(request, 'strategist');
    const body = request.body as { entries?: unknown };
    return service.addLists(body.entries, actor);
  });

  app.delete('/api/watchlist/:id', async request => {
    const actor = await enforce(request, 'strategist');
    const { id } = request.params as { id: string };
    check(/^\d+$/.test(id), '名单编号无效', 404);
    return service.removeList(Number(id), actor);
  });

  // Policy
  app.get('/api/policy', async request => {
    await enforce(request, 'strategist');
    return service.config();
  });

  app.put('/api/policy', async request => {
    const actor = await enforce(request, 'strategist');
    return service.settings(request.body as Record<string, unknown>, actor, 'policy');
  });

  // Simulation, Backtest & Demo Replay
  app.get('/api/simulation/templates', async request => {
    await enforce(request, 'reviewer', 'strategist');
    return service.templates();
  });

  app.post('/api/simulation', async request => {
    await enforce(request, 'reviewer', 'strategist');
    return service.simulate(request.body as { event?: unknown; scenario?: string });
  });

  app.post('/api/backtest', async request => {
    await enforce(request, 'strategist');
    return service.backtest();
  });

  app.post('/api/backtest/history', async request => {
    await enforce(request, 'strategist');
    return service.backtestHistory(request.body as { from?: string; until?: string; limit?: number });
  });

  if (demo) {
    app.post('/api/demo/replay', async request => {
      const actor = await enforce(request, 'reviewer', 'strategist');
      const body = request.body as { scenario?: string };
      check(typeof body.scenario === 'string', '仿真场景不存在', 404);
      return service.replay(body.scenario, actor);
    });
  }

  // Admin, Users, Webhooks & Audit
  app.get('/api/admin', async request => {
    await enforce(request, 'admin');
    return healthSummary();
  });

  app.put('/api/admin', async request => {
    const actor = await enforce(request, 'admin');
    return service.settings(request.body as Record<string, unknown>, actor, 'system');
  });

  app.get('/api/admin/users', async request => {
    await enforce(request, 'admin');
    return service.listUsers();
  });

  app.post('/api/admin/users', async request => {
    const actor = await enforce(request, 'admin');
    return service.createUser(request.body as Record<string, unknown>, actor);
  });

  app.patch('/api/admin/users/:id', async request => {
    const actor = await enforce(request, 'admin');
    const { id } = request.params as { id: string };
    const body = request.body as { active?: unknown };
    return service.setUserActive(id, Boolean(body.active), actor);
  });

  app.get('/api/webhooks', async request => {
    await enforce(request, 'admin');
    return service.listWebhooks();
  });

  app.post('/api/webhooks', async request => {
    const actor = await enforce(request, 'admin');
    return service.createWebhook(request.body as Record<string, unknown>, actor);
  });

  app.delete('/api/webhooks/:id', async request => {
    const actor = await enforce(request, 'admin');
    const { id } = request.params as { id: string };
    return service.removeWebhook(id, actor);
  });

  app.get('/api/webhooks/deliveries', async request => {
    await enforce(request, 'admin');
    const query = request.query as { limit?: string };
    return service.listWebhookDeliveries(Number(query.limit) || 50);
  });

  app.get('/api/audit', async request => {
    await enforce(request, 'admin');
    const query = request.query as { before?: string };
    const before = Number(query.before) || Number.MAX_SAFE_INTEGER;
    return service.auditLog(before);
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.status(404).send({ error: '接口不存在' });
    }
    return reply.status(404).send('Not Found');
  });

  let archiveTimer: NodeJS.Timeout | null = null;
  if (enableArchiveTimer && !asyncIngest) {
    archiveTimer = setInterval(() => {
      service.archiveEvidence().catch(error => {
        app.log.error(error, '证据归档失败，将自动重试');
      });
    }, 1000);
    archiveTimer.unref();
  }

  app.addHook('onClose', async () => {
    if (archiveTimer) clearInterval(archiveTimer);
    await policyCache.close();
    if (ownedQueue) await ownedQueue.close();
    if (ownedRedis) await ownedRedis.quit().catch(() => undefined);
    await store.close();
  });

  return { app, service, store, policyCache };
}
