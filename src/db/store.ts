import { createHash } from 'node:crypto';
import type {
  Actor,
  CaseResolution,
  CaseState,
  EntityField,
  EventResult,
  EventType,
  FeatureSnapshot,
  RiskAction,
  RiskEvent,
  RiskLevel,
  Role,
  Rule,
  WatchlistEntry,
  WatchlistKind
} from '../engine/policy.js';

export const auditHash = (previous: string, payload: string): string =>
  createHash('sha256')
    .update(previous + '\n' + payload)
    .digest('hex');

export interface CaseActionItem {
  action: string;
  target: string;
}

export interface CaseRow {
  id: string;
  eventId: string;
  state: CaseState;
  created: number;
  assignee: string | null;
  resolution: CaseResolution | null;
  reason: string | null;
  actions: CaseActionItem[];
  resolved: string | null;
  businessState: string | null;
  event: RiskEvent;
  result: EventResult;
}

export interface CaseQueryFilter {
  level?: 'medium' | 'high';
  type?: EventType;
  state?: CaseState;
  from?: number;
  until?: number;
  page: number;
  size: number;
}

export interface AuditRecord {
  sequence: number;
  digest: string;
  at: string;
  actor: string;
  role: string;
  action: string;
  target: string;
  detail: Record<string, unknown>;
}

export interface AuditVerifyResult {
  valid: boolean;
  checked: number;
  head?: string;
  failedAt?: number;
}

export interface RuleVersionRecord {
  id: number;
  ruleCode: string;
  version: number;
  data: Rule;
  actor: string;
  createdAt: string;
}

export interface UserRecord {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  active: boolean;
  createdAt: string;
}

export interface UserWithPassword extends UserRecord {
  passwordHash: string;
}

export interface WebhookEndpointRecord {
  id: string;
  name: string;
  url: string;
  secret: string;
  events: string[];
  enabled: boolean;
  createdAt: string;
}

export interface WebhookDeliveryRecord {
  id: string;
  endpointId: string;
  eventType: string;
  targetId: string;
  payload: Record<string, unknown>;
  status: 'delivered' | 'failed';
  attempts: number;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface HistoricalEventRecord {
  event: RiskEvent;
  features: FeatureSnapshot;
  action: RiskAction;
  score: number;
}

export interface DashboardMetricsData {
  total: number;
  rejected: number;
  previous: { total: number; rejected: number };
  saved: number;
  pending: number;
  counts: Array<{ level: RiskLevel; count: number }>;
  buckets: Array<{ bucket: number; total: number; rejects: number }>;
  ranking: Array<{ code: string; name: string; count: number }>;
  recent: Array<{
    id: string;
    ts: number;
    type: EventType;
    userId: string;
    action: RiskAction;
    level: RiskLevel;
    result: { caseId?: string | null; decision: { score: number } };
  }>;
}

export interface RiskStore {
  readonly kind: 'postgres' | 'sqlite';

  init(): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;

  withTransaction<T>(operation: (tx: RiskStore) => Promise<T>): Promise<T>;

  // Settings
  getSetting<T>(key: string): Promise<T | null>;
  putSetting<T>(key: string, value: T): Promise<void>;

  // Rules
  listRules(): Promise<Rule[]>;
  getRule(code: string): Promise<Rule | null>;
  upsertRule(rule: Rule, actor: string): Promise<void>;
  deleteRule(code: string): Promise<boolean>;
  listRuleVersions(code: string): Promise<RuleVersionRecord[]>;
  getRuleVersion(code: string, version: number): Promise<RuleVersionRecord | null>;

  // Watchlist
  listWatchlist(): Promise<WatchlistEntry[]>;
  matchWatchlist(event: RiskEvent): Promise<WatchlistEntry[]>;
  upsertWatchlist(entry: {
    kind: WatchlistKind;
    field: EntityField;
    value: string;
    note: string;
    created: string;
  }): Promise<void>;
  getWatchlistById(id: number): Promise<WatchlistEntry | null>;
  deleteWatchlistById(id: number): Promise<boolean>;

  // Events & Evidence
  getEventWithResult(id: string): Promise<{ event: RiskEvent; result: EventResult } | null>;
  findHistoryEvents(event: RiskEvent, sinceTs: number, untilTs: number): Promise<RiskEvent[]>;
  insertEvent(event: RiskEvent, result: EventResult): Promise<void>;
  getPendingEvidenceCount(): Promise<number>;
  archivePendingEvidence(batchSize: number): Promise<number>;
  pruneRecent?(): Promise<void>;
  findPreviousUserEvents(
    userId: string,
    beforeTs: number,
    limit: number
  ): Promise<Array<{ event: RiskEvent; decision: EventResult['decision'] }>>;
  findDocumentEvents(
    businessId: string,
    limit: number
  ): Promise<Array<{ type: EventType; ts: number; action: RiskAction }>>;

  // Cases & Business Documents
  insertCase(id: string, eventId: string, createdTs: number): Promise<void>;
  queryCases(filter: CaseQueryFilter): Promise<{ total: number; rows: CaseRow[] }>;
  getCaseById(id: string): Promise<CaseRow | null>;
  countUserCases(userId: string): Promise<number>;
  claimCase(id: string, assignee: string): Promise<boolean>;
  resolveCase(params: {
    id: string;
    assignee: string;
    resolution: CaseResolution;
    reason: string;
    actions: CaseActionItem[];
    resolvedAt: string;
  }): Promise<boolean>;
  archiveCase(id: string): Promise<boolean>;
  upsertBusinessDocument(
    businessId: string,
    state: string,
    updatedIso: string,
    eventTs: number,
    manual: boolean
  ): Promise<void>;

  // Dashboard Metrics
  getDashboardMetrics(params: {
    since: number;
    until: number;
    prevSince: number;
    bucketSize: number;
  }): Promise<DashboardMetricsData>;

  // Audit
  appendAudit(
    actor: Actor,
    action: string,
    target: string,
    detail: Record<string, unknown>
  ): Promise<void>;
  listAudit(beforeSequence: number, limit: number): Promise<AuditRecord[]>;
  verifyAudit(): Promise<AuditVerifyResult>;

  // Historical Backtest
  listEventsForBacktest(params: {
    from?: number;
    until?: number;
    limit: number;
  }): Promise<HistoricalEventRecord[]>;

  // Users (RBAC)
  createUser(input: {
    username: string;
    displayName: string;
    role: Role;
    passwordHash: string;
  }): Promise<UserRecord>;
  findUserByUsername(username: string): Promise<UserWithPassword | null>;
  listUsers(): Promise<UserRecord[]>;
  updateUserActive(id: string, active: boolean): Promise<UserRecord | null>;

  // Webhooks
  listWebhookEndpoints(): Promise<WebhookEndpointRecord[]>;
  createWebhookEndpoint(input: {
    name: string;
    url: string;
    secret: string;
    events: string[];
    enabled: boolean;
  }): Promise<WebhookEndpointRecord>;
  deleteWebhookEndpoint(id: string): Promise<boolean>;
  recordWebhookDelivery(input: {
    endpointId: string;
    eventType: string;
    targetId: string;
    payload: Record<string, unknown>;
    status: 'delivered' | 'failed';
    attempts: number;
    lastError: string | null;
    deliveredAt: string | null;
  }): Promise<void>;
  listWebhookDeliveries(limit: number): Promise<WebhookDeliveryRecord[]>;
}
