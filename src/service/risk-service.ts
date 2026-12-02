import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  check,
  decide,
  entityValue,
  featureSnapshot,
  normalizeEvent,
  validateRule
} from '../engine/engine.js';
import {
  DAY,
  DEFAULT_CONFIG,
  ENTITIES,
  ENTITY_FIELDS,
  EVENT_TYPES,
  FEATURES,
  HOUR,
  type Actor,
  type CaseResolution,
  type CaseState,
  type EntityField,
  type EventResult,
  type EventType,
  type ModelArtifact,
  type RiskAction,
  type RiskConfig,
  type RiskEvent,
  type Role,
  type Rule,
  type WatchlistEntry,
  type WatchlistKind
} from '../engine/policy.js';
import { LocalLogisticModelProvider, type ModelProvider } from '../engine/model-provider.js';
import { SCENARIOS, scenarioEvents, type Scenario } from '../engine/scenarios.js';
import type { CaseActionItem, CaseRow, RiskStore } from '../db/store.js';
import { DbFeatureStore, type FeatureStore } from '../features/feature-store.js';
import { hashPassword, verifyPassword } from '../infra/auth.js';
import type { PolicyCache } from '../infra/policy-cache.js';
import type { IngestQueue } from '../infra/queue.js';
import type { RedisLike } from '../infra/redis.js';
import { WebhookDispatcher } from '../infra/webhook.js';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const model = JSON.parse(
  readFileSync(resolve(ROOT_DIR, 'data/model.json'), 'utf8')
) as ModelArtifact;

const systemActor: Actor = { role: 'system', name: '决策引擎' };
const IDEM_TTL_SECONDS = 86_400;

interface PolicySnapshot {
  rules: Rule[];
  config: RiskConfig;
  lists: WatchlistEntry[];
}

export interface RiskServiceDeps {
  featureStore?: FeatureStore;
  policyCache?: PolicyCache;
  ingestQueue?: IngestQueue;
  redis?: RedisLike;
  modelProvider?: ModelProvider;
  webhookDispatcher?: WebhookDispatcher;
}

function decodeCase(row: CaseRow) {
  return {
    id: row.id,
    state: row.state,
    createdAt: new Date(row.created).toISOString(),
    assignee: row.assignee,
    resolution: row.resolution,
    reason: row.reason,
    actions: row.actions,
    resolvedAt: row.resolved,
    businessState: row.businessState,
    event: row.event,
    decision: row.result.decision
  };
}

function documentState(event: RiskEvent, action: RiskAction): string {
  if (action === 'Reject') {
    if (event.type === 'after_sale_apply') return 'refund_denied';
    if (event.type === 'order_create') return 'order_cancelled';
    if (event.type === 'order_pay') return 'payment_blocked';
    return 'coupon_denied';
  }
  if (action === 'Review') return 'risk_hold';
  if (event.type === 'after_sale_apply') return 'refund_approved';
  if (event.type === 'order_create') return 'pending_payment';
  if (event.type === 'order_pay') return 'paid';
  return 'coupon_issued';
}

