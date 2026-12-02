import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  DAY,
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  ENTITY_FIELDS,
  HOUR,
  type Actor,
  type CaseResolution,
  type CaseState,
  type EntityField,
  type EventResult,
  type EventType,
  type RiskAction,
  type RiskEvent,
  type RiskLevel,
  type Role,
  type Rule,
  type WatchlistEntry,
  type WatchlistKind
} from '../engine/policy.js';
import {
  auditHash,
  type AuditRecord,
  type AuditVerifyResult,
  type CaseActionItem,
  type CaseQueryFilter,
  type CaseRow,
  type DashboardMetricsData,
  type HistoricalEventRecord,
  type RiskStore,
  type RuleVersionRecord,
  type UserRecord,
  type UserWithPassword,
  type WebhookDeliveryRecord,
  type WebhookEndpointRecord
} from './store.js';

const CASE_SELECT = `
  SELECT c.*, e.payload, COALESCE(a.result, e.result) AS result, e.level, e.type, e.action, b.state AS businessState
  FROM cases c
  JOIN events e ON e.id = c.eventId
  LEFT JOIN business b ON b.id = e.businessId
  LEFT JOIN event_evidence a ON a.eventId = e.id
`;

function mapCaseRow(row: Record<string, unknown>): CaseRow {
  return {
    id: String(row.id),
    eventId: String(row.eventId),
    state: row.state as CaseState,
    created: Number(row.created),
    assignee: (row.assignee as string | null) ?? null,
    resolution: (row.resolution as CaseResolution | null) ?? null,
    reason: (row.reason as string | null) ?? null,
    actions: JSON.parse((row.actions as string | null) ?? '[]') as CaseActionItem[],
    resolved: (row.resolved as string | null) ?? null,
    businessState: (row.businessState as string | null) ?? null,
    event: JSON.parse(String(row.payload)) as RiskEvent,
    result: JSON.parse(String(row.result)) as EventResult
  };
}

/**
 * Local/test SQLite adapter implementing the exact same async RiskStore interface as PgRiskStore.
 * Used when DATABASE_URL is not configured (e.g. unit/HTTP tests with :memory:).
 */
export class SqliteRiskStore implements RiskStore {
  readonly kind = 'sqlite' as const;
  readonly db: DatabaseSync;
  private recentVersion = -1;
  private recentFrom = 0;
  private txDepth = 0;

  constructor(path: string = ':memory:') {
    this.db = new DatabaseSync(path);
  }

