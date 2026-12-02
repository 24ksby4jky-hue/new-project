import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRiskServer } from '../src/server.js';
import { EVENT_TYPES, HOUR } from '../src/policy.js';

const reviewer = { role: 'reviewer', name: '测试审核员' };
const strategist = { role: 'strategist', name: '测试策略师' };

function fixture(overrides = {}) {
  return {
    id: 'test-event', type: 'order_create', userId: 'test-user',
    businessId: 'test-order', timestamp: new Date().toISOString(), amount: 150, ...overrides
  };
}

async function withServer(callback, settings = {}) {
  const { server, service, store } = createRiskServer({ seed: false, ...settings });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await callback(service, store, 'http://127.0.0.1:' + server.address().port); }
  finally {
    server.close();
    await once(server, 'close');
  }
}

test('five event types, timestamp validation and idempotent event ID', async () => {
  await withServer(async (service, _, base) => {
    const post = data => fetch(base + '/api/events', {
      method: 'POST', headers: { Authorization: 'Bearer demo-ingest-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(data)
    });
    for (const type of Object.keys(EVENT_TYPES)) {
      const raw = fixture({ id: type, type });
      const response = await post(raw);
      assert.equal(response.status, 200);
      const output = await response.json();
      assert.equal(output.event.type, type);
      assert.equal(output.decision.action, 'Pass');
      assert.ok(output.features.userEvents1h > 0);
      assert.deepEqual(await (await post(raw)).json(), output);
      assert.equal((await post({ ...raw, amount: 200 })).status, 409);
    }
    assert.equal((await post(fixture({ timestamp: '2025-02-25' }))).status, 400);
    assert.equal((await post(fixture({ timestamp: '2025-02-30T00:00:00Z' }))).status, 400);
    assert.equal((await post(fixture({ ip: 'invalid' }))).status, 400);
    assert.equal(service.metrics('24h').total, 5);
  });
});

test('event-time windows include boundary and exclude future or stale events', async () => {
  await withServer(service => {
    const time = Date.now() - HOUR / 10;
    for (const [id, offset] of [['stale', -HOUR - 1], ['boundary', -HOUR], ['future', 1000]]) {
      service.ingest(fixture({ id, businessId: id, deviceId: 'cluster', timestamp: new Date(time + offset).toISOString() }));
    }
    const result = service.ingest(fixture({ deviceId: 'cluster', timestamp: new Date(time).toISOString() }));
    assert.equal(result.features.deviceOrders1h, 2);
  });
});

test('replay, evidence snapshot, manual resolution, list priority and append-only audit', async () => {
  await withServer((service, store) => {
    assert.equal(service.backtest().matched, 5);
    const template = service.templates().find(item => item.id === 'refund');
    const simulation = service.simulate({ event: template.event, scenario: template.id });
    assert.equal(simulation.decision.action, 'Review');
    assert.equal(service.queryCases(new URLSearchParams()).total, 0);
    const { result } = service.replay('refund', reviewer);
    assert.equal(store.get('SELECT COUNT(*) AS count FROM evidence_pending').count, 3);
    assert.equal(service.archiveEvidence(), 3);
    assert.equal(store.get('SELECT COUNT(*) AS count FROM evidence_pending').count, 0);
    assert.deepEqual(service.ingest(result.event), result);
    const item = service.detail(result.caseId);
    assert.equal(item.businessState, 'risk_hold');
    assert.equal(item.neighbors.find(row => row.field === 'address').count, 2);
    assert.equal(item.priorFeatures.addressRefundUsers24h, 2);
    assert.equal(item.features.addressRefundUsers24h, 3);
    service.transition(item.id, { action: 'claim' }, reviewer);
    assert.throws(() => service.transition(item.id, { action: 'resolve', resolution: 'pass', reason: '其他人处置' }, { ...reviewer, name: '另一审核员' }), { status: 409 });
    const resolved = service.transition(item.id, { action: 'resolve', resolution: 'blacklist', reason: '核对证据后确认违规', blockDevice: true }, reviewer);
    assert.equal(resolved.state, 'resolved');
    assert.equal(resolved.businessState, 'refund_denied');
    service.transition(item.id, { action: 'archive' }, reviewer);
    assert.equal(service.detail(item.id).state, 'archived');
    service.addLists([{ kind: 'white', field: 'userId', value: item.event.userId }], strategist);
    assert.equal(service.ingest(fixture({ userId: item.event.userId })).decision.action, 'Reject');
    assert.throws(() => store.run("UPDATE audit SET payload='{}' WHERE sequence=1"), /append only/);
    assert.throws(() => store.run('DELETE FROM audit WHERE sequence=1'), /append only/);
    assert.equal(service.auditLog(999).valid, true);
  });
});

test('nested rule CRUD, threshold settings, Challenge and atomic list import', async () => {
  await withServer(service => {
    const rule = { code: 'T-1', name: '测试策略', scene: 'login', points: 62, enabled: true,
      condition: { mode: 'all', children: [
        { field: 'proxy', op: 'eq', value: true },
        { mode: 'any', children: [{ field: 'accountAgeDays', op: 'lte', value: 3 }, { field: 'userEvents1h', op: 'gte', value: 8 }] }
      ] } };
    service.saveRule(rule, strategist);
    service.settings({ reviewAt: 60, rejectAt: 80, challengeOnLogin: true }, strategist, 'policy');
    const event = fixture({ type: 'login', proxy: true, accountAgeDays: 1 });
    assert.equal(service.simulate({ event }).decision.action, 'Challenge');
    service.saveRule({ ...rule, enabled: false }, strategist, rule.code);
    assert.equal(service.simulate({ event }).decision.action, 'Pass');
    service.removeRule(rule.code, strategist);
    assert.throws(() => service.addLists([
      { kind: 'gray', field: 'userId', value: 'first' }, { kind: 'black', field: 'ip', value: 'invalid' }
    ], strategist), { status: 400 });
    assert.equal(service.lists().length, 0);
  });
});

test('server restricts operational endpoints by role', async () => {
  await withServer(async (_, __, base) => {
    const login = async role => (await fetch(base + '/api/session', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role })
    })).headers.get('set-cookie').split(';')[0];
    const get = (path, cookie) => fetch(base + path, { headers: cookie ? { Cookie: cookie } : {} });
    assert.equal((await get('/api/cases')).status, 401);
    assert.equal((await get('/api/rules', await login('reviewer'))).status, 403);
    assert.equal((await get('/api/cases', await login('strategist'))).status, 403);
    assert.equal((await get('/api/audit', await login('admin'))).status, 200);
  });
});

test('stored evidence survives restarts before and after background archiving', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'risk-test-'));
  const file = join(dir, 'test.sqlite');
  let record;
  try {
    await withServer(service => { record = service.replay('coupon', reviewer).result; }, { file });
    await withServer(service => {
      assert.equal(service.detail(record.caseId).features.deviceCouponUsers1h, 6);
      assert.equal(service.archiveEvidence(), 6);
    }, { file });
    await withServer(service => {
      assert.deepEqual(service.ingest(record.event), record);
      assert.equal(service.detail(record.caseId).features.deviceCouponUsers1h, 6);
      assert.equal(service.auditLog(999).valid, true);
    }, { file });
  } finally {
    rmSync(file, { force: true });
    rmSync(file + '-wal', { force: true });
    rmSync(file + '-shm', { force: true });
    rmdirSync(dir);
  }
});
