import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { check, decide, entityValue, featureSnapshot, normalizeEvent, validateRule } from './engine.js';
import { DAY, ENTITIES, EVENT_TYPES, FEATURES, HOUR } from './policy.js';
import { SCENARIOS, scenarioEvents } from './scenarios.js';

const model = JSON.parse(readFileSync(new URL('../data/model.json', import.meta.url), 'utf8'));
const system = { role: 'system', name: '决策引擎' };
const json = JSON.stringify;
const parse = JSON.parse;
const CASE_SELECT = `SELECT c.*, e.payload, COALESCE(a.result,e.result) AS result, e.level, e.type, e.action, b.state AS businessState
  FROM cases c JOIN events e ON e.id=c.eventId LEFT JOIN business b ON b.id=e.businessId LEFT JOIN event_evidence a ON a.eventId=e.id`;

function decodeCase(row) {
  return {
    id: row.id, state: row.state, createdAt: new Date(row.created).toISOString(), assignee: row.assignee,
    resolution: row.resolution, reason: row.reason, actions: parse(row.actions ?? '[]'), resolvedAt: row.resolved,
    businessState: row.businessState, event: parse(row.payload), decision: parse(row.result).decision
  };
}

export function createService(store) {
  const { get, all, run, transaction, setting, putSetting, audit, verifyAudit, historyTable, cacheEvent, pruneRecent } = store;
  const rules = () => all('SELECT data FROM rules ORDER BY code').map(row => parse(row.data));
  const lists = () => all('SELECT * FROM watchlist ORDER BY id DESC');
  const config = () => setting('config');
  const scenario = id => {
    const result = SCENARIOS.find(item => item.id === id);
    check(result, '仿真场景不存在', 404);
    return result;
  };
  const context = () => ({ rules: rules(), config: config(), lists: lists() });
  const entityFields = Object.keys(ENTITIES);
  const matchList = event => {
    const fields = entityFields.filter(field => event[field]);
    const where = fields.map(() => '(field=? AND value=?)').join(' OR ');
    return all('SELECT * FROM watchlist WHERE ' + where + ' ORDER BY id DESC', ...fields.flatMap(field => [field, event[field]]));
  };

  // Each branch uses its corresponding (entity, timestamp) index. UNION removes shared rows.
  function historyFor(event) {
    const ts = Date.parse(event.timestamp);
    const fields = entityFields.filter(field => event[field]);
    const table = historyTable(ts - DAY);
    const query = fields.map(field => 'SELECT payload FROM ' + table + ' WHERE ' + field + '=? AND ts BETWEEN ? AND ?').join(' UNION ');
    return all(query, ...fields.flatMap(field => [event[field], ts - DAY, ts])).map(row => parse(row.payload));
  }

  function resultFor(event, history, policy) {
    const features = featureSnapshot(event, history);
    return { event, features, decision: decide(event, features, policy.rules, policy.lists, policy.config, model) };
  }

  function documentState(event, action) {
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

  function updateDocument(event, state, manual = false) {
    if (!event.businessId || event.type === 'login') return;
    run(`INSERT INTO business VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE
      SET state=excluded.state, updated=excluded.updated, eventTs=MAX(business.eventTs, excluded.eventTs)
      WHERE ? OR (excluded.eventTs >= business.eventTs
        AND (business.state NOT IN ('order_cancelled','payment_blocked','risk_hold')
          OR excluded.state IN ('order_cancelled','payment_blocked','refund_denied')))`,
    event.businessId, state, new Date().toISOString(), Date.parse(event.timestamp), Number(manual));
  }

  function record(raw, batchPolicy, actor = system) {
    const event = normalizeEvent(raw);
    const previous = get(`SELECT e.payload, COALESCE(a.result,e.result) AS result
      FROM events e LEFT JOIN event_evidence a ON e.id=a.eventId WHERE e.id=?`, event.id);
    if (previous) {
      check(previous.payload === json(event), '事件编号已存在且内容不同', 409);
      return parse(previous.result);
    }
    const policy = batchPolicy ?? { rules: rules(), config: config(), lists: matchList(event) };
    check(policy.config.ingestionEnabled, '事件接入已暂停', 503);
    const history = historyFor(event);
    const result = resultFor(event, history, policy);
    const { decision } = result;
    const ts = Date.parse(event.timestamp);
    const needsCase = ['Review', 'Reject'].includes(decision.action);
    result.caseId = needsCase ? 'RC-' + randomUUID().slice(0, 12).toUpperCase() : null;
    if (needsCase) result.priorFeatures = featureSnapshot(event, history, false);
    run('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      event.id, event.type, ts, json(event), ...entityFields.map(field => event[field]),
      event.businessId, event.amount, decision.action, decision.level, json(result));
    run('INSERT INTO evidence_pending VALUES (?)', event.id);
    cacheEvent(event);
    if (needsCase) {
      run("INSERT INTO cases (id,eventId,state,created) VALUES (?,?,'pending',?)", result.caseId, event.id, ts);
      audit(actor, 'case.created', result.caseId, { eventId: event.id, action: decision.action, score: decision.score });
    }
    updateDocument(event, documentState(event, decision.action));
    return result;
  }

  function archiveEvidence() {
    pruneRecent();
    if (!get('SELECT 1 FROM evidence_pending LIMIT 1')) return 0;
    return transaction(() => {
      const rows = all(`SELECT e.id,e.result FROM evidence_pending p JOIN events e ON e.id=p.eventId
        ORDER BY p.rowid LIMIT 200`);
      for (const row of rows) {
        const { decision, caseId } = parse(row.result);
        const { action, level, score, hits } = decision;
        const summary = { caseId, decision: { action, level, score, hits: hits.map(({ code, name }) => ({ code, name })) } };
        run('INSERT INTO event_evidence VALUES (?,?)', row.id, row.result);
        run('UPDATE events SET result=? WHERE id=?', json(summary), row.id);
        run('DELETE FROM evidence_pending WHERE eventId=?', row.id);
      }
      return rows.length;
    });
  }

  function seed() {
    const samples = readFileSync(new URL('../data/events.jsonl', import.meta.url), 'utf8').trim().split('\n').map(parse);
    transaction(() => {
      if (setting('seeded')) return;
      const anchor = Date.parse(samples.at(-1).timestamp);
      const now = Date.now();
      const policy = context();
      for (const sample of samples) {
        record({ ...sample, timestamp: new Date(now - (anchor - Date.parse(sample.timestamp))).toISOString() }, policy);
      }
      putSetting('seeded', true);
    });
  }

  function simulate(body) {
    const event = normalizeEvent(body.event);
    const policy = context();
    const template = body.scenario ? scenario(body.scenario) : null;
    const history = template
      ? scenarioEvents(template, 'preview', Date.parse(event.timestamp)).slice(0, -1).map(normalizeEvent)
      : historyFor(event);
    return { ...resultFor(event, history, policy), simulated: true, expected: template?.expected ?? null };
  }

  function replay(id, actor) {
    const template = scenario(id);
    const key = randomUUID().slice(0, 8);
    const suffix = 1 + Number.parseInt(key.slice(0, 2), 16) % 254;
    return transaction(() => {
      const policy = context();
      const results = scenarioEvents(template, key).map(event => record({ ...event, ip: '192.0.2.' + suffix }, policy, actor));
      audit(actor, 'demo.replayed', id, { eventIds: results.map(item => item.event.id) });
      return { count: results.length, result: results.at(-1), expected: template.expected };
    });
  }

  function backtest() {
    const policy = context();
    const results = SCENARIOS.map(template => {
      const events = scenarioEvents(template, 'backtest').map(normalizeEvent);
      const result = resultFor(events.at(-1), events.slice(0, -1), policy);
      return { id: template.id, name: template.name, expected: template.expected, actual: result.decision.action, score: result.decision.score };
    });
    const control = normalizeEvent({
      id: 'backtest-control', type: 'order_create', userId: 'ordinary-user', businessId: 'ordinary-order',
      timestamp: new Date().toISOString(), amount: 180, quantity: 1
    });
    const result = resultFor(control, [], policy);
    results.push({ id: 'control', name: '正常订单对照', expected: 'Pass', actual: result.decision.action, score: result.decision.score });
    return { results, matched: results.filter(item => item.actual === item.expected).length };
  }

  function queryCases(params) {
    const clauses = [];
    const args = [];
    const filters = { level: ['e.level', ['medium', 'high']], type: ['e.type', Object.keys(EVENT_TYPES)],
      state: ['c.state', ['pending', 'reviewing', 'resolved', 'archived']] };
    for (const [key, [column, values]] of Object.entries(filters)) {
      if (!params.get(key)) continue;
      check(values.includes(params.get(key)), '案件筛选条件无效');
      clauses.push(column + '=?');
      args.push(params.get(key));
    }
    for (const [key, comparator] of [['from', '>='], ['until', '<=']]) {
      if (!params.get(key)) continue;
      const time = Date.parse(params.get(key));
      check(Number.isFinite(time), '案件时间范围无效');
      clauses.push('c.created ' + comparator + ' ?');
      args.push(time);
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const page = Math.max(1, Math.min(100000, Number.parseInt(params.get('page'), 10) || 1));
    const total = get('SELECT COUNT(*) AS count FROM cases c JOIN events e ON e.id=c.eventId' + where, ...args).count;
    return { total, page, size: 8, cases: all(CASE_SELECT + where + ' ORDER BY c.created DESC,c.id DESC LIMIT 8 OFFSET ?', ...args, (page - 1) * 8).map(decodeCase) };
  }

  function detail(id) {
    const row = get(CASE_SELECT + ' WHERE c.id=?', id);
    check(row, '案件不存在', 404);
    const item = decodeCase(row);
    const history = historyFor(item.event);
    const earlier = history.filter(event => event.id !== item.event.id);
    const neighbors = entityFields.filter(field => field !== 'userId' && item.event[field]).map(field => {
      const matches = history.filter(event => event[field] === item.event[field]);
      const accounts = [...new Set(matches.map(event => event.userId))].filter(id => id !== item.event.userId);
      return { field, label: ENTITIES[field], value: item.event[field], accounts: accounts.slice(0, 8), count: accounts.length };
    });
    const previous = all('SELECT payload,result FROM events WHERE userId=? AND ts<? ORDER BY ts DESC LIMIT 12',
      item.event.userId, Date.parse(item.event.timestamp)).map(row => ({
      event: parse(row.payload), decision: parse(row.result).decision
    }));
    return {
      ...item, features: parse(row.result).features, priorFeatures: parse(row.result).priorFeatures ?? featureSnapshot(item.event, earlier, false),
      previous, neighbors, profile: {
        events24h: history.filter(event => event.userId === item.event.userId).length,
        cases: get('SELECT COUNT(*) AS count FROM cases c JOIN events e ON e.id=c.eventId WHERE e.userId=?', item.event.userId).count,
        list: matchList(item.event)
      },
      document: item.event.businessId ? all('SELECT type,ts,action FROM events WHERE businessId=? ORDER BY ts DESC LIMIT 12', item.event.businessId) : []
    };
  }

  function putList(raw) {
    check(raw && ['black', 'white', 'gray'].includes(raw.kind) && typeof raw.field === 'string'
      && Object.hasOwn(ENTITIES, raw.field), '名单类型或维度无效');
    const value = entityValue(raw.field, raw.value, true);
    check(raw.note == null || (typeof raw.note === 'string' && raw.note.length <= 500), '名单备注不能超过 500 字');
    const now = new Date().toISOString();
    run(`INSERT INTO watchlist (kind,field,value,note,created) VALUES (?,?,?,?,?)
      ON CONFLICT(kind,field,value) DO UPDATE SET note=excluded.note`, raw.kind, raw.field, value, (raw.note ?? '').trim(), now);
    return { kind: raw.kind, field: raw.field, value, note: (raw.note ?? '').trim() };
  }

  function transition(id, body, actor) {
    return transaction(() => {
      const row = get(CASE_SELECT + ' WHERE c.id=?', id);
      check(row, '案件不存在', 404);
      const item = decodeCase(row);
      if (body.action === 'claim') {
        check(item.state === 'pending', '案件已被领取', 409);
        run("UPDATE cases SET state='reviewing', assignee=? WHERE id=?", actor.name, id);
        audit(actor, 'case.claimed', id, {});
      } else if (body.action === 'archive') {
        check(item.state === 'resolved', '仅已处置案件可归档', 409);
        run("UPDATE cases SET state='archived' WHERE id=?", id);
        audit(actor, 'case.archived', id, {});
      } else {
        check(body.action === 'resolve' && ['pass', 'reject', 'blacklist'].includes(body.resolution), '处置结论无效');
        check(item.state === 'pending' || (item.state === 'reviewing' && item.assignee === actor.name), '案件已处置或由其他人员审核', 409);
        check(typeof body.reason === 'string' && body.reason.trim().length >= 2 && body.reason.trim().length <= 500, '请填写 2–500 字的处置原因');
        check(body.blockDevice == null || typeof body.blockDevice === 'boolean', '设备处置选项无效');
        const reason = body.reason.trim();
        const actions = [];
        if (item.event.businessId && item.event.type !== 'login') {
          const state = documentState(item.event, body.resolution === 'pass' ? 'Pass' : 'Reject');
          updateDocument(item.event, state, true);
          actions.push({ action: state, target: item.event.businessId });
        }
        if (body.resolution === 'blacklist') {
          actions.push({ action: 'blacklist', target: putList({ kind: 'black', field: 'userId', value: item.event.userId, note: reason }).value });
        }
        if (body.blockDevice && body.resolution !== 'pass' && item.event.deviceId) {
          actions.push({ action: 'device_blocked', target: putList({ kind: 'black', field: 'deviceId', value: item.event.deviceId, note: reason }).value });
        }
        run("UPDATE cases SET state='resolved',assignee=?,resolution=?,reason=?,actions=?,resolved=? WHERE id=?",
          actor.name, body.resolution, reason, json(actions), new Date().toISOString(), id);
        audit(actor, 'case.resolved', id, { resolution: body.resolution, reason, actions });
      }
      return detail(id);
    });
  }

  function metrics(range) {
    const days = range === '30d' ? 30 : range === '7d' ? 7 : 1;
    const size = days === 1 ? HOUR : days === 7 ? DAY : 2 * DAY;
    const bins = days * DAY / size;
    const until = Date.now();
    const since = until - days * DAY;
    const series = Array.from({ length: bins }, (_, index) => ({ at: since + index * size, total: 0, rejects: 0 }));
    const buckets = all(`SELECT CAST((ts-?)/? AS INTEGER) AS bucket, COUNT(*) AS total, SUM(action='Reject') AS rejects
      FROM events WHERE ts>? AND ts<=? GROUP BY bucket`, since, size, since, until);
    for (const item of buckets) Object.assign(series[Math.min(item.bucket, bins - 1)], { total: item.total, rejects: item.rejects });
    const counts = all('SELECT level,COUNT(*) AS count FROM events WHERE ts BETWEEN ? AND ? GROUP BY level', since, until);
    const current = get(`SELECT COUNT(*) AS total, COALESCE(SUM(action='Reject'),0) AS rejected
      FROM events WHERE ts BETWEEN ? AND ?`, since, until);
    const previous = get(`SELECT COUNT(*) AS total, COALESCE(SUM(action='Reject'),0) AS rejected
      FROM events WHERE ts>=? AND ts<?`, since - days * DAY, since);
    const saved = get(`SELECT COALESCE(SUM(amount),0) AS total FROM
      (SELECT MAX(e.amount) AS amount FROM events e JOIN business b ON e.businessId=b.id
        WHERE e.ts BETWEEN ? AND ? AND (
          (b.state='order_cancelled' AND e.type='order_create') OR (b.state='payment_blocked' AND e.type='order_pay')
          OR (b.state='coupon_denied' AND e.type='coupon_receive') OR (b.state='refund_denied' AND e.type='after_sale_apply')
        )
        GROUP BY e.businessId)`, since, until).total;
    const pending = get("SELECT COUNT(*) AS count FROM cases WHERE state IN ('pending','reviewing')").count;
    const ranking = all(`SELECT json_extract(h.value,'$.code') AS code, json_extract(h.value,'$.name') AS name,
      COUNT(*) AS count FROM events e, json_each(e.result,'$.decision.hits') h WHERE e.ts BETWEEN ? AND ?
      GROUP BY code,name ORDER BY count DESC,code LIMIT 5`, since, until);
    const recent = all('SELECT id,ts,type,userId,action,level,result FROM events ORDER BY ts DESC LIMIT 10').map(row => {
      const { caseId, decision } = parse(row.result);
      return { event: { id: row.id, timestamp: new Date(row.ts).toISOString(), type: row.type, userId: row.userId },
        decision: { action: row.action, level: row.level, score: decision.score }, caseId };
    });
    return { ...current, previous, saved, pending, counts, series, ranking, recent, at: until };
  }

  function settings(body, actor, scope) {
    return transaction(() => {
      const before = config();
      let next;
      if (scope === 'system') {
        check(typeof body.ingestionEnabled === 'boolean', '请指定接入状态');
        next = { ...before, ingestionEnabled: body.ingestionEnabled };
      } else {
        const { reviewAt, rejectAt, challengeOnLogin } = body;
        check(Number.isInteger(reviewAt) && Number.isInteger(rejectAt) && reviewAt >= 1 && rejectAt <= 100
          && reviewAt < rejectAt && typeof challengeOnLogin === 'boolean', '阈值应满足 1 ≤ 人审 < 拦截 ≤ 100');
        next = { ...before, reviewAt, rejectAt, challengeOnLogin };
      }
      putSetting('config', next);
      audit(actor, 'config.updated', scope, { before, after: next });
      return next;
    });
  }

  function saveRule(raw, actor, existing = null) {
    const rule = validateRule(raw);
    return transaction(() => {
      const previous = get('SELECT data FROM rules WHERE code=?', existing ?? rule.code);
      check(existing ? previous && rule.code === existing : !previous, existing ? '规则不存在或编码已修改' : '规则编码已存在', 409);
      run('INSERT INTO rules VALUES (?,?) ON CONFLICT(code) DO UPDATE SET data=excluded.data', rule.code, json(rule));
      audit(actor, existing ? 'rule.updated' : 'rule.created', rule.code, { before: previous ? parse(previous.data) : null, after: rule });
      return rule;
    });
  }

  return {
    seed, metrics, simulate, replay, backtest, queryCases, detail, transition, config, settings, rules, lists, saveRule, archiveEvidence,
    metadata: () => ({ types: EVENT_TYPES, features: FEATURES, entities: ENTITIES, model: model.version }),
    ingest: raw => transaction(() => record(raw)),
    templates: () => SCENARIOS.map(item => ({ id: item.id, name: item.name, expected: item.expected, summary: item.summary,
      event: scenarioEvents(item, 'preview').at(-1) })),
    addLists: (rows, actor) => {
      check(Array.isArray(rows) && rows.length > 0 && rows.length <= 200, '每次导入 1–200 条名单');
      return transaction(() => {
        const entries = rows.map(putList);
        audit(actor, 'list.upserted', 'watchlist', { entries });
        return entries;
      });
    },
    removeList: (id, actor) => transaction(() => {
      const item = get('SELECT * FROM watchlist WHERE id=?', id);
      check(item, '名单记录不存在', 404);
      run('DELETE FROM watchlist WHERE id=?', id);
      audit(actor, 'list.deleted', String(id), { item });
      return { id };
    }),
    removeRule: (code, actor) => transaction(() => {
      const item = get('SELECT data FROM rules WHERE code=?', code);
      check(item, '规则不存在', 404);
      run('DELETE FROM rules WHERE code=?', code);
      audit(actor, 'rule.deleted', code, { before: parse(item.data) });
      return { code };
    }),
    auditLog: before => ({
      records: all('SELECT * FROM audit WHERE sequence<? ORDER BY sequence DESC LIMIT 50', before)
        .map(row => ({ sequence: row.sequence, digest: row.digest, ...parse(row.payload) })),
      ...verifyAudit()
    })
  };
}
