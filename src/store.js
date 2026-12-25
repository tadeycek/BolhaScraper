// Local cache (SQLite via node:sqlite).
// - page_cache: normalized search result pages, short TTL so repeated searches are instant.
// - detail_cache: normalized listing details, longer TTL so re-exports don't refetch everything.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'cache.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
  CREATE TABLE IF NOT EXISTS page_cache (
    key TEXT PRIMARY KEY,
    ts INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS detail_cache (
    id INTEGER PRIMARY KEY,
    ts INTEGER NOT NULL,
    data TEXT NOT NULL
  );
`);

export const PAGE_TTL_MS = Number(process.env.CACHE_TTL_SECONDS || 600) * 1000;
export const DETAIL_TTL_MS = Number(process.env.DETAIL_TTL_SECONDS || 86400) * 1000;

export function getPageCache(key, ttlMs = PAGE_TTL_MS) {
  const row = db.prepare('SELECT ts, data FROM page_cache WHERE key = ?').get(key);
  if (!row) return null;
  if (Date.now() - row.ts > ttlMs) return null;
  try {
    return JSON.parse(row.data);
  } catch {
    return null;
  }
}

export function setPageCache(key, data) {
  db.prepare(
    'INSERT INTO page_cache (key, ts, data) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts, data = excluded.data',
  ).run(key, Date.now(), JSON.stringify(data));
}

export function getDetailCache(id, ttlMs = DETAIL_TTL_MS) {
  const row = db.prepare('SELECT ts, data FROM detail_cache WHERE id = ?').get(Number(id));
  if (!row) return null;
  if (Date.now() - row.ts > ttlMs) return null;
  try {
    return JSON.parse(row.data);
  } catch {
    return null;
  }
}

export function setDetailCache(id, data) {
  db.prepare(
    'INSERT INTO detail_cache (id, ts, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET ts = excluded.ts, data = excluded.data',
  ).run(Number(id), Date.now(), JSON.stringify(data));
}

export function prune() {
  const now = Date.now();
  db.prepare('DELETE FROM page_cache WHERE ts < ?').run(now - 24 * 3600 * 1000);
  db.prepare('DELETE FROM detail_cache WHERE ts < ?').run(now - 30 * 24 * 3600 * 1000);
}

prune();
const timer = setInterval(prune, 6 * 3600 * 1000);
timer.unref();

export function close() {
  try {
    db.close();
  } catch {}
}
