// Room rules shared by the Node relay (src/server.mjs) and the Cloudflare relay (worker/).
// Storage-agnostic: callers pass a small synchronous SQL adapter and a transaction runner.
import { createHash, randomBytes } from 'node:crypto';

export const INVITE_TTL_MS = 15 * 60 * 1000;
export const MAX_CIPHERTEXT_BYTES = 12 * 1024; // An 8 KiB plaintext once sealed and encoded.
export const MAX_PENDING_PER_MEMBER = 500;
export const ROOM_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CLOSED_RETENTION_MS = 24 * 60 * 60 * 1000;

export class PeerError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}
export const check = (ok, code, message, status) => { if (!ok) throw new PeerError(code, message, status); };
export const randomId = (bytes = 24) => randomBytes(bytes).toString('base64url');
export const hash = (value) => createHash('sha256').update(value).digest('hex');
export const newRoomId = () => randomId(12);

/** Secrets and invitation tokens are "<roomId>.<random>", so a relay can route them without a lookup. */
export function roomIdOf(credential) {
  const match = typeof credential === 'string' && /^([A-Za-z0-9_-]{16})\.[A-Za-z0-9_-]{43}$/.exec(credential);
  return match ? match[1] : null;
}
const credential = (roomId) => `${roomId}.${randomId(32)}`;

const text = (value, name, max) => {
  check(typeof value === 'string' && value.length > 0 && value.length <= max, 'INVALID_ARGUMENT', `${name} must be 1..${max} characters.`);
  return value;
};

export const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, max_members INTEGER NOT NULL, created_at INTEGER NOT NULL, active_at INTEGER NOT NULL, closed_at INTEGER)',
  'CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), secret_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, owner INTEGER NOT NULL, joined_at INTEGER NOT NULL, left_at INTEGER)',
  'CREATE TABLE IF NOT EXISTS invites (token_hash TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), expires_at INTEGER NOT NULL, used_by TEXT REFERENCES members(id))',
  'CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), from_member TEXT NOT NULL REFERENCES members(id), client_message_id TEXT NOT NULL, reply_to TEXT, body TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(from_member, client_message_id))',
  'CREATE TABLE IF NOT EXISTS deliveries (message_id TEXT NOT NULL REFERENCES messages(id), to_member TEXT NOT NULL REFERENCES members(id), acked_at INTEGER, PRIMARY KEY(message_id, to_member))',
  'CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(to_member, acked_at)',
  'CREATE INDEX IF NOT EXISTS members_room ON members(room_id)',
  'CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id)',
  'CREATE INDEX IF NOT EXISTS invites_room ON invites(room_id)',
];

/**
 * sql: { get(query, ...params), all(query, ...params), run(query, ...params) -> { changes } }
 * transaction(fn): runs fn atomically, rolling back if it throws.
 * Names and bodies are opaque to the relay: clients encrypt them end to end.
 */
