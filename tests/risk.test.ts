import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRiskApp, type CreateRiskAppOptions } from '../src/app.js';
import { EVENT_TYPES, HOUR, type Actor, type Rule } from '../src/engine/policy.js';
import { SqliteRiskStore } from '../src/db/sqlite-store.js';

const reviewer: Actor = { role: 'reviewer', name: '测试审核员' };
const strategist: Actor = { role: 'strategist', name: '测试策略师' };

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'test-event',
    type: 'order_create',
    userId: 'test-user',
    businessId: 'test-order',
    timestamp: new Date().toISOString(),
    amount: 150,
    ...overrides
  };
}

async function withApp(
  callback: (bundle: Awaited<ReturnType<typeof createRiskApp>>) => Promise<void>,
  options: CreateRiskAppOptions = {}
) {
  const bundle = await createRiskApp({
    seed: false,
    enableArchiveTimer: false,
    logLevel: 'silent',
    ...options
  });
  try {
    await callback(bundle);
  } finally {
    await bundle.app.close();
  }
}

describe('Risk Console Fastify + TypeScript Backend', () => {
  it('validates five event types, timestamps and enforces idempotent event ID', async () => {
    await withApp(async ({ app, service }) => {
      const post = (data: Record<string, unknown>) =>
        app.inject({
          method: 'POST',
          url: '/api/events',
          headers: {
            authorization: 'Bearer demo-ingest-token',
            'content-type': 'application/json'
          },
          payload: data
        });

      for (const type of Object.keys(EVENT_TYPES)) {
        const raw = fixture({ id: type, type });
        const response = await post(raw);
        expect(response.statusCode).toBe(200);
        const output = response.json();
        expect(output.event.type).toBe(type);
        expect(output.decision.action).toBe('Pass');
        expect(output.features.userEvents1h).toBeGreaterThan(0);

        const retry = await post(raw);
        expect(retry.statusCode).toBe(200);
        expect(retry.json()).toEqual(output);

        const conflict = await post({ ...raw, amount: 200 });
        expect(conflict.statusCode).toBe(409);
      }

      expect((await post(fixture({ timestamp: '2025-02-25' }))).statusCode).toBe(400);
      expect((await post(fixture({ timestamp: '2025-02-30T00:00:00Z' }))).statusCode).toBe(400);
      expect((await post(fixture({ ip: 'invalid' }))).statusCode).toBe(400);
      expect((await service.metrics('24h')).total).toBe(5);
    });
  });

  it('computes event-time windows accurately at boundaries and excludes future/stale events', async () => {
    await withApp(async ({ service }) => {
      const time = Date.now() - HOUR / 10;
      for (const [id, offset] of [
        ['stale', -HOUR - 1],
        ['boundary', -HOUR],
        ['future', 1000]
      ] as const) {
        await service.ingest(
          fixture({
            id,
            businessId: id,
            deviceId: 'cluster',
            timestamp: new Date(time + offset).toISOString()
          })
        );
      }
      const result = await service.ingest(
        fixture({ deviceId: 'cluster', timestamp: new Date(time).toISOString() })
      );
      expect(result.features.deviceOrders1h).toBe(2);
    });
  });

  it('supports replay, evidence archiving, manual resolution, list priority and append-only audit', async () => {
    await withApp(async ({ service, store }) => {
      expect((await service.backtest()).matched).toBe(5);

      const template = service.templates().find(item => item.id === 'refund')!;
      const simulation = await service.simulate({ event: template.event, scenario: template.id });
      expect(simulation.decision.action).toBe('Review');
      expect((await service.queryCases({})).total).toBe(0);

      const { result } = await service.replay('refund', reviewer);
      expect(await store.getPendingEvidenceCount()).toBe(3);
      expect(await service.archiveEvidence()).toBe(3);
      expect(await store.getPendingEvidenceCount()).toBe(0);

      expect(await service.ingest(result.event)).toEqual(result);

      const item = await service.detail(result.caseId!);
      expect(item.businessState).toBe('risk_hold');
      expect(item.neighbors.find(row => row.field === 'address')?.count).toBe(2);
      expect(item.priorFeatures.addressRefundUsers24h).toBe(2);
      expect(item.features.addressRefundUsers24h).toBe(3);

      await service.transition(item.id, { action: 'claim' }, reviewer);
      await expect(
        service.transition(
          item.id,
          { action: 'resolve', resolution: 'pass', reason: '其他人处置' },
          { ...reviewer, name: '另一审核员' }
        )
      ).rejects.toMatchObject({ status: 409 });

      const resolved = await service.transition(
        item.id,
        { action: 'resolve', resolution: 'blacklist', reason: '核对证据后确认违规', blockDevice: true },
        reviewer
      );
      expect(resolved.state).toBe('resolved');
      expect(resolved.businessState).toBe('refund_denied');

      await service.transition(item.id, { action: 'archive' }, reviewer);
      expect((await service.detail(item.id)).state).toBe('archived');

      await service.addLists([{ kind: 'white', field: 'userId', value: item.event.userId }], strategist);
      expect((await service.ingest(fixture({ userId: item.event.userId }))).decision.action).toBe('Reject');

      if (store instanceof SqliteRiskStore) {
        expect(() => store.db.prepare("UPDATE audit SET payload='{}' WHERE sequence=1").run()).toThrow(
          /append only/
        );
        expect(() => store.db.prepare('DELETE FROM audit WHERE sequence=1').run()).toThrow(/append only/);
      }
      expect((await service.auditLog(999)).valid).toBe(true);
    });
  });

  it('supports nested rule CRUD, threshold settings, Challenge and atomic list import', async () => {
    await withApp(async ({ service }) => {
      const rule: Rule = {
        code: 'T-1',
        name: '测试策略',
        scene: 'login',
        points: 62,
        enabled: true,
        condition: {
          mode: 'all',
          children: [
            { field: 'proxy', op: 'eq', value: true },
            {
              mode: 'any',
              children: [
                { field: 'accountAgeDays', op: 'lte', value: 3 },
                { field: 'userEvents1h', op: 'gte', value: 8 }
              ]
            }
          ]
        }
      };

      await service.saveRule(rule, strategist);
      await service.settings({ reviewAt: 60, rejectAt: 80, challengeOnLogin: true }, strategist, 'policy');

      const event = fixture({ type: 'login', proxy: true, accountAgeDays: 1 });
      expect((await service.simulate({ event })).decision.action).toBe('Challenge');

      await service.saveRule({ ...rule, enabled: false }, strategist, rule.code);
      expect((await service.simulate({ event })).decision.action).toBe('Pass');

      await service.removeRule(rule.code, strategist);

      await expect(
        service.addLists(
          [
            { kind: 'gray', field: 'userId', value: 'first' },
            { kind: 'black', field: 'ip', value: 'invalid' }
          ],
          strategist
        )
      ).rejects.toMatchObject({ status: 400 });
      expect((await service.lists()).length).toBe(0);
    });
  });

  it('restricts operational endpoints by role and exposes health/metrics probes', async () => {
    await withApp(async ({ app }) => {
      const login = async (role: string) => {
        const res = await app.inject({
          method: 'POST',
          url: '/api/session',
          headers: { 'content-type': 'application/json' },
          payload: { role }
        });
        expect(res.statusCode).toBe(200);
        const setCookie = res.headers['set-cookie'];
        const raw = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie ?? '');
        return raw.split(';')[0]!;
      };

      const get = (url: string, cookie?: string) =>
        app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} });

      expect((await get('/api/health/live')).statusCode).toBe(200);
      expect((await get('/api/health/ready')).statusCode).toBe(200);
      expect((await get('/metrics')).statusCode).toBe(200);

      expect((await get('/api/cases')).statusCode).toBe(401);
      expect((await get('/api/rules', await login('reviewer'))).statusCode).toBe(403);
      expect((await get('/api/cases', await login('strategist'))).statusCode).toBe(403);
      expect((await get('/api/audit', await login('admin'))).statusCode).toBe(200);
    });
  });

  it('enforces strong distinct tokens when RISK_DEMO=0', async () => {
    await expect(
      createRiskApp({
        demo: false,
        seed: false,
        gatewayToken: 'short',
        tokens: { reviewer: 'short', strategist: 'short', admin: 'short' }
      })
    ).rejects.toThrow(/RISK_DEMO=0/);
  });

  it('persists evidence across restarts before and after background archiving', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'risk-test-'));
    const file = join(dir, 'test.sqlite');
    let record: Awaited<ReturnType<Awaited<ReturnType<typeof createRiskApp>>['service']['replay']>>['result'];
    try {
      await withApp(
        async ({ service }) => {
          record = (await service.replay('coupon', reviewer)).result;
        },
        { file }
      );
      await withApp(
        async ({ service }) => {
          expect((await service.detail(record.caseId!)).features.deviceCouponUsers1h).toBe(6);
          expect(await service.archiveEvidence()).toBe(6);
        },
        { file }
      );
      await withApp(
        async ({ service }) => {
          expect(await service.ingest(record.event)).toEqual(record);
          expect((await service.detail(record.caseId!)).features.deviceCouponUsers1h).toBe(6);
          expect((await service.auditLog(999)).valid).toBe(true);
        },
        { file }
      );
    } finally {
      rmSync(file, { force: true });
      rmSync(file + '-wal', { force: true });
      rmSync(file + '-shm', { force: true });
      rmdirSync(dir);
    }
  });
});
