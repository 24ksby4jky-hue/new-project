import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check, RequestError } from './engine.js';
import { createService } from './service.js';
import { openStore } from './store.js';

const roles = {
  reviewer: { role: 'reviewer', name: '林晓', label: '风控审核员' },
  strategist: { role: 'strategist', name: '陈策', label: '风控策略师' },
  admin: { role: 'admin', name: '周宁', label: '系统管理员' }
};
const HOUR_MS = 3_600_000;
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/dashboard.js', ['dashboard.js', 'text/javascript; charset=utf-8']],
  ['/ui.js', ['ui.js', 'text/javascript; charset=utf-8']],
  ['/workbench.js', ['workbench.js', 'text/javascript; charset=utf-8']],
  ['/strategy.js', ['strategy.js', 'text/javascript; charset=utf-8']],
  ['/simulation.js', ['simulation.js', 'text/javascript; charset=utf-8']]
]);
const secureEqual = (actual, expected) => {
  if (typeof actual !== 'string' || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

async function readBody(request) {
  check(request.headers['content-type']?.split(';')[0].trim() === 'application/json', '请使用 application/json', 415);
  if (request.headers.origin) check(request.headers.origin === 'http://' + request.headers.host, '来源无效', 403);
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= 256_000) chunks.push(chunk);
  }
  check(size <= 256_000, '请求体过大', 413);
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new RequestError(400, '请求体不是有效的 JSON'); }
  check(body && typeof body === 'object' && !Array.isArray(body), '请求必须为 JSON 对象');
  return body;
}

