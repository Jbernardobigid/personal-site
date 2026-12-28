/**
 * ig-store.mjs
 * The Instagram pipeline's SQLite database (node:sqlite): posts, snapshots at fixed
 * ages, Stories, account days, inventory, DM sender codes, costs and runs. Every write
 * is idempotent, so a job that runs twice adds nothing.
 */

import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { igDataDir } from './ig-data-dir.mjs';

export const SCHEMA_VERSION = 1;
const BUSY_TIMEOUT_MS = 10_000;
const BACKUP_NAME = /^ig-metrics-\d{4}-\d{2}-\d{2}\.db$/;
// H04..H48 in steps of 4, then the fixed ages and the lifetime backfill.
const HORIZON = /^(H(04|08|12|16|20|24|28|32|36|40|44|48)|D1|D3|D7|D28|LIFE)$/;

/** One entry per schema version; append, never edit. */
const MIGRATIONS = [`
  CREATE TABLE posts (media_id TEXT PRIMARY KEY, permalink TEXT, published_at TEXT, format TEXT,
    origin TEXT, caption TEXT, notion_page_id TEXT);
  CREATE TABLE snapshots (media_id TEXT NOT NULL, horizon TEXT NOT NULL, taken_at TEXT NOT NULL,
    age_hours REAL, metrics TEXT NOT NULL, backfilled INTEGER NOT NULL, missed INTEGER NOT NULL,
    PRIMARY KEY (media_id, horizon));
  CREATE TABLE account_days (day TEXT PRIMARY KEY, followers INTEGER, media_count INTEGER, reach INTEGER,
    profile_visits INTEGER, follows INTEGER, unfollows INTEGER, bio_taps INTEGER, newsletter_active INTEGER);
  CREATE TABLE inventory_days (day TEXT PRIMARY KEY);
  CREATE TABLE inventory (day TEXT NOT NULL, media_id TEXT NOT NULL, shared_to_feed INTEGER,
    PRIMARY KEY (day, media_id));
  CREATE TABLE stories (media_id TEXT PRIMARY KEY, published_at TEXT, taken_at TEXT NOT NULL, metrics TEXT NOT NULL);
  CREATE TABLE dm_senders (day TEXT NOT NULL, sender_hash TEXT NOT NULL, PRIMARY KEY (day, sender_hash));
  CREATE TABLE costs (at TEXT NOT NULL, job TEXT NOT NULL, provider TEXT NOT NULL, model TEXT, kind TEXT,
    usd REAL, ref TEXT);
  CREATE UNIQUE INDEX costs_once ON costs (at, job, provider, IFNULL(model, ''), IFNULL(kind, ''),
    IFNULL(usd, -1), IFNULL(ref, ''));
  CREATE TABLE runs (job TEXT NOT NULL, started_at TEXT NOT NULL, ok INTEGER NOT NULL, detail TEXT,
    PRIMARY KEY (job, started_at));
`];

const SP_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

/** YYYY-MM-DD in São Paulo. */
export const spDay = (date) => SP_DAY.format(new Date(date));

const iso = (value) => (value === null || value === undefined ? null : new Date(value).toISOString());
const orNull = (value) => value ?? null;
const bool = (value) => (value === null || value === undefined ? null : value ? 1 : 0);
const need = (value, name) => {
  if (value === null || value === undefined || value === '') throw new Error(`ig-store: ${name} is required`);
  return value;
};

function inTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function migrate(db) {
  const version = () => db.prepare('PRAGMA user_version').get().user_version;
  if (version() === SCHEMA_VERSION) return;
  inTransaction(db, () => {
    // Read again under the write lock: another job may have just migrated.
    for (let v = version(); v < SCHEMA_VERSION; v++) db.exec(MIGRATIONS[v]);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}

function openDatabase(file, readOnly) {
  const db = new DatabaseSync(file, { readOnly });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const found = db.prepare('PRAGMA user_version').get().user_version;
    if (found > SCHEMA_VERSION) throw new Error(`ig-store: ${file} has a newer schema (${found}) than this code (${SCHEMA_VERSION})`);
    if (!readOnly) {
      db.exec('PRAGMA journal_mode = WAL');
      migrate(db);
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function postMethods(db) {
  return {
    upsertPost({ mediaId, permalink, publishedAt, format, origin, caption, notionPageId }) {
      db.prepare(`INSERT INTO posts VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(media_id) DO UPDATE SET
          permalink = COALESCE(excluded.permalink, permalink),
          published_at = COALESCE(excluded.published_at, published_at),
          format = COALESCE(excluded.format, format),
          origin = COALESCE(excluded.origin, origin),
          caption = COALESCE(excluded.caption, caption),
          notion_page_id = COALESCE(excluded.notion_page_id, notion_page_id)`)
        .run(need(mediaId, 'mediaId'), orNull(permalink), iso(publishedAt), orNull(format),
          orNull(origin), orNull(caption), orNull(notionPageId));
    },

    posts({ since } = {}) {
      return db.prepare(`SELECT media_id AS mediaId, permalink, published_at AS publishedAt, format, origin,
          caption, notion_page_id AS notionPageId FROM posts
        WHERE ?1 IS NULL OR published_at >= ?1 ORDER BY published_at`).all(iso(since)).map((r) => ({ ...r }));
    },

    /** Returns true when the row is new. The first reading of a horizon wins. */
    saveSnapshot({ mediaId, horizon, takenAt, ageHours, metrics, backfilled = false }) {
      if (!HORIZON.test(horizon)) throw new Error(`ig-store: unknown horizon "${horizon}"`);
      if (!metrics || typeof metrics !== 'object') throw new Error('ig-store: metrics must be an object');
      const result = db.prepare('INSERT INTO snapshots VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(need(mediaId, 'mediaId'), horizon, iso(need(takenAt, 'takenAt')), orNull(ageHours),
          JSON.stringify(metrics), bool(backfilled), bool(metrics.missed === true));
      return result.changes > 0;
    },

    /**
     * Snapshots joined with their post. `since` is a publish date. Rows recorded as
     * missed carry no numbers and are left out unless includeMissed is true.
     */
    snapshots({ horizon, since, origin, includeMissed = false } = {}) {
      return db.prepare(`SELECT s.media_id AS mediaId, s.horizon, s.taken_at AS takenAt, s.age_hours AS ageHours,
          s.metrics, s.backfilled, p.published_at AS publishedAt, p.format, p.origin, p.permalink, p.caption,
          p.notion_page_id AS notionPageId
        FROM snapshots s LEFT JOIN posts p ON p.media_id = s.media_id
        WHERE (?1 IS NULL OR s.horizon = ?1) AND (?2 IS NULL OR p.published_at >= ?2)
          AND (?3 IS NULL OR p.origin = ?3) AND (?4 = 1 OR s.missed = 0)
        ORDER BY p.published_at, s.media_id, s.horizon`)
        .all(orNull(horizon), iso(since), orNull(origin), bool(includeMissed))
        .map((r) => ({ ...r, metrics: JSON.parse(r.metrics), backfilled: r.backfilled === 1 }));
    },
  };
}

function inventoryMethods(db) {
  const itemsOf = (day) => new Map(db.prepare('SELECT media_id, shared_to_feed FROM inventory WHERE day = ?')
    .all(day).map((r) => [r.media_id, r.shared_to_feed]));
  const hasInventory = (day) => db.prepare('SELECT 1 FROM inventory_days WHERE day = ?').get(day) !== undefined;

  return {
    hasInventory,

    /** Replaces that day's inventory and compares it with the latest earlier day. */
    saveInventory({ day, items }) {
      inTransaction(db, () => {
        db.prepare('INSERT INTO inventory_days VALUES (?) ON CONFLICT DO NOTHING').run(need(day, 'day'));
        db.prepare('DELETE FROM inventory WHERE day = ?').run(day);
        const insert = db.prepare('INSERT INTO inventory VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
        for (const item of items) insert.run(day, need(item.mediaId, 'mediaId'), bool(item.sharedToFeed));
      });
      const previous = db.prepare('SELECT MAX(day) AS day FROM inventory_days WHERE day < ?').get(day).day;
      if (!previous) return { added: [], removed: [], leftGrid: [] };
      const before = itemsOf(previous);
      const after = itemsOf(day);
      return {
        added: [...after.keys()].filter((id) => !before.has(id)),
        removed: [...before.keys()].filter((id) => !after.has(id)),
        leftGrid: [...after.keys()].filter((id) => before.get(id) === 1 && after.get(id) === 0),
      };
    },
  };
}

function otherMethods(db) {
  return {
    saveAccountDay({ day, followers, mediaCount, reach, profileVisits, follows, unfollows, bioTaps, newsletterActive }) {
      const columns = ['followers', 'media_count', 'reach', 'profile_visits', 'follows', 'unfollows', 'bio_taps', 'newsletter_active'];
      db.prepare(`INSERT INTO account_days VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(day) DO UPDATE SET ${columns.map((c) => `${c} = COALESCE(excluded.${c}, ${c})`).join(', ')}`)
        .run(need(day, 'day'), ...[followers, mediaCount, reach, profileVisits, follows, unfollows, bioTaps, newsletterActive].map(orNull));
    },

    accountDays({ since } = {}) {
      return db.prepare(`SELECT day, followers, media_count AS mediaCount, reach, profile_visits AS profileVisits,
          follows, unfollows, bio_taps AS bioTaps, newsletter_active AS newsletterActive
        FROM account_days WHERE ?1 IS NULL OR day >= ?1 ORDER BY day`)
        .all(since ? spDayOf(since) : null).map((r) => ({ ...r }));
    },

    saveStory({ mediaId, publishedAt, takenAt, metrics }) {
      db.prepare(`INSERT INTO stories VALUES (?, ?, ?, ?)
        ON CONFLICT(media_id) DO UPDATE SET taken_at = excluded.taken_at, metrics = excluded.metrics
        WHERE excluded.taken_at >= stories.taken_at`)
        .run(need(mediaId, 'mediaId'), iso(publishedAt), iso(need(takenAt, 'takenAt')), JSON.stringify(metrics ?? {}));
    },

    stories({ since } = {}) {
      return db.prepare(`SELECT media_id AS mediaId, published_at AS publishedAt, taken_at AS takenAt, metrics
        FROM stories WHERE ?1 IS NULL OR published_at >= ?1 ORDER BY published_at`)
        .all(iso(since)).map((r) => ({ ...r, metrics: JSON.parse(r.metrics) }));
    },

    saveDmSender({ day, senderHash }) {
      db.prepare('INSERT INTO dm_senders VALUES (?, ?) ON CONFLICT DO NOTHING')
        .run(need(day, 'day'), need(senderHash, 'senderHash'));
    },

    dmSenders({ since } = {}) {
      return db.prepare('SELECT day, sender_hash AS senderHash FROM dm_senders WHERE ?1 IS NULL OR day >= ?1 ORDER BY day')
        .all(since ? spDayOf(since) : null).map((r) => ({ ...r }));
    },

    saveCost({ at, job, provider, model, kind, usd, ref }) {
      db.prepare('INSERT INTO costs VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(iso(need(at, 'at')), need(job, 'job'), need(provider, 'provider'), orNull(model), orNull(kind), orNull(usd), orNull(ref));
    },

    costs({ since } = {}) {
      return db.prepare('SELECT at, job, provider, model, kind, usd, ref FROM costs WHERE ?1 IS NULL OR at >= ?1 ORDER BY at')
        .all(iso(since)).map((r) => ({ ...r }));
    },

    saveRun({ job, startedAt, ok, detail }) {
      db.prepare(`INSERT INTO runs VALUES (?, ?, ?, ?)
        ON CONFLICT(job, started_at) DO UPDATE SET ok = excluded.ok, detail = excluded.detail`)
        .run(need(job, 'job'), iso(need(startedAt, 'startedAt')), bool(ok), JSON.stringify(detail ?? null));
    },

    runs({ since } = {}) {
      return db.prepare('SELECT job, started_at AS startedAt, ok, detail FROM runs WHERE ?1 IS NULL OR started_at >= ?1 ORDER BY started_at')
        .all(iso(since)).map((r) => ({ ...r, ok: r.ok === 1, detail: JSON.parse(r.detail) }));
    },
  };
}

// A bare YYYY-MM-DD is already a São Paulo day; anything else is an instant.
const spDayOf = (value) => (/^\d{4}-\d{2}-\d{2}$/.test(value) ? value : spDay(value));

/** Writes a consistent dated copy, then removes the oldest copies beyond `keep`. */
function backupTo(db, dir, keep, now) {
  if (!Number.isInteger(keep) || keep < 1) throw new Error('ig-store: keep must be a whole number, 1 or more');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `ig-metrics-${spDay(now)}.db`);
  const partial = `${target}.partial`;
  fs.rmSync(partial, { force: true });
  db.prepare('VACUUM INTO ?').run(partial);   // a failure here leaves older copies alone
  fs.renameSync(partial, target);
  const copies = fs.readdirSync(dir).filter((f) => BACKUP_NAME.test(f)).sort();
  for (const old of copies.slice(0, -keep)) fs.rmSync(path.join(dir, old));
  return target;
}

export function openStore(file = path.join(igDataDir(), 'ig-metrics.db'), { readOnly = false, clock = () => new Date() } = {}) {
  const db = openDatabase(file, readOnly);
  return {
    ...postMethods(db),
    ...inventoryMethods(db),
    ...otherMethods(db),
    backup: (dir, keep = 14) => backupTo(db, dir, keep, clock()),
    close: () => db.close(),
  };
}
