// Node.js storage for the relay: node:sqlite behind the shared room rules.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createRooms, SCHEMA } from './rooms.mjs';

export { PeerError, check, MAX_PENDING_PER_MEMBER, INVITE_TTL_MS } from './rooms.mjs';

export function createStore({ dbPath = ':memory:', now = Date.now } = {}) {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  for (const statement of SCHEMA) db.exec(statement);
  const sql = {
    get: (query, ...params) => db.prepare(query).get(...params),
    all: (query, ...params) => db.prepare(query).all(...params),
    run: (query, ...params) => db.prepare(query).run(...params),
  };
  const transaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return { ...createRooms(sql, { transaction, now }), close: () => db.close() };
}