export function createRiskServer({
  file = ':memory:', seed = true, demo = true, gatewayToken = 'demo-ingest-token', tokens = {}
} = {}) {
  if (!demo) {
    const secrets = [gatewayToken, ...Object.keys(roles).map(role => tokens[role])];
    if (secrets.some(secret => !secret || secret.length < 20) || new Set(secrets).size !== secrets.length) {
      throw new Error('RISK_DEMO=0 requires four different tokens of at least 20 characters.');
    }
  }
  const store = openStore(file);
  const service = createService(store);
  if (seed) service.seed();
  const sessions = new Map();
  const telemetry = [];
  const startedAt = new Date().toISOString();

  function getSession(request) {
    const cookie = /(?:^|;\s*)risk_session=([a-z0-9-]+)/i.exec(request.headers.cookie ?? '')?.[1];
    const session = sessions.get(cookie);
    if (session?.expires > Date.now()) return session.actor;
    sessions.delete(cookie);
    return null;
  }

  function setSession(request, response, actor) {
    const previous = /(?:^|;\s*)risk_session=([a-z0-9-]+)/i.exec(request.headers.cookie ?? '')?.[1];
    sessions.delete(previous);
    for (const [id, session] of sessions) if (session.expires <= Date.now()) sessions.delete(id);
    const id = randomUUID();
    sessions.set(id, { actor, expires: Date.now() + 8 * HOUR_MS });
    response.setHeader('Set-Cookie', 'risk_session=' + id + '; Path=/; Max-Age=28800; HttpOnly; SameSite=Strict');
    return actor;
  }

  function health() {
    const lastMinute = telemetry.filter(item => item.at >= Date.now() - 60_000);
    const timings = lastMinute.map(item => item.elapsed).sort((a, b) => a - b);
    return {
      status: 'ok', startedAt, ingestPerMin: lastMinute.length,
      gateway5xx: lastMinute.filter(item => item.status >= 500).length,
      p95Ms: Math.round((timings[Math.max(0, Math.ceil(timings.length * 0.95) - 1)] ?? 0) * 10) / 10,
      ingestionEnabled: service.config().ingestionEnabled
    };
  }

  function enforce(actor, ...permitted) {
    check(actor && (!permitted.length || permitted.includes(actor.role)), actor ? '当前角色无此权限' : '请先登录', actor ? 403 : 401);
  }

  async function handle(request, response, url) {
    const path = url.pathname;
    const method = request.method;
    const body = () => readBody(request);
    let actor = getSession(request);
    if (path === '/api/health' && method === 'GET') return { status: 'ok' };
    if (path === '/api/session' && method === 'GET') {
      if (!actor && demo) actor = setSession(request, response, roles.reviewer);
      return { actor, demo, roles: Object.values(roles).map(({ role, label }) => ({ role, label })) };
    }
    if (path === '/api/session' && method === 'POST') {
      const input = await body();
      check(typeof input.role === 'string' && Object.hasOwn(roles, input.role)
        && (demo || secureEqual(input.token, tokens[input.role])), '角色或访问口令无效', 401);
      return { actor: setSession(request, response, roles[input.role]) };
    }
    if (path === '/api/events' && method === 'POST') {
      check(secureEqual(request.headers.authorization, 'Bearer ' + gatewayToken), '事件网关凭证无效', 401);
      const started = performance.now();
      let status = 200;
      try {
        return service.ingest(await body());
      } catch (error) {
        status = error.status ?? 500;
        throw error;
      } finally {
        telemetry.push({ at: Date.now(), elapsed: performance.now() - started, status });
        if (telemetry.length > 5000) telemetry.shift();
      }
    }
    enforce(actor);
    if (path === '/api/metadata' && method === 'GET') return service.metadata();
    if (path === '/api/dashboard' && method === 'GET') return service.metrics(url.searchParams.get('range'));
    if (path === '/api/cases' && method === 'GET') {
      enforce(actor, 'reviewer');
      return service.queryCases(url.searchParams);
    }
    const caseRoute = /^\/api\/cases\/([A-Z0-9-]+)$/.exec(path);
    if (caseRoute) {
      enforce(actor, 'reviewer');
      if (method === 'GET') return service.detail(caseRoute[1]);
      if (method === 'POST') return service.transition(caseRoute[1], await body(), actor);
    }
    if (path === '/api/rules') {
      enforce(actor, 'strategist');
      if (method === 'GET') return service.rules();
      if (method === 'POST') return service.saveRule(await body(), actor);
    }
    const ruleRoute = /^\/api\/rules\/([a-zA-Z0-9_-]+)$/.exec(path);
    if (ruleRoute) {
      enforce(actor, 'strategist');
      if (method === 'PUT') return service.saveRule(await body(), actor, ruleRoute[1]);
      if (method === 'DELETE') return service.removeRule(ruleRoute[1], actor);
    }
    if (path === '/api/watchlist') {
      enforce(actor, 'strategist');
      if (method === 'GET') return service.lists();
      if (method === 'POST') return service.addLists((await body()).entries, actor);
    }
    const listRoute = /^\/api\/watchlist\/(\d+)$/.exec(path);
    if (listRoute && method === 'DELETE') {
      enforce(actor, 'strategist');
      return service.removeList(Number(listRoute[1]), actor);
    }
    if (path === '/api/policy') {
      enforce(actor, 'strategist');
      if (method === 'GET') return service.config();
      if (method === 'PUT') return service.settings(await body(), actor, 'policy');
    }
    if (path === '/api/simulation/templates' && method === 'GET') {
      enforce(actor, 'reviewer', 'strategist');
      return service.templates();
    }
    if (path === '/api/simulation' && method === 'POST') {
      enforce(actor, 'reviewer', 'strategist');
      return service.simulate(await body());
    }
    if (path === '/api/backtest' && method === 'POST') {
      enforce(actor, 'strategist');
      return service.backtest();
    }
    if (path === '/api/demo/replay' && method === 'POST' && demo) {
      enforce(actor, 'reviewer', 'strategist');
      return service.replay((await body()).scenario, actor);
    }
    if (path === '/api/admin' && method === 'GET') {
      enforce(actor, 'admin');
      return health();
    }
    if (path === '/api/admin' && method === 'PUT') {
      enforce(actor, 'admin');
      return service.settings(await body(), actor, 'system');
    }
    if (path === '/api/audit' && method === 'GET') {
      enforce(actor, 'admin');
      const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
      return service.auditLog(before);
    }
    throw new RequestError(404, '接口不存在');
  }

  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      check(/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(request.headers.host ?? ''), '仅支持本地服务地址', 400);
      const url = new URL(request.url, 'http://localhost');
      const asset = staticFiles.get(url.pathname);
      if (asset && ['GET', 'HEAD'].includes(request.method)) {
        const data = readFileSync(new URL('../public/' + asset[0], import.meta.url));
        response.writeHead(200, { 'Content-Type': asset[1], 'Content-Length': data.length });
        response.end(request.method === 'HEAD' ? undefined : data);
        return;
      }
      const result = await handle(request, response, url);
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (!(error instanceof RequestError)) console.error(error);
      response.writeHead(error.status ?? 500, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: error.status ? error.message : '服务处理失败' }));
    }
  });
  const archiveTimer = setInterval(() => {
    try { service.archiveEvidence(); }
    catch (error) { console.error('证据归档失败，将自动重试', error); }
  }, 1000);
  archiveTimer.unref();
  server.on('close', () => {
    clearInterval(archiveTimer);
    store.db.close();
  });
  return { server, service, store };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const demo = process.env.RISK_DEMO !== '0';
  const file = process.env.RISK_DATA_FILE || fileURLToPath(new URL('../data/risk.sqlite', import.meta.url));
  const port = Number(process.env.RISK_PORT || 3000);
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const { server } = createRiskServer({
    file, seed: demo && process.env.RISK_SEED !== '0', demo,
    gatewayToken: process.env.RISK_GATEWAY_TOKEN ?? (demo ? 'demo-ingest-token' : ''),
    tokens: { reviewer: process.env.RISK_REVIEWER_TOKEN, strategist: process.env.RISK_STRATEGIST_TOKEN, admin: process.env.RISK_ADMIN_TOKEN }
  });
  server.listen(port, '127.0.0.1', () => console.log('鉴衡风控台 http://127.0.0.1:' + server.address().port));
}
