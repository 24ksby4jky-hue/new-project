import { describe, expect, it } from 'vitest';
import { createRiskApp } from '../src/app.js';
import type { ModelArtifact, Rule } from '../src/engine/policy.js';
import { HttpModelProvider, LocalLogisticModelProvider } from '../src/engine/model-provider.js';
import { verifyHmacSignature } from '../src/infra/gateway-security.js';
import { WebhookDispatcher } from '../src/infra/webhook.js';
import { SqliteRiskStore } from '../src/db/sqlite-store.js';

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 'p3-evt-1',
    type: 'order_create',
    userId: 'p3-user',
    businessId: 'p3-biz-1',
    timestamp: new Date().toISOString(),
    amount: 500,
    ...overrides
  };
}

async function loginAs(app: Awaited<ReturnType<typeof createRiskApp>>['app'], role: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/session',
    headers: { 'content-type': 'application/json' },
    payload: { role }
  });
  expect(res.statusCode).toBe(200);
  const setCookie = res.headers['set-cookie'];
  return (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;
}

describe('Phase 3: Users/RBAC, Shadow Mode & Rollback, Historical Backtest, Webhooks & ModelProvider', () => {
  it('supports real user accounts with scrypt password hashing, login/logout, and disable enforcement', async () => {
    const { app } = await createRiskApp({ seed: false, enableArchiveTimer: false });
    try {
      const adminCookie = await loginAs(app, 'admin');

      const created = await app.inject({
        method: 'POST',
        url: '/api/admin/users',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: {
          username: 'alice.strategist',
          displayName: '张策略',
          role: 'strategist',
          password: 'StrongPassword123!'
        }
      });
      expect(created.statusCode).toBe(200);
      const user = created.json();
      expect(user.username).toBe('alice.strategist');
      expect(user.passwordHash).toBeUndefined();

      // Login with real password
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: { username: 'alice.strategist', password: 'StrongPassword123!' }
      });
      expect(loginRes.statusCode).toBe(200);
      const setCookie = loginRes.headers['set-cookie'];
      const aliceCookie = (Array.isArray(setCookie) ? setCookie[0]! : String(setCookie)).split(';')[0]!;

      // Allowed on strategist endpoint, forbidden on reviewer endpoint
      expect((await app.inject({ method: 'GET', url: '/api/rules', headers: { cookie: aliceCookie } })).statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/cases', headers: { cookie: aliceCookie } })).statusCode).toBe(403);

      // Logout clears session
      const logoutRes = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie: aliceCookie }
      });
      expect(logoutRes.statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/rules', headers: { cookie: aliceCookie } })).statusCode).toBe(401);

      // Disable user -> login rejected
      const disableRes = await app.inject({
        method: 'PATCH',
        url: `/api/admin/users/${user.id}`,
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { active: false }
      });
      expect(disableRes.statusCode).toBe(200);
      expect(disableRes.json().active).toBe(false);

      const blockedLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: { username: 'alice.strategist', password: 'StrongPassword123!' }
      });
      expect(blockedLogin.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('supports Shadow Mode rules, rule version history, and version rollback', async () => {
    const { app, service } = await createRiskApp({ seed: false, enableArchiveTimer: false });
    try {
      const stratCookie = await loginAs(app, 'strategist');
      const shadowRule: Rule = {
        code: 'S-901',
        name: '高金额下单试跑规则',
        scene: 'order_create',
        points: 90,
        enabled: true,
        mode: 'shadow',
        condition: { mode: 'all', children: [{ field: 'amount', op: 'gte', value: 400 }] }
      };

      const createRes = await app.inject({
        method: 'POST',
        url: '/api/rules',
        headers: { cookie: stratCookie, 'content-type': 'application/json' },
        payload: shadowRule
      });
      expect(createRes.statusCode).toBe(200);

      // Shadow rule records shadowHits without impacting score/action
      const simShadow = await service.simulate({ event: fixture({ amount: 500 }) });
      expect(simShadow.decision.action).toBe('Pass');
      expect(simShadow.decision.ruleScore).toBe(0);
      expect(simShadow.decision.shadowHits?.map(h => h.code)).toEqual(['S-901']);

      // Promote to enforce mode (version 2)
      const promoteRes = await app.inject({
        method: 'PUT',
        url: '/api/rules/S-901',
        headers: { cookie: stratCookie, 'content-type': 'application/json' },
        payload: { ...shadowRule, mode: 'enforce' }
      });
      expect(promoteRes.statusCode).toBe(200);

      const simEnforced = await service.simulate({ event: fixture({ amount: 500 }) });
      expect(simEnforced.decision.action).toBe('Reject');
      expect(simEnforced.decision.shadowHits).toBeUndefined();

      // Verify version history
      const versionsRes = await app.inject({
        method: 'GET',
        url: '/api/rules/S-901/versions',
        headers: { cookie: stratCookie }
      });
      expect(versionsRes.statusCode).toBe(200);
      expect(versionsRes.json().length).toBe(2);

      // Roll back to version 1 (shadow mode)
      const rollbackRes = await app.inject({
        method: 'POST',
        url: '/api/rules/S-901/rollback',
        headers: { cookie: stratCookie, 'content-type': 'application/json' },
        payload: { version: 1 }
      });
      expect(rollbackRes.statusCode).toBe(200);
      expect(rollbackRes.json().mode).toBe('shadow');

      const simAfterRollback = await service.simulate({ event: fixture({ amount: 500 }) });
      expect(simAfterRollback.decision.action).toBe('Pass');
      expect(simAfterRollback.decision.shadowHits?.map(h => h.code)).toEqual(['S-901']);
    } finally {
      await app.close();
    }
  });

  it('runs historical traffic backtest against stored events', async () => {
    const { app, service } = await createRiskApp({ seed: false, enableArchiveTimer: false });
    try {
      await service.ingest(fixture({ id: 'hist-1', businessId: 'hb-1', amount: 100 }));
      await service.ingest(fixture({ id: 'hist-2', businessId: 'hb-2', amount: 900 }));

      const stratCookie = await loginAs(app, 'strategist');
      await app.inject({
        method: 'POST',
        url: '/api/rules',
        headers: { cookie: stratCookie, 'content-type': 'application/json' },
        payload: {
          code: 'H-800',
          name: '大额订单拦截',
          scene: 'order_create',
          points: 85,
          enabled: true,
          condition: { mode: 'all', children: [{ field: 'amount', op: 'gte', value: 800 }] }
        }
      });

      const btRes = await app.inject({
        method: 'POST',
        url: '/api/backtest/history',
        headers: { cookie: stratCookie, 'content-type': 'application/json' },
        payload: { limit: 100 }
      });
      expect(btRes.statusCode).toBe(200);
      const bt = btRes.json();
      expect(bt.scanned).toBe(2);
      expect(bt.changed).toBe(1);
      expect(bt.beforeCounts.Pass).toBe(2);
      expect(bt.afterCounts.Reject).toBe(1);
      expect(bt.diffs[0].eventId).toBe('hist-2');
    } finally {
      await app.close();
    }
  });

  it('dispatches HMAC-signed webhooks with retry backoff and logs deliveries', async () => {
    const store = new SqliteRiskStore(':memory:');
    await store.init();

    const received: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    let attempt = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      attempt++;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = String(init?.body ?? '');
      received.push({ url: String(input), headers, body });
      if (attempt === 1) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return new Response('OK', { status: 200 });
    };

    const dispatcher = new WebhookDispatcher(store, {
      fetchImpl: mockFetch,
      maxAttempts: 3,
      baseDelayMs: 5
    });

    const { app, service } = await createRiskApp({
      store,
      seed: false,
      enableArchiveTimer: false,
      webhookDispatcher: dispatcher
    });

    try {
      const adminCookie = await loginAs(app, 'admin');
      const webhookSecret = 'webhook-signing-secret-2026';
      const epRes = await app.inject({
        method: 'POST',
        url: '/api/webhooks',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: {
          name: '订单中心回调',
          url: 'https://orders.internal.example/risk-hook',
          secret: webhookSecret,
          events: ['case.resolved']
        }
      });
      expect(epRes.statusCode).toBe(200);

      const { result } = await service.replay('coupon', { role: 'reviewer', name: '林晓' });
      await service.transition(
        result.caseId!,
        { action: 'resolve', resolution: 'reject', reason: '确认羊毛党批量领券' },
        { role: 'reviewer', name: '林晓' }
      );

      expect(received.length).toBe(2); // 1 transient 503 + 1 retry 200
      const last = received.at(-1)!;
      expect(last.headers['X-Risk-Event']).toBe('case.resolved');
      expect(() =>
        verifyHmacSignature({
          secret: webhookSecret,
          timestampHeader: last.headers['X-Risk-Timestamp'],
          signatureHeader: last.headers['X-Risk-Signature'],
          rawBody: last.body
        })
      ).not.toThrow();

      const deliveriesRes = await app.inject({
        method: 'GET',
        url: '/api/webhooks/deliveries',
        headers: { cookie: adminCookie }
      });
      expect(deliveriesRes.statusCode).toBe(200);
      const deliveries = deliveriesRes.json();
      expect(deliveries.length).toBe(1);
      expect(deliveries[0].status).toBe('delivered');
      expect(deliveries[0].attempts).toBe(2);
    } finally {
      await app.close();
    }
  });

  it('supports external HttpModelProvider with automatic fallback to local logistic model', async () => {
    const artifact: ModelArtifact = {
      version: 'local-v1',
      bias: -2,
      weights: [0, 0, 0, 0, 0, 0, 0, 0, 0]
    };
    const local = new LocalLogisticModelProvider(artifact);
    let failRemote = false;

    const remote = new HttpModelProvider('https://ml.internal.example/predict', local, {
      fetchImpl: async () => {
        if (failRemote) return new Response('Internal Error', { status: 500 });
        return new Response(JSON.stringify({ version: 'xgb-v3', probability: 0.95 }), { status: 200 });
      }
    });

    const { app, service } = await createRiskApp({
      seed: false,
      enableArchiveTimer: false,
      modelProvider: remote
    });

    try {
      const okSim = await service.simulate({ event: fixture() });
      expect(okSim.decision.model?.version).toBe('xgb-v3');
      expect(okSim.decision.model?.probability).toBe(0.95);
      expect(okSim.decision.model?.points).toBe(16);

      failRemote = true;
      const fallbackSim = await service.simulate({ event: fixture() });
      expect(fallbackSim.decision.model?.version).toBe('local-v1');
    } finally {
      await app.close();
    }
  });
});
