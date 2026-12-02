import pg from 'pg';
import {
  DEFAULT_CONFIG,
  DEFAULT_RULES,
  ENTITY_FIELDS,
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

const { Pool } = pg;

type Queryable = pg.Pool | pg.PoolClient;

const ENTITY_COL: Record<EntityField, string> = {
  userId: 'user_id',
  phone: 'phone',
  ip: 'ip',
  deviceId: 'device_id',
  address: 'address'
};

const CASE_SELECT = `
  SELECT
    c.id,
    c.event_id AS "eventId",
    c.state,
    c.created,
    c.assignee,
    c.resolution,
    c.reason,
    c.actions,
    c.resolved,
    b.state AS "businessState",
    e.payload,
    COALESCE(a.result, e.result) AS result
  FROM cases c
  JOIN events e ON e.id = c.event_id
  LEFT JOIN business_documents b ON b.id = e.business_id
  LEFT JOIN event_evidence a ON a.event_id = e.id
`;

const PG_DDL = `
CREATE TABLE IF NOT EXISTS settings (
  name TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS rules (
  code TEXT PRIMARY KEY,
  data JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rule_versions (
  id SERIAL PRIMARY KEY,
  rule_code TEXT NOT NULL,
  version INTEGER NOT NULL,
  data JSONB NOT NULL,
  actor TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS rule_versions_code_idx ON rule_versions (rule_code, version);

CREATE TABLE IF NOT EXISTS watchlist (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  field TEXT NOT NULL,
  value TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created TEXT NOT NULL,
  UNIQUE (kind, field, value)
);
CREATE INDEX IF NOT EXISTS watchlist_entity_idx ON watchlist (field, value);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  ts BIGINT NOT NULL,
  payload JSONB NOT NULL,
  user_id TEXT NOT NULL,
  phone TEXT NOT NULL,
  ip TEXT NOT NULL,
  device_id TEXT NOT NULL,
  address TEXT NOT NULL,
  business_id TEXT NOT NULL,
  amount DOUBLE PRECISION NOT NULL,
  action TEXT NOT NULL,
  level TEXT NOT NULL,
  result JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS events_ts_idx ON events (ts);
CREATE INDEX IF NOT EXISTS events_document_idx ON events (business_id, ts);
CREATE INDEX IF NOT EXISTS events_user_idx ON events (user_id, ts);
CREATE INDEX IF NOT EXISTS events_phone_idx ON events (phone, ts);
CREATE INDEX IF NOT EXISTS events_ip_idx ON events (ip, ts);
CREATE INDEX IF NOT EXISTS events_device_idx ON events (device_id, ts);
CREATE INDEX IF NOT EXISTS events_address_idx ON events (address, ts);

CREATE TABLE IF NOT EXISTS event_evidence (
  event_id TEXT PRIMARY KEY REFERENCES events(id),
  result JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence_pending (
  seq SERIAL NOT NULL,
  event_id TEXT PRIMARY KEY REFERENCES events(id)
);

CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE REFERENCES events(id),
  state TEXT NOT NULL,
  created BIGINT NOT NULL,
  assignee TEXT,
  resolution TEXT,
  reason TEXT,
  actions JSONB,
  resolved TEXT,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS cases_queue_idx ON cases (state, created);

CREATE TABLE IF NOT EXISTS business_documents (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  updated TEXT NOT NULL,
  event_ts BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  sequence BIGSERIAL PRIMARY KEY,
  previous TEXT NOT NULL,
  digest TEXT NOT NULL,
  payload TEXT NOT NULL
);

CREATE OR REPLACE FUNCTION prevent_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Audit records are append only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_no_update ON audit_logs;
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_mutation();

DROP TRIGGER IF EXISTS audit_no_delete ON audit_logs;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_mutation();

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  events JSONB NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint_id UUID NOT NULL REFERENCES webhook_endpoints(id),
  event_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_status_idx ON webhook_deliveries (status, created_at);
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
    actions: (row.actions as CaseActionItem[] | null) ?? [],
    resolved: (row.resolved as string | null) ?? null,
    businessState: (row.businessState as string | null) ?? null,
    event: row.payload as RiskEvent,
    result: row.result as EventResult
  };
}

export class PgRiskStore implements RiskStore {
  readonly kind = 'postgres' as const;
  private readonly pool: pg.Pool;
  private readonly client: Queryable;
  private readonly inTx: boolean;

  constructor(poolOrUrl: string | pg.Pool, client?: pg.PoolClient) {
    this.pool = typeof poolOrUrl === 'string' ? new Pool({ connectionString: poolOrUrl }) : poolOrUrl;
    this.client = client ?? this.pool;
    this.inTx = Boolean(client);
  }

  async init(): Promise<void> {
    await this.pool.query(PG_DDL);
    await this.withTransaction(async tx => {
      const initialized = await tx.getSetting<boolean>('schemaInitialized');
      if (!initialized) {
        for (const rule of DEFAULT_RULES) {
          await tx.upsertRule(rule, 'system');
        }
        await tx.putSetting('config', DEFAULT_CONFIG);
        await tx.putSetting('schemaInitialized', true);
      }
      const queueInitialized = await tx.getSetting<boolean>('evidenceQueueInitialized');
      if (!queueInitialized) {
        await (tx as PgRiskStore).client.query(`
          INSERT INTO evidence_pending (event_id)
          SELECT id FROM events
          WHERE id NOT IN (SELECT event_id FROM event_evidence)
          ON CONFLICT (event_id) DO NOTHING
        `);
        await tx.putSetting('evidenceQueueInitialized', true);
      }
    });
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (!this.inTx) {
      await this.pool.end();
    }
  }

  async withTransaction<T>(operation: (tx: RiskStore) => Promise<T>): Promise<T> {
    if (this.inTx) {
      return operation(this);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const txStore = new PgRiskStore(this.pool, client);
      const result = await operation(txStore);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getSetting<T>(key: string): Promise<T | null> {
    const res = await this.client.query<{ value: T }>('SELECT value FROM settings WHERE name = $1', [key]);
    return res.rows[0]?.value ?? null;
  }

  async putSetting<T>(key: string, value: T): Promise<void> {
    await this.client.query(
      `INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`,
      [key, JSON.stringify(value)]
    );
  }

  async listRules(): Promise<Rule[]> {
    const res = await this.client.query<{ data: Rule }>('SELECT data FROM rules ORDER BY code');
    return res.rows.map(row => row.data);
  }

  async getRule(code: string): Promise<Rule | null> {
    const res = await this.client.query<{ data: Rule }>('SELECT data FROM rules WHERE code = $1', [code]);
    return res.rows[0]?.data ?? null;
  }

  async upsertRule(rule: Rule, actor: string): Promise<void> {
    const res = await this.client.query<{ version: number }>(
      `INSERT INTO rules (code, data, version, updated_at)
       VALUES ($1, $2::jsonb, 1, NOW())
       ON CONFLICT (code) DO UPDATE
         SET data = EXCLUDED.data, version = rules.version + 1, updated_at = NOW()
       RETURNING version`,
      [rule.code, JSON.stringify(rule)]
    );
    const version = res.rows[0]?.version ?? 1;
    await this.client.query(
      'INSERT INTO rule_versions (rule_code, version, data, actor) VALUES ($1, $2, $3::jsonb, $4)',
      [rule.code, version, JSON.stringify(rule), actor]
    );
  }

  async deleteRule(code: string): Promise<boolean> {
    const res = await this.client.query('DELETE FROM rules WHERE code = $1', [code]);
    return (res.rowCount ?? 0) > 0;
  }

  async listRuleVersions(code: string): Promise<RuleVersionRecord[]> {
    const res = await this.client.query<{
      id: number;
      rule_code: string;
      version: number;
      data: Rule;
      actor: string;
      created_at: Date;
    }>(
      'SELECT id, rule_code, version, data, actor, created_at FROM rule_versions WHERE rule_code = $1 ORDER BY version DESC LIMIT 50',
      [code]
    );
    return res.rows.map(r => ({
      id: r.id,
      ruleCode: r.rule_code,
      version: r.version,
      data: r.data,
      actor: r.actor,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    }));
  }

  async getRuleVersion(code: string, version: number): Promise<RuleVersionRecord | null> {
    const res = await this.client.query<{
      id: number;
      rule_code: string;
      version: number;
      data: Rule;
      actor: string;
      created_at: Date;
    }>(
      'SELECT id, rule_code, version, data, actor, created_at FROM rule_versions WHERE rule_code = $1 AND version = $2',
      [code, version]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      ruleCode: r.rule_code,
      version: r.version,
      data: r.data,
      actor: r.actor,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    };
  }

  async listWatchlist(): Promise<WatchlistEntry[]> {
    const res = await this.client.query<WatchlistEntry>(
      'SELECT id, kind, field, value, note, created FROM watchlist ORDER BY id DESC'
    );
    return res.rows;
  }

  async matchWatchlist(event: RiskEvent): Promise<WatchlistEntry[]> {
    const fields = ENTITY_FIELDS.filter(field => Boolean(event[field]));
    if (!fields.length) return [];
    const conditions: string[] = [];
    const args: unknown[] = [];
    fields.forEach((field, idx) => {
      const p1 = idx * 2 + 1;
      const p2 = idx * 2 + 2;
      conditions.push(`(field = $${p1} AND value = $${p2})`);
      args.push(field, event[field]);
    });
    const res = await this.client.query<WatchlistEntry>(
      `SELECT id, kind, field, value, note, created FROM watchlist WHERE ${conditions.join(' OR ')} ORDER BY id DESC`,
      args
    );
    return res.rows;
  }

  async upsertWatchlist(entry: {
    kind: WatchlistKind;
    field: EntityField;
    value: string;
    note: string;
    created: string;
  }): Promise<void> {
    await this.client.query(
      `INSERT INTO watchlist (kind, field, value, note, created)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (kind, field, value) DO UPDATE SET note = EXCLUDED.note`,
      [entry.kind, entry.field, entry.value, entry.note, entry.created]
    );
  }

  async getWatchlistById(id: number): Promise<WatchlistEntry | null> {
    const res = await this.client.query<WatchlistEntry>(
      'SELECT id, kind, field, value, note, created FROM watchlist WHERE id = $1',
      [id]
    );
    return res.rows[0] ?? null;
  }

  async deleteWatchlistById(id: number): Promise<boolean> {
    const res = await this.client.query('DELETE FROM watchlist WHERE id = $1', [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async getEventWithResult(id: string): Promise<{ event: RiskEvent; result: EventResult } | null> {
    const res = await this.client.query<{ payload: RiskEvent; result: EventResult }>(
      `SELECT e.payload, COALESCE(a.result, e.result) AS result
       FROM events e
       LEFT JOIN event_evidence a ON a.event_id = e.id
       WHERE e.id = $1`,
      [id]
    );
    const row = res.rows[0];
    return row ? { event: row.payload, result: row.result } : null;
  }

  async findHistoryEvents(event: RiskEvent, sinceTs: number, untilTs: number): Promise<RiskEvent[]> {
    const fields = ENTITY_FIELDS.filter(field => Boolean(event[field]));
    if (!fields.length) return [];
    const args: unknown[] = [sinceTs, untilTs];
    const branches = fields.map(field => {
      args.push(event[field]);
      const paramIndex = args.length;
      return `SELECT id, payload FROM events WHERE ${ENTITY_COL[field]} = $${paramIndex} AND ts BETWEEN $1 AND $2`;
    });
    const sql = `SELECT DISTINCT ON (id) payload FROM (${branches.join(' UNION ALL ')}) sub`;
    const res = await this.client.query<{ payload: RiskEvent }>(sql, args);
    return res.rows.map(row => row.payload);
  }

  async insertEvent(event: RiskEvent, result: EventResult): Promise<void> {
    const ts = Date.parse(event.timestamp);
    await this.client.query(
      `INSERT INTO events (
        id, type, ts, payload, user_id, phone, ip, device_id, address,
        business_id, amount, action, level, result
      ) VALUES (
        $1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9,
        $10, $11, $12, $13, $14::jsonb
      )`,
      [
        event.id,
        event.type,
        ts,
        JSON.stringify(event),
        event.userId,
        event.phone,
        event.ip,
        event.deviceId,
        event.address,
        event.businessId,
        event.amount,
        result.decision.action,
        result.decision.level,
        JSON.stringify(result)
      ]
    );
    await this.client.query('INSERT INTO evidence_pending (event_id) VALUES ($1)', [event.id]);
  }

  async getPendingEvidenceCount(): Promise<number> {
    const res = await this.client.query<{ count: string }>('SELECT COUNT(*) AS count FROM evidence_pending');
    return Number(res.rows[0]?.count ?? 0);
  }

  async archivePendingEvidence(batchSize: number): Promise<number> {
    return this.withTransaction(async tx => {
      const client = (tx as PgRiskStore).client;
      const rows = await client.query<{ id: string; result: EventResult }>(
        `SELECT e.id, e.result
         FROM evidence_pending p
         JOIN events e ON e.id = p.event_id
         ORDER BY p.seq
         LIMIT $1
         FOR UPDATE OF p SKIP LOCKED`,
        [batchSize]
      );
      if (!rows.rows.length) return 0;
      for (const row of rows.rows) {
        const { decision, caseId } = row.result;
        const summary = {
          caseId,
          decision: {
            action: decision.action,
            level: decision.level,
            score: decision.score,
            hits: decision.hits.map(({ code, name }) => ({ code, name }))
          }
        };
        await client.query(
          'INSERT INTO event_evidence (event_id, result) VALUES ($1, $2::jsonb) ON CONFLICT (event_id) DO NOTHING',
          [row.id, JSON.stringify(row.result)]
        );
        await client.query('UPDATE events SET result = $1::jsonb WHERE id = $2', [
          JSON.stringify(summary),
          row.id
        ]);
        await client.query('DELETE FROM evidence_pending WHERE event_id = $1', [row.id]);
      }
      return rows.rows.length;
    });
  }

  async findPreviousUserEvents(
    userId: string,
    beforeTs: number,
    limit: number
  ): Promise<Array<{ event: RiskEvent; decision: EventResult['decision'] }>> {
    const res = await this.client.query<{ payload: RiskEvent; result: EventResult }>(
      `SELECT payload, result FROM events
       WHERE user_id = $1 AND ts < $2
       ORDER BY ts DESC LIMIT $3`,
      [userId, beforeTs, limit]
    );
    return res.rows.map(row => ({ event: row.payload, decision: row.result.decision }));
  }

  async findDocumentEvents(
    businessId: string,
    limit: number
  ): Promise<Array<{ type: EventType; ts: number; action: RiskAction }>> {
    const res = await this.client.query<{ type: EventType; ts: string; action: RiskAction }>(
      `SELECT type, ts, action FROM events
       WHERE business_id = $1
       ORDER BY ts DESC LIMIT $2`,
      [businessId, limit]
    );
    return res.rows.map(row => ({ type: row.type, ts: Number(row.ts), action: row.action }));
  }

  async insertCase(id: string, eventId: string, createdTs: number): Promise<void> {
    await this.client.query(
      "INSERT INTO cases (id, event_id, state, created, version) VALUES ($1, $2, 'pending', $3, 1)",
      [id, eventId, createdTs]
    );
  }

  async queryCases(filter: CaseQueryFilter): Promise<{ total: number; rows: CaseRow[] }> {
    const clauses: string[] = [];
    const args: unknown[] = [];
    if (filter.level) {
      args.push(filter.level);
      clauses.push(`e.level = $${args.length}`);
    }
    if (filter.type) {
      args.push(filter.type);
      clauses.push(`e.type = $${args.length}`);
    }
    if (filter.state) {
      args.push(filter.state);
      clauses.push(`c.state = $${args.length}`);
    }
    if (filter.from !== undefined) {
      args.push(filter.from);
      clauses.push(`c.created >= $${args.length}`);
    }
    if (filter.until !== undefined) {
      args.push(filter.until);
      clauses.push(`c.created <= $${args.length}`);
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    const countRes = await this.client.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM cases c JOIN events e ON e.id = c.event_id${where}`,
      args
    );
    const total = Number(countRes.rows[0]?.count ?? 0);
    const offset = (filter.page - 1) * filter.size;
    const rowsRes = await this.client.query<Record<string, unknown>>(
      `${CASE_SELECT}${where} ORDER BY c.created DESC, c.id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
      [...args, filter.size, offset]
    );
    return { total, rows: rowsRes.rows.map(mapCaseRow) };
  }

  async getCaseById(id: string): Promise<CaseRow | null> {
    const res = await this.client.query<Record<string, unknown>>(`${CASE_SELECT} WHERE c.id = $1`, [id]);
    return res.rows[0] ? mapCaseRow(res.rows[0]) : null;
  }

  async countUserCases(userId: string): Promise<number> {
    const res = await this.client.query<{ count: string }>(
      'SELECT COUNT(*) AS count FROM cases c JOIN events e ON e.id = c.event_id WHERE e.user_id = $1',
      [userId]
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  async claimCase(id: string, assignee: string): Promise<boolean> {
    const res = await this.client.query(
      `UPDATE cases
       SET state = 'reviewing', assignee = $1, version = version + 1
       WHERE id = $2 AND state = 'pending'`,
      [assignee, id]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async resolveCase(params: {
    id: string;
    assignee: string;
    resolution: CaseResolution;
    reason: string;
    actions: CaseActionItem[];
    resolvedAt: string;
  }): Promise<boolean> {
    const res = await this.client.query(
      `UPDATE cases
       SET state = 'resolved',
           assignee = $1,
           resolution = $2,
           reason = $3,
           actions = $4::jsonb,
           resolved = $5,
           version = version + 1
       WHERE id = $6 AND (state = 'pending' OR (state = 'reviewing' AND assignee = $1))`,
      [
        params.assignee,
        params.resolution,
        params.reason,
        JSON.stringify(params.actions),
        params.resolvedAt,
        params.id
      ]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async archiveCase(id: string): Promise<boolean> {
    const res = await this.client.query(
      `UPDATE cases
       SET state = 'archived', version = version + 1
       WHERE id = $1 AND state = 'resolved'`,
      [id]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async upsertBusinessDocument(
    businessId: string,
    state: string,
    updatedIso: string,
    eventTs: number,
    manual: boolean
  ): Promise<void> {
    await this.client.query(
      `INSERT INTO business_documents (id, state, updated, event_ts)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE
       SET state = EXCLUDED.state,
           updated = EXCLUDED.updated,
           event_ts = GREATEST(business_documents.event_ts, EXCLUDED.event_ts)
       WHERE $5::boolean OR (
         EXCLUDED.event_ts >= business_documents.event_ts
         AND (
           business_documents.state NOT IN ('order_cancelled', 'payment_blocked', 'risk_hold')
           OR EXCLUDED.state IN ('order_cancelled', 'payment_blocked', 'refund_denied')
         )
       )`,
      [businessId, state, updatedIso, eventTs, manual]
    );
  }

  async getDashboardMetrics(params: {
    since: number;
    until: number;
    prevSince: number;
    bucketSize: number;
  }): Promise<DashboardMetricsData> {
    const { since, until, prevSince, bucketSize } = params;
    const [bucketsRes, countsRes, currentRes, prevRes, savedRes, pendingRes, rankingRes, recentRes] =
      await Promise.all([
        this.client.query<{ bucket: string; total: string; rejects: string }>(
          `SELECT FLOOR((ts - $1)::numeric / $2)::int AS bucket,
                  COUNT(*) AS total,
                  COUNT(*) FILTER (WHERE action = 'Reject') AS rejects
           FROM events
           WHERE ts > $1 AND ts <= $3
           GROUP BY bucket`,
          [since, bucketSize, until]
        ),
        this.client.query<{ level: RiskLevel; count: string }>(
          'SELECT level, COUNT(*) AS count FROM events WHERE ts BETWEEN $1 AND $2 GROUP BY level',
          [since, until]
        ),
        this.client.query<{ total: string; rejected: string }>(
          `SELECT COUNT(*) AS total,
                  COALESCE(COUNT(*) FILTER (WHERE action = 'Reject'), 0) AS rejected
           FROM events WHERE ts BETWEEN $1 AND $2`,
          [since, until]
        ),
        this.client.query<{ total: string; rejected: string }>(
          `SELECT COUNT(*) AS total,
                  COALESCE(COUNT(*) FILTER (WHERE action = 'Reject'), 0) AS rejected
           FROM events WHERE ts >= $1 AND ts < $2`,
          [prevSince, since]
        ),
        this.client.query<{ total: string }>(
          `SELECT COALESCE(SUM(amount), 0) AS total FROM (
             SELECT MAX(e.amount) AS amount
             FROM events e
             JOIN business_documents b ON e.business_id = b.id
             WHERE e.ts BETWEEN $1 AND $2 AND (
               (b.state = 'order_cancelled' AND e.type = 'order_create')
               OR (b.state = 'payment_blocked' AND e.type = 'order_pay')
               OR (b.state = 'coupon_denied' AND e.type = 'coupon_receive')
               OR (b.state = 'refund_denied' AND e.type = 'after_sale_apply')
             )
             GROUP BY e.business_id
           ) s`,
          [since, until]
        ),
        this.client.query<{ count: string }>(
          "SELECT COUNT(*) AS count FROM cases WHERE state IN ('pending', 'reviewing')"
        ),
        this.client.query<{ code: string; name: string; count: string }>(
          `SELECT h->>'code' AS code, h->>'name' AS name, COUNT(*) AS count
           FROM events e, jsonb_array_elements(e.result->'decision'->'hits') h
           WHERE e.ts BETWEEN $1 AND $2
           GROUP BY code, name
           ORDER BY count DESC, code
           LIMIT 5`,
          [since, until]
        ),
        this.client.query<{
          id: string;
          ts: string;
          type: EventType;
          user_id: string;
          action: RiskAction;
          level: RiskLevel;
          result: { caseId?: string | null; decision: { score: number } };
        }>('SELECT id, ts, type, user_id, action, level, result FROM events ORDER BY ts DESC LIMIT 10')
      ]);

    return {
      total: Number(currentRes.rows[0]?.total ?? 0),
      rejected: Number(currentRes.rows[0]?.rejected ?? 0),
      previous: {
        total: Number(prevRes.rows[0]?.total ?? 0),
        rejected: Number(prevRes.rows[0]?.rejected ?? 0)
      },
      saved: Number(savedRes.rows[0]?.total ?? 0),
      pending: Number(pendingRes.rows[0]?.count ?? 0),
      counts: countsRes.rows.map(r => ({ level: r.level, count: Number(r.count) })),
      buckets: bucketsRes.rows.map(r => ({
        bucket: Number(r.bucket),
        total: Number(r.total),
        rejects: Number(r.rejects)
      })),
      ranking: rankingRes.rows.map(r => ({ code: r.code, name: r.name, count: Number(r.count) })),
      recent: recentRes.rows.map(r => ({
        id: r.id,
        ts: Number(r.ts),
        type: r.type,
        userId: r.user_id,
        action: r.action,
        level: r.level,
        result: r.result
      }))
    };
  }

  async appendAudit(
    actor: Actor,
    action: string,
    target: string,
    detail: Record<string, unknown>
  ): Promise<void> {
    // Advisory lock serializes hash-chain head calculation under concurrent transactions
    await this.client.query('SELECT pg_advisory_xact_lock(72839104)');
    const prevRes = await this.client.query<{ digest: string }>(
      'SELECT digest FROM audit_logs ORDER BY sequence DESC LIMIT 1'
    );
    const previous = prevRes.rows[0]?.digest ?? 'genesis';
    const payload = JSON.stringify({
      at: new Date().toISOString(),
      actor: actor.name,
      role: actor.role,
      action,
      target,
      detail
    });
    await this.client.query(
      'INSERT INTO audit_logs (previous, digest, payload) VALUES ($1, $2, $3)',
      [previous, auditHash(previous, payload), payload]
    );
  }

  async listAudit(beforeSequence: number, limit: number): Promise<AuditRecord[]> {
    const res = await this.client.query<{ sequence: string; digest: string; payload: string }>(
      'SELECT sequence, digest, payload FROM audit_logs WHERE sequence < $1 ORDER BY sequence DESC LIMIT $2',
      [beforeSequence, limit]
    );
    return res.rows.map(row => ({
      sequence: Number(row.sequence),
      digest: row.digest,
      ...(JSON.parse(row.payload) as Omit<AuditRecord, 'sequence' | 'digest'>)
    }));
  }

  async verifyAudit(): Promise<AuditVerifyResult> {
    const res = await this.client.query<{
      sequence: string;
      previous: string;
      digest: string;
      payload: string;
    }>('SELECT sequence, previous, digest, payload FROM audit_logs ORDER BY sequence');
    let previous = 'genesis';
    let checked = 0;
    for (const row of res.rows) {
      const seq = Number(row.sequence);
      if (seq !== checked + 1 || row.previous !== previous || row.digest !== auditHash(previous, row.payload)) {
        return { valid: false, checked, failedAt: seq };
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
    const args: unknown[] = [];
    if (params.from !== undefined) {
      args.push(params.from);
      clauses.push(`e.ts >= $${args.length}`);
    }
    if (params.until !== undefined) {
      args.push(params.until);
      clauses.push(`e.ts <= $${args.length}`);
    }
    const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
    args.push(params.limit);
    const res = await this.client.query<{
      payload: RiskEvent;
      result: EventResult;
      action: RiskAction;
    }>(
      `SELECT e.payload, COALESCE(a.result, e.result) AS result, e.action
       FROM events e
       LEFT JOIN event_evidence a ON a.event_id = e.id
       ${where}
       ORDER BY e.ts DESC
       LIMIT $${args.length}`,
      args
    );
    return res.rows
      .filter(r => Boolean(r.result?.features))
      .map(r => ({
        event: r.payload,
        features: r.result.features,
        action: r.action,
        score: r.result.decision.score
      }));
  }

  async createUser(input: {
    username: string;
    displayName: string;
    role: Role;
    passwordHash: string;
  }): Promise<UserRecord> {
    const res = await this.client.query<{
      id: string;
      username: string;
      display_name: string;
      role: Role;
      active: boolean;
      created_at: Date;
    }>(
      `INSERT INTO users (username, display_name, role, password_hash, active)
       VALUES ($1, $2, $3, $4, TRUE)
       RETURNING id, username, display_name, role, active, created_at`,
      [input.username, input.displayName, input.role, input.passwordHash]
    );
    const r = res.rows[0]!;
    return {
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      role: r.role,
      active: r.active,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    };
  }

  async findUserByUsername(username: string): Promise<UserWithPassword | null> {
    const res = await this.client.query<{
      id: string;
      username: string;
      display_name: string;
      role: Role;
      password_hash: string;
      active: boolean;
      created_at: Date;
    }>(
      'SELECT id, username, display_name, role, password_hash, active, created_at FROM users WHERE username = $1',
      [username]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      role: r.role,
      passwordHash: r.password_hash,
      active: r.active,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    };
  }

  async listUsers(): Promise<UserRecord[]> {
    const res = await this.client.query<{
      id: string;
      username: string;
      display_name: string;
      role: Role;
      active: boolean;
      created_at: Date;
    }>('SELECT id, username, display_name, role, active, created_at FROM users ORDER BY created_at DESC');
    return res.rows.map(r => ({
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      role: r.role,
      active: r.active,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    }));
  }

  async updateUserActive(id: string, active: boolean): Promise<UserRecord | null> {
    const res = await this.client.query<{
      id: string;
      username: string;
      display_name: string;
      role: Role;
      active: boolean;
      created_at: Date;
    }>(
      `UPDATE users SET active = $1 WHERE id = $2
       RETURNING id, username, display_name, role, active, created_at`,
      [active, id]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      username: r.username,
      displayName: r.display_name,
      role: r.role,
      active: r.active,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    };
  }

  async listWebhookEndpoints(): Promise<WebhookEndpointRecord[]> {
    const res = await this.client.query<{
      id: string;
      name: string;
      url: string;
      secret: string;
      events: string[];
      enabled: boolean;
      created_at: Date;
    }>('SELECT id, name, url, secret, events, enabled, created_at FROM webhook_endpoints ORDER BY created_at DESC');
    return res.rows.map(r => ({
      id: r.id,
      name: r.name,
      url: r.url,
      secret: r.secret,
      events: r.events,
      enabled: r.enabled,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    }));
  }

  async createWebhookEndpoint(input: {
    name: string;
    url: string;
    secret: string;
    events: string[];
    enabled: boolean;
  }): Promise<WebhookEndpointRecord> {
    const res = await this.client.query<{
      id: string;
      name: string;
      url: string;
      secret: string;
      events: string[];
      enabled: boolean;
      created_at: Date;
    }>(
      `INSERT INTO webhook_endpoints (name, url, secret, events, enabled)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING id, name, url, secret, events, enabled, created_at`,
      [input.name, input.url, input.secret, JSON.stringify(input.events), input.enabled]
    );
    const r = res.rows[0]!;
    return {
      id: r.id,
      name: r.name,
      url: r.url,
      secret: r.secret,
      events: r.events,
      enabled: r.enabled,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    };
  }

  async deleteWebhookEndpoint(id: string): Promise<boolean> {
    await this.client.query('DELETE FROM webhook_deliveries WHERE endpoint_id = $1', [id]);
    const res = await this.client.query('DELETE FROM webhook_endpoints WHERE id = $1', [id]);
    return (res.rowCount ?? 0) > 0;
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
    await this.client.query(
      `INSERT INTO webhook_deliveries (endpoint_id, event_type, target_id, payload, status, attempts, last_error, delivered_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
      [
        input.endpointId,
        input.eventType,
        input.targetId,
        JSON.stringify(input.payload),
        input.status,
        input.attempts,
        input.lastError,
        input.deliveredAt
      ]
    );
  }

  async listWebhookDeliveries(limit: number): Promise<WebhookDeliveryRecord[]> {
    const res = await this.client.query<{
      id: string;
      endpoint_id: string;
      event_type: string;
      target_id: string;
      payload: Record<string, unknown>;
      status: 'delivered' | 'failed';
      attempts: number;
      last_error: string | null;
      created_at: Date;
      delivered_at: Date | null;
    }>(
      'SELECT id, endpoint_id, event_type, target_id, payload, status, attempts, last_error, created_at, delivered_at FROM webhook_deliveries ORDER BY created_at DESC LIMIT $1',
      [limit]
    );
    return res.rows.map(r => ({
      id: r.id,
      endpointId: r.endpoint_id,
      eventType: r.event_type,
      targetId: r.target_id,
      payload: r.payload,
      status: r.status,
      attempts: r.attempts,
      lastError: r.last_error,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      deliveredAt: r.delivered_at
        ? r.delivered_at instanceof Date
          ? r.delivered_at.toISOString()
          : String(r.delivered_at)
        : null
    }));
  }
}