  private get<T = Record<string, unknown>>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  private all<T = Record<string, unknown>>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }

  private run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }

  async init(): Promise<void> {
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA recursive_triggers = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA cache_size = -10000;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rules (code TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS rule_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ruleCode TEXT NOT NULL, version INTEGER NOT NULL,
        data TEXT NOT NULL, actor TEXT NOT NULL, createdAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS rule_versions_code ON rule_versions (ruleCode, version);
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, displayName TEXT NOT NULL,
        role TEXT NOT NULL, passwordHash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS webhook_endpoints (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL,
        events TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, createdAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY, endpointId TEXT NOT NULL, eventType TEXT NOT NULL, targetId TEXT NOT NULL,
        payload TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, lastError TEXT,
        createdAt TEXT NOT NULL, deliveredAt TEXT
      );
      CREATE TABLE IF NOT EXISTS watchlist (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, field TEXT NOT NULL,
        value TEXT NOT NULL, note TEXT NOT NULL, created TEXT NOT NULL,
        UNIQUE (kind, field, value)
      );
      CREATE INDEX IF NOT EXISTS watchlist_entity ON watchlist (field, value);
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, ts INTEGER NOT NULL, payload TEXT NOT NULL,
        userId TEXT NOT NULL, phone TEXT NOT NULL, ip TEXT NOT NULL, deviceId TEXT NOT NULL, address TEXT NOT NULL,
        businessId TEXT NOT NULL, amount REAL NOT NULL, action TEXT NOT NULL, level TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
      CREATE INDEX IF NOT EXISTS events_document ON events (businessId, ts);
      CREATE TABLE IF NOT EXISTS event_evidence (
        eventId TEXT PRIMARY KEY REFERENCES events(id), result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS evidence_pending (
        eventId TEXT PRIMARY KEY REFERENCES events(id)
      );
      CREATE TEMP TABLE IF NOT EXISTS recent_events (
        id TEXT PRIMARY KEY, ts INTEGER NOT NULL, payload TEXT NOT NULL,
        userId TEXT NOT NULL, phone TEXT NOT NULL, ip TEXT NOT NULL, deviceId TEXT NOT NULL, address TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS recent_events_ts ON recent_events (ts);
      CREATE TABLE IF NOT EXISTS cases (
        id TEXT PRIMARY KEY, eventId TEXT UNIQUE NOT NULL REFERENCES events(id),
        state TEXT NOT NULL, created INTEGER NOT NULL, assignee TEXT,
        resolution TEXT, reason TEXT, actions TEXT, resolved TEXT,
        version INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS cases_queue ON cases (state, created);
      CREATE TABLE IF NOT EXISTS business (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, updated TEXT NOT NULL, eventTs INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        sequence INTEGER PRIMARY KEY, previous TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
      BEGIN SELECT RAISE(ABORT, 'Audit records are append only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
      BEGIN SELECT RAISE(ABORT, 'Audit records are append only'); END;
    `);
    for (const field of ENTITY_FIELDS) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS events_${field} ON events (${field}, ts)`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS recent_events_${field} ON recent_events (${field}, ts)`);
    }
    await this.withTransaction(async tx => {
      if (!(await tx.getSetting<boolean>('schemaInitialized'))) {
        for (const rule of DEFAULT_RULES) await tx.upsertRule(rule, 'system');
        await tx.putSetting('config', DEFAULT_CONFIG);
        await tx.putSetting('schemaInitialized', true);
      }
      if (!(await tx.getSetting<boolean>('evidenceQueueInitialized'))) {
        this.run('INSERT OR IGNORE INTO evidence_pending SELECT id FROM events WHERE id NOT IN (SELECT eventId FROM event_evidence)');
        await tx.putSetting('evidenceQueueInitialized', true);
      }
    });
    this.refreshRecent();
  }

  async ping(): Promise<boolean> {
    try {
      this.get('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }

  async withTransaction<T>(operation: (tx: RiskStore) => Promise<T>): Promise<T> {
    if (this.txDepth > 0) {
      return operation(this);
    }
    this.txDepth++;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = await operation(this);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.recentVersion = -1;
      throw error;
    } finally {
      this.txDepth--;
    }
  }

  private refreshRecent(): void {
    const row = this.get<{ data_version: number }>('PRAGMA data_version');
    const version = row?.data_version ?? 0;
    if (version === this.recentVersion) return;
    this.db.exec('DELETE FROM recent_events');
    this.recentFrom = Date.now() - DAY - HOUR;
    this.run(
      'INSERT INTO recent_events SELECT id,ts,payload,userId,phone,ip,deviceId,address FROM events WHERE ts>=?',
      this.recentFrom
    );
    this.recentVersion = version;
  }

  private historyTable(from: number): 'recent_events' | 'events' {
    this.refreshRecent();
    return from >= this.recentFrom ? 'recent_events' : 'events';
  }

  async pruneRecent(): Promise<void> {
    this.recentFrom = Math.max(this.recentFrom, Date.now() - DAY - HOUR);
    this.run('DELETE FROM recent_events WHERE ts<?', this.recentFrom);
  }

  async getSetting<T>(key: string): Promise<T | null> {
    const row = this.get<{ value: string }>('SELECT value FROM settings WHERE name=?', key);
    return row ? (JSON.parse(row.value) as T) : null;
  }

  async putSetting<T>(key: string, value: T): Promise<void> {
    this.run(
      'INSERT INTO settings VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value',
      key,
      JSON.stringify(value)
    );
  }

  async listRules(): Promise<Rule[]> {
    return this.all<{ data: string }>('SELECT data FROM rules ORDER BY code').map(row => JSON.parse(row.data) as Rule);
  }

  async getRule(code: string): Promise<Rule | null> {
    const row = this.get<{ data: string }>('SELECT data FROM rules WHERE code=?', code);
    return row ? (JSON.parse(row.data) as Rule) : null;
  }

  async upsertRule(rule: Rule, actor = 'system'): Promise<void> {
    const prev = this.get<{ version: number }>('SELECT version FROM rules WHERE code=?', rule.code);
    const nextVersion = (prev?.version ?? 0) + 1;
    this.run(
      'INSERT INTO rules (code, data, version) VALUES (?,?,?) ON CONFLICT(code) DO UPDATE SET data=excluded.data, version=excluded.version',
      rule.code,
      JSON.stringify(rule),
      nextVersion
    );
    this.run(
      'INSERT INTO rule_versions (ruleCode, version, data, actor, createdAt) VALUES (?,?,?,?,?)',
      rule.code,
      nextVersion,
      JSON.stringify(rule),
      actor,
      new Date().toISOString()
    );
  }

  async deleteRule(code: string): Promise<boolean> {
    const res = this.run('DELETE FROM rules WHERE code=?', code);
    return Number(res.changes) > 0;
  }

  async listRuleVersions(code: string): Promise<RuleVersionRecord[]> {
    return this.all<{
      id: number;
      ruleCode: string;
      version: number;
      data: string;
      actor: string;
      createdAt: string;
    }>('SELECT * FROM rule_versions WHERE ruleCode=? ORDER BY version DESC LIMIT 50', code).map(r => ({
      ...r,
      data: JSON.parse(r.data) as Rule
    }));
  }

  async getRuleVersion(code: string, version: number): Promise<RuleVersionRecord | null> {
    const r = this.get<{
      id: number;
      ruleCode: string;
      version: number;
      data: string;
      actor: string;
      createdAt: string;
    }>('SELECT * FROM rule_versions WHERE ruleCode=? AND version=?', code, version);
    return r ? { ...r, data: JSON.parse(r.data) as Rule } : null;
  }

  async listWatchlist(): Promise<WatchlistEntry[]> {
    return this.all<WatchlistEntry>('SELECT * FROM watchlist ORDER BY id DESC');
  }

  async matchWatchlist(event: RiskEvent): Promise<WatchlistEntry[]> {
    const fields = ENTITY_FIELDS.filter(field => Boolean(event[field]));
    if (!fields.length) return [];
    const where = fields.map(() => '(field=? AND value=?)').join(' OR ');
    return this.all<WatchlistEntry>(
      `SELECT * FROM watchlist WHERE ${where} ORDER BY id DESC`,
      ...fields.flatMap(field => [field, event[field]])
    );
  }

  async upsertWatchlist(entry: {
    kind: WatchlistKind;
    field: EntityField;
    value: string;
    note: string;
    created: string;
  }): Promise<void> {
    this.run(
      `INSERT INTO watchlist (kind,field,value,note,created) VALUES (?,?,?,?,?)
       ON CONFLICT(kind,field,value) DO UPDATE SET note=excluded.note`,
      entry.kind,
      entry.field,
      entry.value,
      entry.note,
      entry.created
    );
  }

  async getWatchlistById(id: number): Promise<WatchlistEntry | null> {
    return this.get<WatchlistEntry>('SELECT * FROM watchlist WHERE id=?', id) ?? null;
  }

  async deleteWatchlistById(id: number): Promise<boolean> {
    const res = this.run('DELETE FROM watchlist WHERE id=?', id);
    return Number(res.changes) > 0;
  }

  async getEventWithResult(id: string): Promise<{ event: RiskEvent; result: EventResult } | null> {
    const row = this.get<{ payload: string; result: string }>(
      `SELECT e.payload, COALESCE(a.result, e.result) AS result
       FROM events e LEFT JOIN event_evidence a ON e.id=a.eventId WHERE e.id=?`,
      id
    );
    return row
      ? { event: JSON.parse(row.payload) as RiskEvent, result: JSON.parse(row.result) as EventResult }
      : null;
  }

  async findHistoryEvents(event: RiskEvent, sinceTs: number, untilTs: number): Promise<RiskEvent[]> {
    const fields = ENTITY_FIELDS.filter(field => Boolean(event[field]));
    if (!fields.length) return [];
    const table = this.historyTable(sinceTs);
    const query = fields
      .map(field => `SELECT payload FROM ${table} WHERE ${field}=? AND ts BETWEEN ? AND ?`)
      .join(' UNION ');
    return this.all<{ payload: string }>(
      query,
      ...fields.flatMap(field => [event[field], sinceTs, untilTs])
    ).map(row => JSON.parse(row.payload) as RiskEvent);
  }

  async insertEvent(event: RiskEvent, result: EventResult): Promise<void> {
    const ts = Date.parse(event.timestamp);
    this.run(
      'INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      event.id,
      event.type,
      ts,
      JSON.stringify(event),
      ...ENTITY_FIELDS.map(field => event[field]),
      event.businessId,
      event.amount,
      result.decision.action,
      result.decision.level,
      JSON.stringify(result)
    );
    this.run('INSERT INTO evidence_pending VALUES (?)', event.id);
    if (ts >= this.recentFrom) {
      this.run(
        'INSERT OR IGNORE INTO recent_events VALUES (?,?,?,?,?,?,?,?)',
        event.id,
        ts,
        JSON.stringify(event),
        ...ENTITY_FIELDS.map(field => event[field])
      );
    }
  }

  async getPendingEvidenceCount(): Promise<number> {
    return this.get<{ count: number }>('SELECT COUNT(*) AS count FROM evidence_pending')?.count ?? 0;
  }

  async archivePendingEvidence(batchSize: number): Promise<number> {
    await this.pruneRecent();
    if (!this.get('SELECT 1 FROM evidence_pending LIMIT 1')) return 0;
    return this.withTransaction(async () => {
      const rows = this.all<{ id: string; result: string }>(
        `SELECT e.id, e.result FROM evidence_pending p JOIN events e ON e.id=p.eventId
         ORDER BY p.rowid LIMIT ?`,
        batchSize
      );
      for (const row of rows) {
        const parsed = JSON.parse(row.result) as EventResult;
        const { decision, caseId } = parsed;
        const summary = {
          caseId,
          decision: {
            action: decision.action,
            level: decision.level,
            score: decision.score,
            hits: decision.hits.map(({ code, name }) => ({ code, name }))
          }
        };
        this.run('INSERT INTO event_evidence VALUES (?,?)', row.id, row.result);
        this.run('UPDATE events SET result=? WHERE id=?', JSON.stringify(summary), row.id);
        this.run('DELETE FROM evidence_pending WHERE eventId=?', row.id);
      }
      return rows.length;
    });
  }

  async findPreviousUserEvents(
    userId: string,
    beforeTs: number,
    limit: number
  ): Promise<Array<{ event: RiskEvent; decision: EventResult['decision'] }>> {
    return this.all<{ payload: string; result: string }>(
      'SELECT payload, result FROM events WHERE userId=? AND ts<? ORDER BY ts DESC LIMIT ?',
      userId,
      beforeTs,
      limit
    ).map(row => ({
      event: JSON.parse(row.payload) as RiskEvent,
      decision: (JSON.parse(row.result) as EventResult).decision
    }));
  }

  async findDocumentEvents(
    businessId: string,
    limit: number
  ): Promise<Array<{ type: EventType; ts: number; action: RiskAction }>> {
    return this.all<{ type: EventType; ts: number; action: RiskAction }>(
      'SELECT type, ts, action FROM events WHERE businessId=? ORDER BY ts DESC LIMIT ?',
      businessId,
      limit
    );
  }

  async insertCase(id: string, eventId: string, createdTs: number): Promise<void> {
    this.run("INSERT INTO cases (id,eventId,state,created,version) VALUES (?,?,'pending',?,1)", id, eventId, createdTs);
  }

  async queryCases(filter: CaseQueryFilter): Promise<{ total: number; rows: CaseRow[] }> {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (filter.level) {
      clauses.push('e.level=?');
      args.push(filter.level);
    }
    if (filter.type) {
      clauses.push('e.type=?');
      args.push(filter.type);
    }
    if (filter.state) {
      clauses.push('c.state=?');
      args.push(filter.state);
    }
    if (filter.from !== undefined) {
      clauses.push('c.created >= ?');
      args.push(filter.from);
    }
    if (filter.until !== undefined) {
      clauses.push('c.created <= ?');
      args.push(filter.until);
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const total =
      this.get<{ count: number }>('SELECT COUNT(*) AS count FROM cases c JOIN events e ON e.id=c.eventId' + where, ...args)
        ?.count ?? 0;
    const rows = this.all<Record<string, unknown>>(
      `${CASE_SELECT}${where} ORDER BY c.created DESC, c.id DESC LIMIT ? OFFSET ?`,
      ...args,
      filter.size,
      (filter.page - 1) * filter.size
    ).map(mapCaseRow);
    return { total, rows };
  }

  async getCaseById(id: string): Promise<CaseRow | null> {
    const row = this.get<Record<string, unknown>>(`${CASE_SELECT} WHERE c.id=?`, id);
    return row ? mapCaseRow(row) : null;
  }

  async countUserCases(userId: string): Promise<number> {
    return (
      this.get<{ count: number }>(
        'SELECT COUNT(*) AS count FROM cases c JOIN events e ON e.id=c.eventId WHERE e.userId=?',
        userId
      )?.count ?? 0
    );
  }

  async claimCase(id: string, assignee: string): Promise<boolean> {
    const res = this.run(
      "UPDATE cases SET state='reviewing', assignee=?, version=version+1 WHERE id=? AND state='pending'",
      assignee,
      id
    );
    return Number(res.changes) > 0;
  }

  async resolveCase(params: {
    id: string;
    assignee: string;
    resolution: CaseResolution;
    reason: string;
    actions: CaseActionItem[];
    resolvedAt: string;
  }): Promise<boolean> {
    const res = this.run(
      `UPDATE cases
       SET state='resolved', assignee=?, resolution=?, reason=?, actions=?, resolved=?, version=version+1
       WHERE id=? AND (state='pending' OR (state='reviewing' AND assignee=?))`,
      params.assignee,
      params.resolution,
      params.reason,
      JSON.stringify(params.actions),
      params.resolvedAt,
      params.id,
      params.assignee
    );
    return Number(res.changes) > 0;
  }

  async archiveCase(id: string): Promise<boolean> {
    const res = this.run("UPDATE cases SET state='archived', version=version+1 WHERE id=? AND state='resolved'", id);
    return Number(res.changes) > 0;
  }

  async upsertBusinessDocument(
    businessId: string,
    state: string,
    updatedIso: string,
    eventTs: number,
    manual: boolean
  ): Promise<void> {
    this.run(
      `INSERT INTO business VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE
       SET state=excluded.state, updated=excluded.updated, eventTs=MAX(business.eventTs, excluded.eventTs)
       WHERE ? OR (excluded.eventTs >= business.eventTs
         AND (business.state NOT IN ('order_cancelled','payment_blocked','risk_hold')
           OR excluded.state IN ('order_cancelled','payment_blocked','refund_denied')))`,
      businessId,
      state,
      updatedIso,
      eventTs,
      Number(manual)
    );
  }

  async getDashboardMetrics(params: {
    since: number;
    until: number;
    prevSince: number;
    bucketSize: number;
  }): Promise<DashboardMetricsData> {
    const { since, until, prevSince, bucketSize } = params;
    const buckets = this.all<{ bucket: number; total: number; rejects: number }>(
      `SELECT CAST((ts-?)/? AS INTEGER) AS bucket, COUNT(*) AS total, SUM(action='Reject') AS rejects
       FROM events WHERE ts>? AND ts<=? GROUP BY bucket`,
      since,
      bucketSize,
      since,
      until
    );
    const counts = this.all<{ level: RiskLevel; count: number }>(
      'SELECT level, COUNT(*) AS count FROM events WHERE ts BETWEEN ? AND ? GROUP BY level',
      since,
      until
    );
    const current = this.get<{ total: number; rejected: number }>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(action='Reject'), 0) AS rejected
       FROM events WHERE ts BETWEEN ? AND ?`,
      since,
      until
    ) ?? { total: 0, rejected: 0 };
    const previous = this.get<{ total: number; rejected: number }>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(action='Reject'), 0) AS rejected
       FROM events WHERE ts>=? AND ts<?`,
      prevSince,
      since
    ) ?? { total: 0, rejected: 0 };
    const saved =
      this.get<{ total: number }>(
        `SELECT COALESCE(SUM(amount), 0) AS total FROM (
           SELECT MAX(e.amount) AS amount FROM events e JOIN business b ON e.businessId=b.id
           WHERE e.ts BETWEEN ? AND ? AND (
             (b.state='order_cancelled' AND e.type='order_create') OR (b.state='payment_blocked' AND e.type='order_pay')
             OR (b.state='coupon_denied' AND e.type='coupon_receive') OR (b.state='refund_denied' AND e.type='after_sale_apply')
           )
           GROUP BY e.businessId
         )`,
        since,
        until
      )?.total ?? 0;
    const pending =
      this.get<{ count: number }>("SELECT COUNT(*) AS count FROM cases WHERE state IN ('pending','reviewing')")
        ?.count ?? 0;
    const ranking = this.all<{ code: string; name: string; count: number }>(
      `SELECT json_extract(h.value,'$.code') AS code, json_extract(h.value,'$.name') AS name,
       COUNT(*) AS count FROM events e, json_each(e.result,'$.decision.hits') h WHERE e.ts BETWEEN ? AND ?
       GROUP BY code,name ORDER BY count DESC,code LIMIT 5`,
      since,
      until
    );
    const recent = this.all<{
      id: string;
      ts: number;
      type: EventType;
      userId: string;
      action: RiskAction;
      level: RiskLevel;
      result: string;
    }>('SELECT id,ts,type,userId,action,level,result FROM events ORDER BY ts DESC LIMIT 10').map(row => ({
      ...row,
      result: JSON.parse(row.result) as { caseId?: string | null; decision: { score: number } }
    }));

    return { ...current, previous, saved, pending, counts, buckets, ranking, recent };
  }

  async appendAudit(
    actor: Actor,
    action: string,
    target: string,
    detail: Record<string, unknown>
  ): Promise<void> {
    const previous = this.get<{ digest: string }>('SELECT digest FROM audit ORDER BY sequence DESC LIMIT 1')?.digest ?? 'genesis';
    const payload = JSON.stringify({
      at: new Date().toISOString(),
      actor: actor.name,
      role: actor.role,
      action,
      target,
      detail
    });
    this.run('INSERT INTO audit (previous,digest,payload) VALUES (?, ?, ?)', previous, auditHash(previous, payload), payload);
  }

  async listAudit(beforeSequence: number, limit: number): Promise<AuditRecord[]> {
    return this.all<{ sequence: number; digest: string; payload: string }>(
      'SELECT * FROM audit WHERE sequence<? ORDER BY sequence DESC LIMIT ?',
      beforeSequence,
      limit
    ).map(row => ({
      sequence: row.sequence,
      digest: row.digest,
      ...(JSON.parse(row.payload) as Omit<AuditRecord, 'sequence' | 'digest'>)
    }));
  }

  async verifyAudit(): Promise<AuditVerifyResult> {
    let previous = 'genesis';
    let checked = 0;
    for (const raw of this.db.prepare('SELECT * FROM audit ORDER BY sequence').iterate()) {
      const row = raw as { sequence: number; previous: string; digest: string; payload: string };
      if (row.sequence !== checked + 1 || row.previous !== previous || row.digest !== auditHash(previous, row.payload)) {
        return { valid: false, checked, failedAt: row.sequence };
      }
      previous = row.digest;
      checked++;
    }
    return { valid: true, checked, head: previous };
  }

  async listEventsForBacktest(params: {
    from?: number;
    until?: number;
    limit: number;
  }): Promise<HistoricalEventRecord[]> {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (params.from !== undefined) {
      clauses.push('e.ts >= ?');
      args.push(params.from);
    }
    if (params.until !== undefined) {
      clauses.push('e.ts <= ?');
      args.push(params.until);
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const rows = this.all<{ payload: string; result: string; action: RiskAction }>(
      `SELECT e.payload, COALESCE(a.result, e.result) AS result, e.action
       FROM events e LEFT JOIN event_evidence a ON a.eventId = e.id
       ${where}
       ORDER BY e.ts DESC LIMIT ?`,
      ...args,
      params.limit
    );
    return rows
      .map(r => ({
        event: JSON.parse(r.payload) as RiskEvent,
        parsedResult: JSON.parse(r.result) as EventResult,
        action: r.action
      }))
      .filter(r => Boolean(r.parsedResult?.features))
      .map(r => ({
        event: r.event,
        features: r.parsedResult.features,
        action: r.action,
        score: r.parsedResult.decision.score
      }));
  }

  async createUser(input: {
    username: string;
    displayName: string;
    role: Role;
    passwordHash: string;
  }): Promise<UserRecord> {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    this.run(
      'INSERT INTO users (id, username, displayName, role, passwordHash, active, createdAt) VALUES (?,?,?,?,?,1,?)',
      id,
      input.username,
      input.displayName,
      input.role,
      input.passwordHash,
      createdAt
    );
    return { id, username: input.username, displayName: input.displayName, role: input.role, active: true, createdAt };
  }

  async findUserByUsername(username: string): Promise<UserWithPassword | null> {
    const r = this.get<{
      id: string;
      username: string;
      displayName: string;
      role: Role;
      passwordHash: string;
      active: number;
      createdAt: string;
    }>('SELECT * FROM users WHERE username=?', username);
    return r ? { ...r, active: Boolean(r.active) } : null;
  }

  async listUsers(): Promise<UserRecord[]> {
    return this.all<{
      id: string;
      username: string;
      displayName: string;
      role: Role;
      active: number;
      createdAt: string;
    }>('SELECT id, username, displayName, role, active, createdAt FROM users ORDER BY createdAt DESC').map(r => ({
      ...r,
      active: Boolean(r.active)
    }));
  }

  async updateUserActive(id: string, active: boolean): Promise<UserRecord | null> {
    const res = this.run('UPDATE users SET active=? WHERE id=?', active ? 1 : 0, id);
    if (!Number(res.changes)) return null;
    const r = this.get<{
      id: string;
      username: string;
      displayName: string;
      role: Role;
      active: number;
      createdAt: string;
    }>('SELECT id, username, displayName, role, active, createdAt FROM users WHERE id=?', id);
    return r ? { ...r, active: Boolean(r.active) } : null;
  }

  async listWebhookEndpoints(): Promise<WebhookEndpointRecord[]> {
    return this.all<{
      id: string;
      name: string;
      url: string;
      secret: string;
      events: string;
      enabled: number;
      createdAt: string;
    }>('SELECT * FROM webhook_endpoints ORDER BY createdAt DESC').map(r => ({
      ...r,
      events: JSON.parse(r.events) as string[],
      enabled: Boolean(r.enabled)
    }));
  }

  async createWebhookEndpoint(input: {
    name: string;
    url: string;
    secret: string;
    events: string[];
    enabled: boolean;
  }): Promise<WebhookEndpointRecord> {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    this.run(
      'INSERT INTO webhook_endpoints (id, name, url, secret, events, enabled, createdAt) VALUES (?,?,?,?,?,?,?)',
      id,
      input.name,
      input.url,
      input.secret,
      JSON.stringify(input.events),
      input.enabled ? 1 : 0,
      createdAt
    );
    return { id, ...input, createdAt };
  }

  async deleteWebhookEndpoint(id: string): Promise<boolean> {
    this.run('DELETE FROM webhook_deliveries WHERE endpointId=?', id);
    const res = this.run('DELETE FROM webhook_endpoints WHERE id=?', id);
    return Number(res.changes) > 0;
  }

  async recordWebhookDelivery(input: {
    endpointId: string;
    eventType: string;
    targetId: string;
    payload: Record<string, unknown>;
    status: 'delivered' | 'failed';
    attempts: number;
    lastError: string | null;
    deliveredAt: string | null;
  }): Promise<void> {
    this.run(
      `INSERT INTO webhook_deliveries (id, endpointId, eventType, targetId, payload, status, attempts, lastError, createdAt, deliveredAt)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(),
      input.endpointId,
      input.eventType,
      input.targetId,
      JSON.stringify(input.payload),
      input.status,
      input.attempts,
      input.lastError,
      new Date().toISOString(),
      input.deliveredAt
    );
  }

  async listWebhookDeliveries(limit: number): Promise<WebhookDeliveryRecord[]> {
    return this.all<{
      id: string;
      endpointId: string;
      eventType: string;
      targetId: string;
      payload: string;
      status: 'delivered' | 'failed';
      attempts: number;
      lastError: string | null;
      createdAt: string;
      deliveredAt: string | null;
    }>('SELECT * FROM webhook_deliveries ORDER BY createdAt DESC LIMIT ?', limit).map(r => ({
      ...r,
      payload: JSON.parse(r.payload) as Record<string, unknown>
    }));
  }
}
