import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRiskServer } from '../src/server.js';

const { server } = createRiskServer({ seed: false });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
let cookie = '';
async function call(path, data) {
  const response = await fetch(base + path, {
    method: data ? 'POST' : 'GET', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined
  });
  cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
  const body = await response.json();
  assert.equal(response.status, 200, body.error);
  return body;
}

try {
  await call('/api/session', { role: 'reviewer' });
  const template = (await call('/api/simulation/templates')).find(item => item.id === 'coupon');
  const preview = await call('/api/simulation', { scenario: template.id, event: template.event });
  assert.equal(preview.decision.action, 'Reject');
  assert.equal((await call('/api/cases')).total, 0);
  console.log('1. 批量领券仿真：' + preview.decision.action + ' / ' + preview.decision.score + ' 分');
  const replay = await call('/api/demo/replay', { scenario: template.id });
  const path = '/api/cases/' + replay.result.caseId;
  const investigation = await call(path);
  const devices = investigation.neighbors.find(item => item.field === 'deviceId');
  assert.equal(devices.count, 5);
  console.log('2. 事件回放：接入 ' + replay.count + ' 条事件，案件 ' + investigation.id + ' 关联 ' + devices.count + ' 个同设备账号');
  await call(path, { action: 'claim' });
  const resolved = await call(path, { action: 'resolve', resolution: 'blacklist', reason: '确认同设备多账号领券聚集', blockDevice: true });
  assert.equal(resolved.businessState, 'coupon_denied');
  assert.deepEqual(resolved.actions.map(item => item.action), ['coupon_denied', 'blacklist', 'device_blocked']);
  console.log('3. 人工处置：拒绝领券、拉黑账号、封禁设备');
  await call('/api/session', { role: 'admin' });
  const audit = await call('/api/audit');
  assert.equal(audit.valid, true);
  assert.ok(audit.records.some(item => item.action === 'case.resolved' && item.target === resolved.id));
  console.log('4. 操作审计：校验 ' + audit.checked + ' 条记录，含本案处置流水');
} finally {
  server.close();
  await once(server, 'close');
}
