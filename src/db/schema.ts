import {
  bigint,
  bigserial,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid
} from 'drizzle-orm/pg-core';

export const settings = pgTable('settings', {
  name: text('name').primaryKey(),
  value: jsonb('value').notNull()
});

export const rules = pgTable('rules', {
  code: text('code').primaryKey(),
  data: jsonb('data').notNull(),
  version: integer('version').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
});

export const ruleVersions = pgTable(
  'rule_versions',
  {
    id: serial('id').primaryKey(),
    ruleCode: text('rule_code').notNull(),
    version: integer('version').notNull(),
    data: jsonb('data').notNull(),
    actor: text('actor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
  },
  table => [index('rule_versions_code_idx').on(table.ruleCode, table.version)]
);

export const watchlist = pgTable(
  'watchlist',
  {
    id: serial('id').primaryKey(),
    kind: text('kind').notNull(),
    field: text('field').notNull(),
    value: text('value').notNull(),
    note: text('note').notNull().default(''),
    created: text('created').notNull()
  },
  table => [
    uniqueIndex('watchlist_unique_idx').on(table.kind, table.field, table.value),
    index('watchlist_entity_idx').on(table.field, table.value)
  ]
);

export const events = pgTable(
  'events',
  {
    id: text('id').primaryKey(),
    type: text('type').notNull(),
    ts: bigint('ts', { mode: 'number' }).notNull(),
    payload: jsonb('payload').notNull(),
    userId: text('user_id').notNull(),
    phone: text('phone').notNull(),
    ip: text('ip').notNull(),
    deviceId: text('device_id').notNull(),
    address: text('address').notNull(),
    businessId: text('business_id').notNull(),
    amount: doublePrecision('amount').notNull(),
    action: text('action').notNull(),
    level: text('level').notNull(),
    result: jsonb('result').notNull()
  },
  table => [
    index('events_ts_idx').on(table.ts),
    index('events_document_idx').on(table.businessId, table.ts),
    index('events_user_idx').on(table.userId, table.ts),
    index('events_phone_idx').on(table.phone, table.ts),
    index('events_ip_idx').on(table.ip, table.ts),
    index('events_device_idx').on(table.deviceId, table.ts),
    index('events_address_idx').on(table.address, table.ts)
  ]
);

export const eventEvidence = pgTable('event_evidence', {
  eventId: text('event_id')
    .primaryKey()
    .references(() => events.id),
  result: jsonb('result').notNull()
});

export const evidencePending = pgTable('evidence_pending', {
  seq: serial('seq').notNull(),
  eventId: text('event_id')
    .primaryKey()
    .references(() => events.id)
});

export const cases = pgTable(
  'cases',
  {
    id: text('id').primaryKey(),
    eventId: text('event_id')
      .notNull()
      .unique()
      .references(() => events.id),
    state: text('state').notNull(),
    created: bigint('created', { mode: 'number' }).notNull(),
    assignee: text('assignee'),
    resolution: text('resolution'),
    reason: text('reason'),
    actions: jsonb('actions'),
    resolved: text('resolved'),
    version: integer('version').notNull().default(1)
  },
  table => [index('cases_queue_idx').on(table.state, table.created)]
);

export const businessDocuments = pgTable('business_documents', {
  id: text('id').primaryKey(),
  state: text('state').notNull(),
  updated: text('updated').notNull(),
  eventTs: bigint('event_ts', { mode: 'number' }).notNull()
});

export const auditLogs = pgTable('audit_logs', {
  sequence: bigserial('sequence', { mode: 'number' }).primaryKey(),
  previous: text('previous').notNull(),
  digest: text('digest').notNull(),
  payload: text('payload').notNull()
});

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  username: text('username').notNull().unique(),
  displayName: text('display_name').notNull(),
  role: text('role').notNull(),
  passwordHash: text('password_hash').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const webhookEndpoints = pgTable('webhook_endpoints', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  secret: text('secret').notNull(),
  events: jsonb('events').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
});

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    endpointId: uuid('endpoint_id')
      .notNull()
      .references(() => webhookEndpoints.id),
    eventType: text('event_type').notNull(),
    targetId: text('target_id').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true })
  },
  table => [index('webhook_deliveries_status_idx').on(table.status, table.createdAt)]
);