export function createRooms(sql, { transaction, now = Date.now }) {
  const activeCount = (roomId) => sql.get('SELECT COUNT(*) AS n FROM members WHERE room_id=? AND left_at IS NULL', roomId).n;
  const addMember = (roomId, name, owner) => {
    const id = randomId(12), secret = credential(roomId);
    sql.run('INSERT INTO members VALUES(?,?,?,?,?,?,NULL)', id, roomId, hash(secret), name, owner ? 1 : 0, now());
    return { roomId, memberId: id, secret, name, owner };
  };
  const messageRecord = (row) => ({ id: row.id, roomId: row.room_id, from: { memberId: row.from_member, name: row.from_name },
    replyTo: row.reply_to, body: row.body, createdAt: row.created_at });

  return {
    /** Resolves a member secret to an active membership in an open room. */
    member(secret) {
      const row = typeof secret === 'string' && sql.get('SELECT m.*, r.closed_at FROM members m JOIN rooms r ON r.id=m.room_id WHERE m.secret_hash=?', hash(secret));
      check(row, 'UNAUTHORIZED', 'Unknown membership.', 401);
      check(row.closed_at === null, 'ROOM_CLOSED', 'This room is closed.', 410);
      check(row.left_at === null, 'NOT_MEMBER', 'This conversation left the room.', 403);
      return row;
    },

    room(roomId) { return sql.get('SELECT * FROM rooms WHERE id=?', roomId) ?? null; },

    createRoom({ roomId = newRoomId(), name = 'owner', maxMembers = 2 } = {}) {
      check(typeof roomId === 'string' && /^[A-Za-z0-9_-]{16}$/.test(roomId), 'INVALID_ARGUMENT', 'roomId must be 16 base64url characters.');
      check(!sql.get('SELECT 1 AS ok FROM rooms WHERE id=?', roomId), 'ROOM_EXISTS', 'That room already exists.', 409);
      check(Number.isInteger(maxMembers) && maxMembers >= 2 && maxMembers <= 8, 'INVALID_ARGUMENT', 'maxMembers must be 2..8.');
      text(name, 'name', 256);
      return transaction(() => {
        sql.run('INSERT INTO rooms VALUES(?,?,?,?,NULL)', roomId, maxMembers, now(), now());
        return { ...addMember(roomId, name, true), maxMembers };
      });
    },

    createInvite(member) {
      check(member.owner === 1, 'OWNER_REQUIRED', 'Only the room creator can invite.', 403);
      check(activeCount(member.room_id) < sql.get('SELECT max_members FROM rooms WHERE id=?', member.room_id).max_members, 'ROOM_FULL', 'The room is full.');
      const token = credential(member.room_id), expiresAt = now() + INVITE_TTL_MS;
      sql.run('INSERT INTO invites VALUES(?,?,?,NULL)', hash(token), member.room_id, expiresAt);
      return { token, expiresAt };
    },

    join(token, name = 'guest') {
      text(name, 'name', 256);
      check(typeof token === 'string', 'INVITE_INVALID', 'Invalid invitation.');
      return transaction(() => {
        const invite = sql.get('SELECT i.*, r.closed_at, r.max_members FROM invites i JOIN rooms r ON r.id=i.room_id WHERE i.token_hash=?', hash(token));
        check(invite && invite.closed_at === null, 'INVITE_INVALID', 'Invitation is invalid or the room is closed.');
        check(invite.used_by === null, 'INVITE_USED', 'This invitation was already used.');
        check(invite.expires_at > now(), 'INVITE_EXPIRED', 'This invitation has expired.');
        check(activeCount(invite.room_id) < invite.max_members, 'ROOM_FULL', 'The room is full.');
        const joined = addMember(invite.room_id, name, false);
        sql.run('UPDATE invites SET used_by=? WHERE token_hash=?', joined.memberId, hash(token));
        return joined;
      });
    },

    members(member) {
      return { roomId: member.room_id, members: sql.all('SELECT id AS memberId, name, owner FROM members WHERE room_id=? AND left_at IS NULL ORDER BY joined_at', member.room_id)
        .map(row => ({ memberId: row.memberId, name: row.name, owner: row.owner === 1, you: row.memberId === member.id })) };
    },

    /** Idempotent per (sender, clientMessageId). Returns recipients to notify for a new message. */
    send(member, { clientMessageId, body, replyTo = null }) {
      text(clientMessageId, 'clientMessageId', 128);
      check(typeof body === 'string' && body.length > 0 && new TextEncoder().encode(body).length <= MAX_CIPHERTEXT_BYTES, 'BODY_TOO_LARGE', 'The message is too large.');
      if (replyTo !== null) check(sql.get('SELECT 1 AS ok FROM messages WHERE id=? AND room_id=?', replyTo, member.room_id), 'INVALID_REPLY', 'replyTo must be a message in this room.');
      return transaction(() => {
        const existing = sql.get('SELECT id FROM messages WHERE from_member=? AND client_message_id=?', member.id, clientMessageId);
        if (existing) return { messageId: existing.id, recipients: [], duplicate: true };
        const recipients = sql.all('SELECT id FROM members WHERE room_id=? AND left_at IS NULL AND id<>?', member.room_id, member.id).map(row => row.id);
        check(recipients.length > 0, 'NO_RECIPIENTS', 'Nobody else has joined this room yet.');
        for (const recipient of recipients) check(sql.get('SELECT COUNT(*) AS n FROM deliveries WHERE to_member=? AND acked_at IS NULL', recipient).n < MAX_PENDING_PER_MEMBER, 'INBOX_FULL', 'The other side has too many undelivered messages.', 429);
        sql.run('UPDATE rooms SET active_at=? WHERE id=?', now(), member.room_id);
        const id = randomId(12);
        sql.run('INSERT INTO messages VALUES(?,?,?,?,?,?,?)', id, member.room_id, member.id, clientMessageId, replyTo, body, now());
        for (const recipient of recipients) sql.run('INSERT INTO deliveries VALUES(?,?,NULL)', id, recipient);
        return { messageId: id, recipients, duplicate: false };
      });
    },

    pending(memberId) {
      return sql.all(`SELECT msg.*, sender.name AS from_name FROM deliveries d JOIN messages msg ON msg.id=d.message_id
        JOIN members sender ON sender.id=msg.from_member JOIN members me ON me.id=d.to_member JOIN rooms r ON r.id=msg.room_id
        WHERE d.to_member=? AND d.acked_at IS NULL AND me.left_at IS NULL AND r.closed_at IS NULL ORDER BY msg.created_at, msg.rowid`, memberId).map(messageRecord);
    },

    ack(member, messageId) {
      text(messageId, 'messageId', 64);
      const result = sql.run('UPDATE deliveries SET acked_at=? WHERE message_id=? AND to_member=? AND acked_at IS NULL', now(), messageId, member.id);
      return { messageId, acked: result.changes > 0 };
    },

    /** Owner closes the room; anyone else leaves it. Returns member IDs that lost access. */
    leave(member) {
      return transaction(() => {
        if (member.owner === 1) {
          const ids = sql.all('SELECT id FROM members WHERE room_id=? AND left_at IS NULL', member.room_id).map(row => row.id);
          sql.run('UPDATE rooms SET closed_at=? WHERE id=?', now(), member.room_id);
          return { roomId: member.room_id, closed: true, affected: ids };
        }
        sql.run('UPDATE members SET left_at=? WHERE id=?', now(), member.id);
        return { roomId: member.room_id, left: true, affected: [member.id] };
      });
    },

    /** Closes rooms idle for a week and deletes everything of rooms closed over a day ago. */
    sweep() {
      return transaction(() => {
        const idle = sql.all('SELECT id FROM rooms WHERE closed_at IS NULL AND active_at<?', now() - ROOM_IDLE_TTL_MS).map(row => row.id);
        for (const roomId of idle) sql.run('UPDATE rooms SET closed_at=? WHERE id=?', now(), roomId);
        const stale = sql.all('SELECT id FROM rooms WHERE closed_at IS NOT NULL AND closed_at<?', now() - CLOSED_RETENTION_MS).map(row => row.id);
        for (const roomId of stale) {
          sql.run('DELETE FROM deliveries WHERE message_id IN (SELECT id FROM messages WHERE room_id=?)', roomId);
          sql.run('DELETE FROM messages WHERE room_id=?', roomId);
          sql.run('DELETE FROM invites WHERE room_id=?', roomId);
          sql.run('DELETE FROM members WHERE room_id=?', roomId);
          sql.run('DELETE FROM rooms WHERE id=?', roomId);
        }
        sql.run('DELETE FROM invites WHERE used_by IS NULL AND expires_at<?', now());
        return { closedIdle: idle.length, purged: stale.length, idleRoomIds: idle };
      });
    },
  };
}
