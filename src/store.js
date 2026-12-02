import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { DAY, DEFAULT_CONFIG, DEFAULT_RULES, ENTITIES, HOUR } from './policy.js';

const json = JSON.stringify;
const parse = JSON.parse;
const auditHash = (previous, payload) => createHash('sha256').update(previous + '\n' + payload).digest('hex');

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA recursive_triggers = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA cache_size = -10000;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rules (code TEXT PRIMARY KEY, data TEXT NOT NULL);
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
    CREATE TEMP TABLE recent_events (
      id TEXT PRIMARY KEY, ts INTEGER NOT NULL, payload TEXT NOT NULL,
      userId TEXT NOT NULL, phone TEXT NOT NULL, ip TEXT NOT NULL, deviceId TEXT NOT NULL, address TEXT NOT NULL
    );
    CREATE INDEX recent_events_ts ON recent_events (ts);
    CREATE TABLE IF NOT EXISTS cases (
      id TEXT PRIMARY KEY, eventId TEXT UNIQUE NOT NULL REFERENCES events(id),
      state TEXT NOT NULL, created INTEGER NOT NULL, assignee TEXT,
      resolution TEXT, reason TEXT, actions TEXT, resolved TEXT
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
  for (const field of Object.keys(ENTITIES)) {
    db.exec('CREATE INDEX IF NOT EXISTS events_' + field + ' ON events (' + field + ', ts)');
    db.exec('CREATE INDEX recent_events_' + field + ' ON recent_events (' + field + ', ts)');
  }
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  let recentVersion = -1;
  let recentFrom = 0;
  const transaction = operation => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      recentVersion = -1;
      throw error;
    }
  };
  const putSetting = (key, value) => run('INSERT INTO settings VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value', key, json(value));
  const setting = key => parse(get('SELECT value FROM settings WHERE name=?', key)?.value ?? 'null');
  transaction(() => {
    if (!setting('schemaInitialized')) {
      for (const rule of DEFAULT_RULES) run('INSERT INTO rules VALUES (?, ?)', rule.code, json(rule));
      putSetting('config', DEFAULT_CONFIG);
      putSetting('schemaInitialized', true);
    }
    if (!setting('evidenceQueueInitialized')) {
      run('INSERT OR IGNORE INTO evidence_pending SELECT id FROM events WHERE id NOT IN (SELECT eventId FROM event_evidence)');
      putSetting('evidenceQueueInitialized', true);
    }
  });
  function refreshRecent() {
    const version = get('PRAGMA data_version').data_version;
    if (version === recentVersion) return;
    db.exec('DELETE FROM recent_events');
    recentFrom = Date.now() - DAY - HOUR;
    run('INSERT INTO recent_events SELECT id,ts,payload,userId,phone,ip,deviceId,address FROM events WHERE ts>=?', recentFrom);
    recentVersion = version;
  }
  function historyTable(from) {
    refreshRecent();
    return from >= recentFrom ? 'recent_events' : 'events';
  }
  function cacheEvent(event) {
    const ts = Date.parse(event.timestamp);
    if (ts >= recentFrom) run('INSERT OR IGNORE INTO recent_events VALUES (?,?,?,?,?,?,?,?)',
      event.id, ts, json(event), ...Object.keys(ENTITIES).map(field => event[field]));
  }
  function pruneRecent() {
    recentFrom = Math.max(recentFrom, Date.now() - DAY - HOUR);
    run('DELETE FROM recent_events WHERE ts<?', recentFrom);
  }
  refreshRecent();

  function audit(actor, action, target, detail) {
    const previous = get('SELECT digest FROM audit ORDER BY sequence DESC LIMIT 1')?.digest ?? 'genesis';
    const payload = json({ at: new Date().toISOString(), actor: actor.name, role: actor.role, action, target, detail });
    run('INSERT INTO audit (previous,digest,payload) VALUES (?, ?, ?)', previous, auditHash(previous, payload), payload);
  }

  function verifyAudit() {
    let previous = 'genesis';
    let checked = 0;
    for (const row of db.prepare('SELECT * FROM audit ORDER BY sequence').iterate()) {
      if (row.sequence !== checked + 1 || row.previous !== previous || row.digest !== auditHash(previous, row.payload)) {
        return { valid: false, checked, failedAt: row.sequence };
      }
      previous = row.digest;
      checked++;
    }
    return { valid: true, checked, head: previous };
  }

  return { db, get, all, run, transaction, setting, putSetting, audit, verifyAudit, historyTable, cacheEvent, pruneRecent };
}