export function createRiskService(store: RiskStore, deps: RiskServiceDeps = {}) {
  const featureStore: FeatureStore = deps.featureStore ?? new DbFeatureStore(store);
  const policyCache = deps.policyCache;
  const ingestQueue = deps.ingestQueue;
  const redis = deps.redis;
  const modelProvider: ModelProvider = deps.modelProvider ?? new LocalLogisticModelProvider(model);
  const webhookDispatcher = deps.webhookDispatcher ?? new WebhookDispatcher(store);

  const getConfig = async (db: RiskStore = store): Promise<RiskConfig> =>
    policyCache
      ? policyCache.getConfig(DEFAULT_CONFIG, db)
      : ((await db.getSetting<RiskConfig>('config')) ?? DEFAULT_CONFIG);

  const getRules = async (db: RiskStore = store): Promise<Rule[]> =>
    policyCache ? policyCache.getRules(db) : db.listRules();

  const getLists = async (db: RiskStore = store): Promise<WatchlistEntry[]> =>
    policyCache ? policyCache.getWatchlist(db) : db.listWatchlist();

  const getScenario = (id: string): Scenario => {
    const found = SCENARIOS.find(item => item.id === id);
    check(found, '仿真场景不存在', 404);
    return found;
  };

  const getContext = async (db: RiskStore = store): Promise<PolicySnapshot> => {
    const [rules, config, lists] = await Promise.all([getRules(db), getConfig(db), getLists(db)]);
    return { rules, config, lists };
  };

  const resultFor = async (
    event: RiskEvent,
    history: RiskEvent[],
    policy: PolicySnapshot
  ): Promise<EventResult> => {
    const features = featureSnapshot(event, history);
    const prediction = await modelProvider.predict(event, features);
    return {
      event,
      features,
      decision: decide(event, features, policy.rules, policy.lists, policy.config, model, prediction)
    };
  };

  async function updateDocument(
    db: RiskStore,
    event: RiskEvent,
    state: string,
    manual = false
  ): Promise<void> {
    if (!event.businessId || event.type === 'login') return;
    await db.upsertBusinessDocument(
      event.businessId,
      state,
      new Date().toISOString(),
      Date.parse(event.timestamp),
      manual
    );
  }

  /**
   * Idempotently persists an already-evaluated event + case + document + audit.
   * Used both synchronously and asynchronously by the BullMQ worker.
   */
  async function persistEvaluatedEvent(
    event: RiskEvent,
    result: EventResult,
    actor: Actor = systemActor
  ): Promise<void> {
    await store.withTransaction(async tx => {
      const existing = await tx.getEventWithResult(event.id);
      if (existing) return;
      const ts = Date.parse(event.timestamp);
      await tx.insertEvent(event, result);
      if (result.caseId) {
        await tx.insertCase(result.caseId, event.id, ts);
        await tx.appendAudit(actor, 'case.created', result.caseId, {
          eventId: event.id,
          action: result.decision.action,
          score: result.decision.score
        });
      }
      await updateDocument(tx, event, documentState(event, result.decision.action));
    });
  }

  async function record(
    db: RiskStore,
    raw: unknown,
    batchPolicy?: PolicySnapshot,
    actor: Actor = systemActor
  ): Promise<EventResult> {
    const event = normalizeEvent(raw);
    const previous = await db.getEventWithResult(event.id);
    if (previous) {
      check(JSON.stringify(previous.event) === JSON.stringify(event), '事件编号已存在且内容不同', 409);
      return previous.result;
    }

    const policy: PolicySnapshot =
      batchPolicy ??
      (await (async () => {
        const [rules, config, lists] = await Promise.all([
          getRules(db),
          getConfig(db),
          policyCache ? getLists(db) : db.matchWatchlist(event)
        ]);
        return { rules, config, lists };
      })());

    check(policy.config.ingestionEnabled, '事件接入已暂停', 503);
    const ts = Date.parse(event.timestamp);
    const history =
      db === store
        ? await featureStore.findHistory(event, ts - DAY, ts)
        : await db.findHistoryEvents(event, ts - DAY, ts);

    const result = await resultFor(event, history, policy);
    const { decision } = result;
    const needsCase = ['Review', 'Reject'].includes(decision.action);
    result.caseId = needsCase ? 'RC-' + randomUUID().slice(0, 12).toUpperCase() : null;
    if (needsCase) result.priorFeatures = featureSnapshot(event, history, false);

    await db.insertEvent(event, result);
    if (needsCase && result.caseId) {
      await db.insertCase(result.caseId, event.id, ts);
      await db.appendAudit(actor, 'case.created', result.caseId, {
        eventId: event.id,
        action: decision.action,
        score: decision.score
      });
    }
    await updateDocument(db, event, documentState(event, decision.action));
    return result;
  }

  /**
   * High-throughput async fast-path:
   * 1. Check Redis idempotency cache (fallback to DB)
   * 2. Read L1/Redis policy cache + Redis sliding-window features
   * 3. Compute decision & record into Redis sliding window
   * 4. Cache idempotency result & enqueue BullMQ persistence job
   */
  async function ingestAsync(raw: unknown): Promise<EventResult> {
    const event = normalizeEvent(raw);
    const idemKey = `risk:idem:${event.id}`;

    if (redis) {
      const cachedRaw = await redis.get(idemKey).catch(() => null);
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw) as { event: RiskEvent; result: EventResult };
        check(JSON.stringify(cached.event) === JSON.stringify(event), '事件编号已存在且内容不同', 409);
        return cached.result;
      }
    }

    const existing = await store.getEventWithResult(event.id);
    if (existing) {
      check(JSON.stringify(existing.event) === JSON.stringify(event), '事件编号已存在且内容不同', 409);
      return existing.result;
    }

    const policy = await getContext();
    check(policy.config.ingestionEnabled, '事件接入已暂停', 503);

    const ts = Date.parse(event.timestamp);
    const history = await featureStore.findHistory(event, ts - DAY, ts);
    const result = await resultFor(event, history, policy);
    const needsCase = ['Review', 'Reject'].includes(result.decision.action);
    result.caseId = needsCase ? 'RC-' + randomUUID().slice(0, 12).toUpperCase() : null;
    if (needsCase) result.priorFeatures = featureSnapshot(event, history, false);

    await featureStore.recordEvent(event);
    if (redis) {
      await redis.set(idemKey, JSON.stringify({ event, result }), 'EX', IDEM_TTL_SECONDS).catch(() => null);
    }
    await ingestQueue!.enqueuePersist({ event, result, actor: systemActor });
    return result;
  }

  async function putListEntry(db: RiskStore, raw: unknown) {
    const input = raw as Record<string, unknown> | null;
    check(
      input &&
        typeof input.kind === 'string' &&
        ['black', 'white', 'gray'].includes(input.kind) &&
        typeof input.field === 'string' &&
        Object.hasOwn(ENTITIES, input.field),
      '名单类型或维度无效'
    );
    const field = input.field as EntityField;
    const kind = input.kind as WatchlistKind;
    const value = entityValue(field, input.value, true);
    check(
      input.note == null || (typeof input.note === 'string' && input.note.length <= 500),
      '名单备注不能超过 500 字'
    );
    const note = typeof input.note === 'string' ? input.note.trim() : '';
    await db.upsertWatchlist({
      kind,
      field,
      value,
      note,
      created: new Date().toISOString()
    });
    return { kind, field, value, note };
  }

  async function detail(id: string, db: RiskStore = store) {
    const row = await db.getCaseById(id);
    check(row, '案件不存在', 404);
    const item = decodeCase(row);
    const ts = Date.parse(item.event.timestamp);
    const history = await db.findHistoryEvents(item.event, ts - DAY, ts);
    const earlier = history.filter(event => event.id !== item.event.id);
    const neighbors = ENTITY_FIELDS.filter(field => field !== 'userId' && item.event[field]).map(field => {
      const matches = history.filter(event => event[field] === item.event[field]);
      const accounts = [...new Set(matches.map(event => event.userId))].filter(
        uid => uid !== item.event.userId
      );
      return {
        field,
        label: ENTITIES[field],
        value: item.event[field],
        accounts: accounts.slice(0, 8),
        count: accounts.length
      };
    });

    const [previous, userCasesCount, matchedLists, documentEvents] = await Promise.all([
      db.findPreviousUserEvents(item.event.userId, ts, 12),
      db.countUserCases(item.event.userId),
      db.matchWatchlist(item.event),
      item.event.businessId ? db.findDocumentEvents(item.event.businessId, 12) : Promise.resolve([])
    ]);

    return {
      ...item,
      features: row.result.features,
      priorFeatures: row.result.priorFeatures ?? featureSnapshot(item.event, earlier, false),
      previous,
      neighbors,
      profile: {
        events24h: history.filter(event => event.userId === item.event.userId).length,
        cases: userCasesCount,
        list: matchedLists
      },
      document: documentEvents
    };
  }

  return {
    metadata: () => ({
      types: EVENT_TYPES,
      features: FEATURES,
      entities: ENTITIES,
      model: modelProvider.version,
      storage: store.kind,
      featureStore: featureStore.kind,
      asyncIngest: Boolean(ingestQueue)
    }),

    config: () => getConfig(),
    rules: () => getRules(),
    lists: () => getLists(),
    persistEvaluatedEvent,

    async ingest(raw: unknown): Promise<EventResult> {
      const result = ingestQueue
        ? await ingestAsync(raw)
        : await (async () => {
            const out = await store.withTransaction(tx => record(tx, raw));
            await featureStore.recordEvent(out.event);
            return out;
          })();
      if (result.decision.action === 'Reject') {
        await webhookDispatcher.dispatch('risk.rejected', result.event.id, {
          eventId: result.event.id,
          type: result.event.type,
          userId: result.event.userId,
          businessId: result.event.businessId,
          caseId: result.caseId ?? null,
          score: result.decision.score,
          reason: result.decision.reason
        });
      }
      return result;
    },

    archiveEvidence: () => store.archivePendingEvidence(200),

    async seed() {
      const samples = readFileSync(resolve(ROOT_DIR, 'data/events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as Record<string, unknown>);
      const recorded: RiskEvent[] = [];
      await store.withTransaction(async tx => {
        if (await tx.getSetting<boolean>('seeded')) return;
        const last = samples.at(-1);
        if (!last || typeof last.timestamp !== 'string') return;
        const anchor = Date.parse(last.timestamp);
        const now = Date.now();
        const policy = await getContext(tx);
        for (const sample of samples) {
          const sampleTs = Date.parse(String(sample.timestamp));
          const res = await record(
            tx,
            { ...sample, timestamp: new Date(now - (anchor - sampleTs)).toISOString() },
            policy
          );
          recorded.push(res.event);
        }
        await tx.putSetting('seeded', true);
      });
      for (const evt of recorded) {
        await featureStore.recordEvent(evt);
      }
    },

    templates: () =>
      SCENARIOS.map(item => ({
        id: item.id,
        name: item.name,
        expected: item.expected,
        summary: item.summary,
        event: scenarioEvents(item, 'preview').at(-1)
      })),

    async simulate(body: { event?: unknown; scenario?: string }) {
      const event = normalizeEvent(body.event);
      const policy = await getContext();
      const template = body.scenario ? getScenario(body.scenario) : null;
      const ts = Date.parse(event.timestamp);
      const history = template
        ? scenarioEvents(template, 'preview', ts).slice(0, -1).map(normalizeEvent)
        : await featureStore.findHistory(event, ts - DAY, ts);
      return {
        ...(await resultFor(event, history, policy)),
        simulated: true,
        expected: template?.expected ?? null
      };
    },

    async replay(id: string, actor: Actor) {
      const template = getScenario(id);
      const key = randomUUID().slice(0, 8);
      const suffix = 1 + (Number.parseInt(key.slice(0, 2), 16) % 254);
      const out = await store.withTransaction(async tx => {
        const policy = await getContext(tx);
        const events = scenarioEvents(template, key);
        const results: EventResult[] = [];
        for (const evt of events) {
          results.push(await record(tx, { ...evt, ip: '192.0.2.' + suffix }, policy, actor));
        }
        await tx.appendAudit(actor, 'demo.replayed', id, {
          eventIds: results.map(item => item.event.id)
        });
        return { count: results.length, results, result: results.at(-1)!, expected: template.expected };
      });
      for (const item of out.results) {
        await featureStore.recordEvent(item.event);
      }
      return { count: out.count, result: out.result, expected: out.expected };
    },

    async backtest() {
      const policy = await getContext();
      const results = [];
      for (const template of SCENARIOS) {
        const events = scenarioEvents(template, 'backtest').map(normalizeEvent);
        const result = await resultFor(events.at(-1)!, events.slice(0, -1), policy);
        results.push({
          id: template.id,
          name: template.name,
          expected: template.expected,
          actual: result.decision.action,
          score: result.decision.score
        });
      }
      const control = normalizeEvent({
        id: 'backtest-control',
        type: 'order_create',
        userId: 'ordinary-user',
        businessId: 'ordinary-order',
        timestamp: new Date().toISOString(),
        amount: 180,
        quantity: 1
      });
      const controlResult = await resultFor(control, [], policy);
      results.push({
        id: 'control',
        name: '正常订单对照',
        expected: 'Pass',
        actual: controlResult.decision.action,
        score: controlResult.decision.score
      });
      return {
        results,
        matched: results.filter(item => item.actual === item.expected).length
      };
    },

    async backtestHistory(params: { from?: string; until?: string; limit?: number } = {}) {
      const from = params.from ? Date.parse(params.from) : undefined;
      const until = params.until ? Date.parse(params.until) : undefined;
      if (params.from) check(Number.isFinite(from), '回测开始时间无效');
      if (params.until) check(Number.isFinite(until), '回测结束时间无效');
      const limit = Math.max(1, Math.min(2000, Number(params.limit) || 500));

      const [policy, historical] = await Promise.all([
        getContext(),
        store.listEventsForBacktest({ from, until, limit })
      ]);

      const beforeCounts: Record<RiskAction, number> = { Pass: 0, Challenge: 0, Review: 0, Reject: 0 };
      const afterCounts: Record<RiskAction, number> = { Pass: 0, Challenge: 0, Review: 0, Reject: 0 };
      let changed = 0;
      const diffs: Array<{
        eventId: string;
        type: EventType;
        beforeAction: RiskAction;
        afterAction: RiskAction;
        beforeScore: number;
        afterScore: number;
      }> = [];

      for (const item of historical) {
        const prediction = await modelProvider.predict(item.event, item.features);
        const decision = decide(
          item.event,
          item.features,
          policy.rules,
          policy.lists,
          policy.config,
          model,
          prediction
        );
        beforeCounts[item.action]++;
        afterCounts[decision.action]++;
        if (decision.action !== item.action) {
          changed++;
          if (diffs.length < 50) {
            diffs.push({
              eventId: item.event.id,
              type: item.event.type,
              beforeAction: item.action,
              afterAction: decision.action,
              beforeScore: item.score,
              afterScore: decision.score
            });
          }
        }
      }

      return {
        scanned: historical.length,
        changed,
        beforeCounts,
        afterCounts,
        diffs
      };
    },

    async queryCases(params: URLSearchParams | Record<string, string | undefined>) {
      const getParam = (key: string): string | null =>
        params instanceof URLSearchParams ? params.get(key) : (params[key] ?? null);

      const levelRaw = getParam('level');
      if (levelRaw) check(['medium', 'high'].includes(levelRaw), '案件筛选条件无效');

      const typeRaw = getParam('type');
      if (typeRaw) check(Object.hasOwn(EVENT_TYPES, typeRaw), '案件筛选条件无效');

      const stateRaw = getParam('state');
      if (stateRaw)
        check(['pending', 'reviewing', 'resolved', 'archived'].includes(stateRaw), '案件筛选条件无效');

      const parseBound = (key: string): number | undefined => {
        const val = getParam(key);
        if (!val) return undefined;
        const parsed = Date.parse(val);
        check(Number.isFinite(parsed), '案件时间范围无效');
        return parsed;
      };

      const page = Math.max(1, Math.min(100000, Number.parseInt(getParam('page') ?? '1', 10) || 1));
      const { total, rows } = await store.queryCases({
        level: (levelRaw as 'medium' | 'high') || undefined,
        type: (typeRaw as EventType) || undefined,
        state: (stateRaw as CaseState) || undefined,
        from: parseBound('from'),
        until: parseBound('until'),
        page,
        size: 8
      });

      return { total, page, size: 8, cases: rows.map(decodeCase) };
    },

    detail: (id: string) => detail(id),

    async transition(id: string, body: Record<string, unknown>, actor: Actor) {
      let mutatedWatchlist = false;
      const result = await store.withTransaction(async tx => {
        const row = await tx.getCaseById(id);
        check(row, '案件不存在', 404);
        const item = decodeCase(row);

        if (body.action === 'claim') {
          check(item.state === 'pending', '案件已被领取', 409);
          const claimed = await tx.claimCase(id, actor.name);
          check(claimed, '案件已被领取', 409);
          await tx.appendAudit(actor, 'case.claimed', id, {});
        } else if (body.action === 'archive') {
          check(item.state === 'resolved', '仅已处置案件可归档', 409);
          const archived = await tx.archiveCase(id);
          check(archived, '仅已处置案件可归档', 409);
          await tx.appendAudit(actor, 'case.archived', id, {});
        } else {
          check(
            body.action === 'resolve' &&
              typeof body.resolution === 'string' &&
              ['pass', 'reject', 'blacklist'].includes(body.resolution),
            '处置结论无效'
          );
          check(
            item.state === 'pending' || (item.state === 'reviewing' && item.assignee === actor.name),
            '案件已处置或由其他人员审核',
            409
          );
          check(
            typeof body.reason === 'string' &&
              body.reason.trim().length >= 2 &&
              body.reason.trim().length <= 500,
            '请填写 2–500 字的处置原因'
          );
          check(body.blockDevice == null || typeof body.blockDevice === 'boolean', '设备处置选项无效');

          const resolution = body.resolution as CaseResolution;
          const reason = body.reason.trim();
          const actions: CaseActionItem[] = [];

          if (item.event.businessId && item.event.type !== 'login') {
            const state = documentState(item.event, resolution === 'pass' ? 'Pass' : 'Reject');
            await updateDocument(tx, item.event, state, true);
            actions.push({ action: state, target: item.event.businessId });
          }
          if (resolution === 'blacklist') {
            const entry = await putListEntry(tx, {
              kind: 'black',
              field: 'userId',
              value: item.event.userId,
              note: reason
            });
            mutatedWatchlist = true;
            actions.push({ action: 'blacklist', target: entry.value });
          }
          if (body.blockDevice && resolution !== 'pass' && item.event.deviceId) {
            const entry = await putListEntry(tx, {
              kind: 'black',
              field: 'deviceId',
              value: item.event.deviceId,
              note: reason
            });
            mutatedWatchlist = true;
            actions.push({ action: 'device_blocked', target: entry.value });
          }

          const resolved = await tx.resolveCase({
            id,
            assignee: actor.name,
            resolution,
            reason,
            actions,
            resolvedAt: new Date().toISOString()
          });
          check(resolved, '案件已处置或由其他人员审核', 409);
          await tx.appendAudit(actor, 'case.resolved', id, { resolution, reason, actions });
        }
        return detail(id, tx);
      });
      if (mutatedWatchlist) await policyCache?.invalidate('watchlist');
      if (body.action === 'resolve') {
        await webhookDispatcher.dispatch('case.resolved', id, {
          caseId: id,
          eventId: result.event.id,
          userId: result.event.userId,
          businessId: result.event.businessId,
          resolution: result.resolution,
          businessState: result.businessState,
          actions: result.actions,
          reason: result.reason,
          actor: actor.name
        });
      }
      return result;
    },

    async metrics(range?: string | null) {
      const days = range === '30d' ? 30 : range === '7d' ? 7 : 1;
      const size = days === 1 ? HOUR : days === 7 ? DAY : 2 * DAY;
      const bins = (days * DAY) / size;
      const until = Date.now();
      const since = until - days * DAY;
      const prevSince = since - days * DAY;

      const data = await store.getDashboardMetrics({ since, until, prevSince, bucketSize: size });
      const series = Array.from({ length: bins }, (_, index) => ({
        at: since + index * size,
        total: 0,
        rejects: 0
      }));
      for (const item of data.buckets) {
        const idx = Math.max(0, Math.min(item.bucket, bins - 1));
        const slot = series[idx];
        if (slot) {
          slot.total = item.total;
          slot.rejects = item.rejects;
        }
      }

      const recent = data.recent.map(row => ({
        event: {
          id: row.id,
          timestamp: new Date(row.ts).toISOString(),
          type: row.type,
          userId: row.userId
        },
        decision: { action: row.action, level: row.level, score: row.result.decision.score },
        caseId: row.result.caseId ?? null
      }));

      return {
        total: data.total,
        rejected: data.rejected,
        previous: data.previous,
        saved: data.saved,
        pending: data.pending,
        counts: data.counts,
        series,
        ranking: data.ranking,
        recent,
        at: until
      };
    },

    async settings(body: Record<string, unknown>, actor: Actor, scope: 'system' | 'policy') {
      const next = await store.withTransaction(async tx => {
        const before = await getConfig(tx);
        let updated: RiskConfig;
        if (scope === 'system') {
          check(typeof body.ingestionEnabled === 'boolean', '请指定接入状态');
          updated = { ...before, ingestionEnabled: body.ingestionEnabled };
        } else {
          const { reviewAt, rejectAt, challengeOnLogin } = body;
          check(
            typeof reviewAt === 'number' &&
              typeof rejectAt === 'number' &&
              Number.isInteger(reviewAt) &&
              Number.isInteger(rejectAt) &&
              reviewAt >= 1 &&
              rejectAt <= 100 &&
              reviewAt < rejectAt &&
              typeof challengeOnLogin === 'boolean',
            '阈值应满足 1 ≤ 人审 < 拦截 ≤ 100'
          );
          updated = { ...before, reviewAt, rejectAt, challengeOnLogin };
        }
        await tx.putSetting('config', updated);
        await tx.appendAudit(actor, 'config.updated', scope, { before, after: updated });
        return updated;
      });
      await policyCache?.invalidate('config');
      return next;
    },

    async saveRule(raw: unknown, actor: Actor, existing: string | null = null) {
      const rule = validateRule(raw);
      const saved = await store.withTransaction(async tx => {
        const previous = await tx.getRule(existing ?? rule.code);
        check(
          existing ? previous && rule.code === existing : !previous,
          existing ? '规则不存在或编码已修改' : '规则编码已存在',
          409
        );
        await tx.upsertRule(rule, actor.name);
        await tx.appendAudit(actor, existing ? 'rule.updated' : 'rule.created', rule.code, {
          before: previous,
          after: rule
        });
        return rule;
      });
      await policyCache?.invalidate('rules');
      return saved;
    },

    async removeRule(code: string, actor: Actor) {
      const removed = await store.withTransaction(async tx => {
        const item = await tx.getRule(code);
        check(item, '规则不存在', 404);
        await tx.deleteRule(code);
        await tx.appendAudit(actor, 'rule.deleted', code, { before: item });
        return { code };
      });
      await policyCache?.invalidate('rules');
      return removed;
    },

    async addLists(rows: unknown, actor: Actor) {
      check(Array.isArray(rows) && rows.length > 0 && rows.length <= 200, '每次导入 1–200 条名单');
      const entries = await store.withTransaction(async tx => {
        const added = [];
        for (const row of rows) {
          added.push(await putListEntry(tx, row));
        }
        await tx.appendAudit(actor, 'list.upserted', 'watchlist', { entries: added });
        return added;
      });
      await policyCache?.invalidate('watchlist');
      return entries;
    },

    async removeList(id: number, actor: Actor) {
      const removed = await store.withTransaction(async tx => {
        const item = await tx.getWatchlistById(id);
        check(item, '名单记录不存在', 404);
        await tx.deleteWatchlistById(id);
        await tx.appendAudit(actor, 'list.deleted', String(id), { item });
        return { id };
      });
      await policyCache?.invalidate('watchlist');
      return removed;
    },

    async auditLog(before: number) {
      const [records, verified] = await Promise.all([
        store.listAudit(before, 50),
        store.verifyAudit()
      ]);
      return { records, ...verified };
    },

    ruleVersions: (code: string) => store.listRuleVersions(code),

    async rollbackRule(code: string, version: number, actor: Actor) {
      check(Number.isInteger(version) && version >= 1, '版本号无效');
      const rolled = await store.withTransaction(async tx => {
        const target = await tx.getRuleVersion(code, version);
        check(target, '目标规则版本不存在', 404);
        const previous = await tx.getRule(code);
        await tx.upsertRule(target.data, actor.name);
        await tx.appendAudit(actor, 'rule.rolled_back', code, {
          fromVersion: version,
          before: previous,
          after: target.data
        });
        return target.data;
      });
      await policyCache?.invalidate('rules');
      return rolled;
    },

    // Real User Accounts & RBAC
    listUsers: () => store.listUsers(),

    async createUser(raw: Record<string, unknown>, actor: Actor) {
      const username = typeof raw.username === 'string' ? raw.username.trim() : '';
      const displayName = typeof raw.displayName === 'string' ? raw.displayName.trim() : '';
      const password = typeof raw.password === 'string' ? raw.password : '';
      const role = raw.role;
      check(/^[a-zA-Z0-9_.-]{3,40}$/.test(username), '用户名需为 3–40 位字母、数字、下划线或点');
      check(displayName.length >= 1 && displayName.length <= 40, '显示名称长度需为 1–40 字');
      check(password.length >= 8 && password.length <= 128, '密码长度需为 8–128 位');
      check(role === 'reviewer' || role === 'strategist' || role === 'admin', '角色无效');

      const existing = await store.findUserByUsername(username);
      check(!existing, '用户名已存在', 409);

      const passwordHash = await hashPassword(password);
      return store.withTransaction(async tx => {
        const created = await tx.createUser({
          username,
          displayName,
          role: role as Role,
          passwordHash
        });
        await tx.appendAudit(actor, 'user.created', created.id, {
          username: created.username,
          role: created.role
        });
        return created;
      });
    },

    async setUserActive(id: string, active: boolean, actor: Actor) {
      check(typeof active === 'boolean', '状态参数无效');
      return store.withTransaction(async tx => {
        const updated = await tx.updateUserActive(id, active);
        check(updated, '用户不存在', 404);
        await tx.appendAudit(actor, 'user.status_updated', id, { active });
        return updated;
      });
    },

    async authenticateUser(username: string, password: string) {
      const user = await store.findUserByUsername(username.trim());
      check(user && user.active, '用户名或密码无效', 401);
      const valid = await verifyPassword(password, user.passwordHash);
      check(valid, '用户名或密码无效', 401);
      return user;
    },

    // Webhooks
    listWebhooks: async () =>
      (await store.listWebhookEndpoints()).map(({ secret: _secret, ...rest }) => rest),

    async createWebhook(raw: Record<string, unknown>, actor: Actor) {
      const name = typeof raw.name === 'string' ? raw.name.trim() : '';
      const url = typeof raw.url === 'string' ? raw.url.trim() : '';
      const secret = typeof raw.secret === 'string' ? raw.secret.trim() : '';
      const events = Array.isArray(raw.events) ? raw.events : [];
      const enabled = raw.enabled == null ? true : raw.enabled;

      check(name.length >= 1 && name.length <= 80, 'Webhook 名称无效');
      check(/^https?:\/\/.+/.test(url), 'Webhook URL 必须以 http:// 或 https:// 开头');
      check(secret.length >= 12, 'Webhook 签名密钥至少 12 位');
      check(
        events.length > 0 &&
          events.every(e => typeof e === 'string' && ['*', 'risk.rejected', 'case.resolved'].includes(e)),
        'Webhook 订阅事件无效'
      );
      check(typeof enabled === 'boolean', '启用状态无效');

      return store.withTransaction(async tx => {
        const created = await tx.createWebhookEndpoint({
          name,
          url,
          secret,
          events: events as string[],
          enabled
        });
        await tx.appendAudit(actor, 'webhook.created', created.id, {
          name: created.name,
          url: created.url,
          events: created.events
        });
        const { secret: _s, ...safe } = created;
        return safe;
      });
    },

    async removeWebhook(id: string, actor: Actor) {
      return store.withTransaction(async tx => {
        const ok = await tx.deleteWebhookEndpoint(id);
        check(ok, 'Webhook 不存在', 404);
        await tx.appendAudit(actor, 'webhook.deleted', id, {});
        return { id };
      });
    },

    listWebhookDeliveries: (limit = 50) => store.listWebhookDeliveries(Math.max(1, Math.min(200, limit)))
  };
}

export type RiskService = ReturnType<typeof createRiskService>;
