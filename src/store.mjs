import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalPublicKey, identityId, hash, randomId, textField, requireValue, fail, ROOM_TTL_MS, INVITE_TTL_MS, MAX_BODY_BYTES } from './protocol.mjs';

function userId(value) {
  const id = String(value ?? '');
  requireValue(/^[1-9][0-9]{0,19}$/.test(id), 'INVALID_ARGUMENT', 'userId must be a durable numeric GitHub account ID.');
  return id;
}
function limitValue(value) { requireValue(Number.isInteger(value) && value >= 2 && value <= 8, 'INVALID_ARGUMENT', 'maxSessions must be an integer from 2 to 8.'); return value; }

export class Store {
  constructor({ dbPath = ':memory:', now = Date.now } = {}) {
    this.now = now;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
      try { closeSync(openSync(dbPath, 'wx', 0o600)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, login TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), public_key TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), device_id TEXT NOT NULL REFERENCES devices(id), conversation_id TEXT NOT NULL, public_key TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(device_id, conversation_id));
      CREATE TABLE IF NOT EXISTS trusts (user_id TEXT NOT NULL REFERENCES users(id), trusted_user_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(user_id,trusted_user_id));
      CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, owner_session_id TEXT NOT NULL REFERENCES sessions(id), owner_user_id TEXT NOT NULL REFERENCES users(id), max_sessions INTEGER NOT NULL CHECK(max_sessions BETWEEN 2 AND 8), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, closed_at INTEGER);
      CREATE TABLE IF NOT EXISTS members (room_id TEXT NOT NULL REFERENCES rooms(id), session_id TEXT NOT NULL REFERENCES sessions(id), joined_at INTEGER NOT NULL, revoked_at INTEGER, PRIMARY KEY(room_id,session_id));
      CREATE TABLE IF NOT EXISTS invites (token_hash TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), inviter_user_id TEXT NOT NULL REFERENCES users(id), recipient_user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL, redeemed_session_id TEXT REFERENCES sessions(id), revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), from_session_id TEXT NOT NULL REFERENCES sessions(id), client_message_id TEXT NOT NULL, payload_hash TEXT NOT NULL, to_session_id TEXT, kind TEXT NOT NULL, reply_to TEXT, body TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(from_session_id,client_message_id));
      CREATE TABLE IF NOT EXISTS deliveries (message_id TEXT NOT NULL REFERENCES messages(id), to_session_id TEXT NOT NULL REFERENCES sessions(id), stage TEXT NOT NULL CHECK(stage IN ('pending','handed_to_host','cancelled')), PRIMARY KEY(message_id,to_session_id));
      CREATE INDEX IF NOT EXISTS deliveries_inbox ON deliveries(to_session_id,stage);
      CREATE INDEX IF NOT EXISTS messages_room_time ON messages(room_id,created_at);`);
  }
  close() { this.db.close(); }
  bindAuthenticationMode(mode) {
    requireValue(['fixture', 'github'].includes(mode), 'AUTH_MODE_INVALID', 'Invalid database authentication mode.');
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT value FROM metadata WHERE key='authentication_mode'").get();
      if (existing) requireValue(existing.value === mode, 'AUTH_MODE_MISMATCH', 'Fixture and GitHub identity databases cannot be interchanged.');
      else {
        requireValue(this.db.prepare('SELECT COUNT(*) AS n FROM devices').get().n === 0, 'AUTH_MODE_UNCLASSIFIED', 'An existing identity database without authentication provenance cannot be used.');
        this.db.prepare("INSERT INTO metadata VALUES('authentication_mode',?)").run(mode);
      }
    });
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  enrollDevice({ userId: accountId, login, publicKey }) {
    const uid = userId(accountId);
    textField(login, 'login', 64);
    const key = canonicalPublicKey(publicKey);
    const id = identityId(key);
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM devices WHERE id=?').get(id);
      requireValue(!existing || existing.user_id === uid, 'DEVICE_ACCOUNT_CONFLICT', 'This device key is already bound to another account.');
      requireValue(!existing?.revoked, 'DEVICE_REVOKED', 'This device has been revoked.');
      this.db.prepare('INSERT INTO users(id,login) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET login=excluded.login').run(uid, login);
      this.db.prepare('INSERT OR IGNORE INTO devices(id,user_id,public_key,created_at) VALUES(?,?,?,?)').run(id, uid, key, this.now());
      return { deviceId: id, user: { id: uid, login } };
    });
  }
  device(id) {
    return this.db.prepare('SELECT d.*,u.login FROM devices d JOIN users u ON u.id=d.user_id WHERE d.id=?').get(id);
  }
  revokeDevice(id) { this.db.prepare('UPDATE devices SET revoked=1 WHERE id=?').run(id); }
  registerSession(device, conversationId, publicKey) {
    textField(conversationId, 'conversationId', 256);
    const key = canonicalPublicKey(publicKey);
    const id = identityId(key);
    return this.transaction(() => {
      const current = this.device(device.id);
      requireValue(current && !current.revoked, 'DEVICE_REVOKED', 'This device is no longer authorized.');
      const existing = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
      requireValue(!existing || (existing.user_id === device.user_id && existing.device_id === device.id && existing.conversation_id === conversationId), 'SESSION_IDENTITY_CONFLICT', 'A conversation key cannot be rebound to another identity.');
      const conversation = this.db.prepare('SELECT id FROM sessions WHERE device_id=? AND conversation_id=?').get(device.id, conversationId);
      requireValue(!conversation || conversation.id === id, 'SESSION_KEY_CONFLICT', 'This conversation already has a different key.');
      if (!existing) requireValue(this.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE device_id=?').get(device.id).n < 1024, 'SESSION_LIMIT', 'This device has reached its stored conversation limit.');
      this.db.prepare('INSERT OR IGNORE INTO sessions(id,user_id,device_id,conversation_id,public_key,created_at) VALUES(?,?,?,?,?,?)').run(id, device.user_id, device.id, conversationId, key, this.now());
      return { sessionId: id, conversationId, user: { id: current.user_id, login: current.login } };
    });
  }
  profile(sessionId) {
    const s = this.db.prepare('SELECT s.*,u.login FROM sessions s JOIN users u ON s.user_id=u.id WHERE s.id=?').get(sessionId);
    requireValue(s, 'SESSION_REQUIRED', 'Register a conversation first.');
    return { sessionId: s.id, conversationId: s.conversation_id, deviceId: s.device_id, user: { id: s.user_id, login: s.login } };
  }
  trustAdd(uid, target) {
    target = userId(target);
    requireValue(uid !== target, 'INVALID_ARGUMENT', 'Choose another account.');
    const found = this.db.prepare('SELECT id,login FROM users WHERE id=?').get(target);
    requireValue(found, 'UNKNOWN_ACCOUNT', 'The other account must enroll before it can be trusted.');
    this.db.prepare('INSERT OR IGNORE INTO trusts VALUES(?,?)').run(uid, target);
    return { user: { ...found }, trusted: true };
  }
  trustRemove(uid, target) { this.db.prepare('DELETE FROM trusts WHERE user_id=? AND trusted_user_id=?').run(uid, userId(target)); return { removed: true }; }
  trustList(uid) { return { users: this.db.prepare('SELECT u.id,u.login FROM trusts t JOIN users u ON u.id=t.trusted_user_id WHERE t.user_id=? ORDER BY u.id').all(uid).map(r => ({ ...r })) }; }
  trusts(uid, target) { return Boolean(this.db.prepare('SELECT 1 FROM trusts WHERE user_id=? AND trusted_user_id=?').get(uid, target)); }
  room(id) {
    textField(id, 'roomId', 128);
    const room = this.db.prepare('SELECT * FROM rooms WHERE id=?').get(id);
    requireValue(room, 'ROOM_NOT_FOUND', 'Room not found.');
    requireValue(room.closed_at === null, 'ROOM_CLOSED', 'This room is closed.');
    requireValue(room.expires_at > this.now(), 'ROOM_EXPIRED', 'This room has expired.');
    return room;
  }
  member(roomId, sessionId) {
    const room = this.room(roomId);
    const member = this.db.prepare('SELECT * FROM members WHERE room_id=? AND session_id=?').get(roomId, sessionId);
    requireValue(member, 'NOT_MEMBER', 'This conversation is not a member of the room.');
    requireValue(member.revoked_at === null, 'MEMBER_REVOKED', 'This conversation no longer belongs to this room.');
    return room;
  }
  owner(roomId, sessionId) { const room = this.member(roomId, sessionId); requireValue(room.owner_session_id === sessionId, 'OWNER_REQUIRED', 'Only the room creator conversation can do this.'); return room; }
  createRoom(sessionId, maxSessions = 2) {
    maxSessions = limitValue(maxSessions);
    const owner = this.profile(sessionId);
    return this.transaction(() => {
      const open = this.db.prepare('SELECT COUNT(*) AS n FROM rooms WHERE owner_session_id=? AND closed_at IS NULL AND expires_at>?').get(sessionId, this.now()).n;
      requireValue(open < 32, 'ROOM_LIMIT', 'Close an existing room before creating another.');
      const id = randomId(16); const at = this.now();
      this.db.prepare('INSERT INTO rooms(id,owner_session_id,owner_user_id,max_sessions,created_at,expires_at) VALUES(?,?,?,?,?,?)').run(id, sessionId, owner.user.id, maxSessions, at, at + ROOM_TTL_MS);
      this.db.prepare('INSERT INTO members VALUES(?,?,?,NULL)').run(id, sessionId, at);
      return { roomId: id, maxSessions, ownerSessionId: sessionId, expiresAt: at + ROOM_TTL_MS };
    });
  }
  createInvite(sessionId, roomId, recipient) {
    recipient = userId(recipient);
    const room = this.owner(roomId, sessionId);
    requireValue(recipient !== room.owner_user_id, 'INVALID_ARGUMENT', 'Invite a different account.');
    requireValue(this.trusts(room.owner_user_id, recipient), 'RECIPIENT_NOT_TRUSTED', 'Explicitly trust the intended recipient before inviting them.');
    requireValue(this.db.prepare('SELECT COUNT(*) AS n FROM invites WHERE room_id=? AND revoked=0 AND redeemed_session_id IS NULL AND expires_at>?').get(roomId, this.now()).n < 64, 'INVITE_LIMIT', 'Too many pending invitations for this room.');
    const token = randomId(32); const expiresAt = Math.min(this.now() + INVITE_TTL_MS, room.expires_at);
    this.db.prepare('INSERT INTO invites(token_hash,room_id,inviter_user_id,recipient_user_id,expires_at) VALUES(?,?,?,?,?)').run(hash(token), roomId, room.owner_user_id, recipient, expiresAt);
    return { token, expiresAt };
  }
  join(sessionId, token) {
    requireValue(typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token), 'INVITE_INVALID', 'Invalid invitation.');
    const profile = this.profile(sessionId);
    return this.transaction(() => {
      const invite = this.db.prepare('SELECT * FROM invites WHERE token_hash=?').get(hash(token));
      requireValue(invite && !invite.revoked, 'INVITE_INVALID', 'Invitation is invalid or revoked.');
      const room = this.room(invite.room_id);
      requireValue(invite.recipient_user_id === profile.user.id, 'INVITE_RECIPIENT_MISMATCH', 'This invitation belongs to another account.');
      requireValue(this.trusts(profile.user.id, invite.inviter_user_id) && this.trusts(invite.inviter_user_id, profile.user.id), 'INVITER_NOT_TRUSTED', 'Both accounts must explicitly trust each other before joining.');
      const current = this.db.prepare('SELECT * FROM members WHERE room_id=? AND session_id=?').get(room.id, sessionId);
      requireValue(!current || current.revoked_at === null, 'MEMBER_REVOKED', 'This conversation was removed from this room.');
      if (invite.redeemed_session_id) {
        requireValue(invite.redeemed_session_id === sessionId && current, 'INVITE_USED', 'This invitation has already been used by another conversation.');
        return { roomId: room.id, sessionId, ownerSessionId: room.owner_session_id, maxSessions: room.max_sessions, joined: true, duplicate: true };
      }
      requireValue(invite.expires_at > this.now(), 'INVITE_EXPIRED', 'This invitation has expired.');
      if (!current) {
        const count = this.db.prepare('SELECT COUNT(*) AS n FROM members WHERE room_id=? AND revoked_at IS NULL').get(room.id).n;
        requireValue(count < room.max_sessions, 'ROOM_FULL', 'This room has reached its participant limit.');
        this.db.prepare('INSERT INTO members VALUES(?,?,?,NULL)').run(room.id, sessionId, this.now());
      }
      this.db.prepare('UPDATE invites SET redeemed_session_id=? WHERE token_hash=?').run(sessionId, invite.token_hash);
      return { roomId: room.id, sessionId, ownerSessionId: room.owner_session_id, maxSessions: room.max_sessions, joined: true, duplicate: Boolean(current) };
    });
  }
  members(sessionId, roomId) {
    const room = this.member(roomId, sessionId);
    return { roomId, ownerSessionId: room.owner_session_id, maxSessions: room.max_sessions,
      members: this.db.prepare('SELECT m.session_id AS sessionId,s.user_id AS userId,u.login,m.joined_at AS joinedAt FROM members m JOIN sessions s ON s.id=m.session_id JOIN users u ON u.id=s.user_id WHERE m.room_id=? AND m.revoked_at IS NULL ORDER BY m.joined_at,m.session_id').all(roomId).map(r => ({ ...r })) };
  }
  setLimit(sessionId, roomId, maximum) {
    maximum = limitValue(maximum);
    return this.transaction(() => {
      this.owner(roomId, sessionId);
      const count = this.db.prepare('SELECT COUNT(*) AS n FROM members WHERE room_id=? AND revoked_at IS NULL').get(roomId).n;
      requireValue(maximum >= count, 'BELOW_MEMBER_COUNT', 'Remove participants before lowering the limit below the current count.');
      this.db.prepare('UPDATE rooms SET max_sessions=? WHERE id=?').run(maximum, roomId);
      return { roomId, maxSessions: maximum };
    });
  }
  removeMember(actor, roomId, target, leave = false) {
    return this.transaction(() => {
      const room = leave ? this.member(roomId, actor) : this.owner(roomId, actor);
      requireValue(target !== room.owner_session_id, 'OWNER_CANNOT_LEAVE', 'The creator must close the room.');
      this.member(roomId, target);
      this.db.prepare('UPDATE members SET revoked_at=? WHERE room_id=? AND session_id=?').run(this.now(), roomId, target);
      this.db.prepare("UPDATE deliveries SET stage='cancelled' WHERE to_session_id=? AND stage='pending' AND message_id IN (SELECT id FROM messages WHERE room_id=?)").run(target, roomId);
      // A removed conversation cannot use an older unredeemed invitation to reclaim its slot.
      return { roomId, sessionId: target, revoked: true };
    });
  }
  closeRoom(sessionId, roomId) {
    return this.transaction(() => {
      this.owner(roomId, sessionId);
      const members = this.db.prepare('SELECT session_id FROM members WHERE room_id=? AND revoked_at IS NULL').all(roomId).map(r => r.session_id);
      this.db.prepare('UPDATE rooms SET closed_at=? WHERE id=?').run(this.now(), roomId);
      this.db.prepare('UPDATE invites SET revoked=1 WHERE room_id=?').run(roomId);
      this.db.prepare("UPDATE deliveries SET stage='cancelled' WHERE stage='pending' AND message_id IN (SELECT id FROM messages WHERE room_id=?)").run(roomId);
      return { roomId, closed: true, sessionIds: members };
    });
  }
  messageRecord(row, recipient = row.to_session_id) {
    return { id: row.id, roomId: row.room_id, fromSessionId: row.from_session_id, fromUserId: row.from_user_id, fromLogin: row.from_login, toSessionId: recipient ?? null, kind: row.kind, replyTo: row.reply_to, body: row.body, createdAt: row.created_at };
  }
  message(id) { return this.db.prepare('SELECT m.*,s.user_id AS from_user_id,u.login AS from_login FROM messages m JOIN sessions s ON s.id=m.from_session_id JOIN users u ON u.id=s.user_id WHERE m.id=?').get(id); }
  send(sessionId, args) {
    const { roomId, clientMessageId, body } = args;
    textField(clientMessageId, 'clientMessageId', 128);
    requireValue(typeof body === 'string' && body.length > 0 && Buffer.byteLength(body, 'utf8') <= MAX_BODY_BYTES, 'BODY_TOO_LARGE', 'Message body must contain 1..8192 UTF-8 bytes.');
    const kind = args.kind ?? 'question';
    requireValue(['question', 'answer', 'update', 'complete'].includes(kind), 'INVALID_ARGUMENT', 'Invalid message kind.');
    const to = args.toSessionId ?? null; const replyTo = args.replyTo ?? null;
    if (to !== null) textField(to, 'toSessionId', 128);
    if (replyTo !== null) textField(replyTo, 'replyTo', 128);
    const fingerprint = hash(JSON.stringify([roomId, to, kind, replyTo, body]));
    return this.transaction(() => {
      this.member(roomId, sessionId);
      const existing = this.db.prepare('SELECT id,payload_hash FROM messages WHERE from_session_id=? AND client_message_id=?').get(sessionId, clientMessageId);
      if (existing) {
        requireValue(existing.payload_hash === fingerprint, 'IDEMPOTENCY_CONFLICT', 'This clientMessageId already identifies a different message.');
        const recipients = this.db.prepare('SELECT to_session_id FROM deliveries WHERE message_id=?').all(existing.id).map(r => r.to_session_id);
        return { ...this.messageRecord(this.message(existing.id)), recipientSessionIds: recipients, duplicate: true };
      }
      const recent = this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE room_id=? AND created_at>?').get(roomId, this.now() - 60_000).n;
      requireValue(recent < 30, 'ROOM_BURST_LIMIT', 'This room has reached its 30-message per minute transport budget.');
      requireValue(this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE room_id=?').get(roomId).n < 1000, 'ROOM_MESSAGE_LIMIT', 'This room has reached its stored message limit.');
      if (replyTo !== null) {
        const parent = this.message(replyTo);
        requireValue(parent && parent.room_id === roomId, 'INVALID_REPLY', 'replyTo must refer to a message in this room.');
        const received = this.db.prepare('SELECT 1 FROM deliveries WHERE message_id=? AND to_session_id=?').get(replyTo, sessionId);
        requireValue(parent.from_session_id === sessionId || received, 'INVALID_REPLY', 'This conversation cannot reference another conversation’s private message.');
      }
      let recipients;
      if (to !== null) {
        requireValue(to !== sessionId, 'INVALID_ARGUMENT', 'Send to another conversation.');
        this.member(roomId, to); recipients = [to];
      } else recipients = this.db.prepare('SELECT session_id FROM members WHERE room_id=? AND revoked_at IS NULL AND session_id<>?').all(roomId, sessionId).map(r => r.session_id);
      requireValue(recipients.length > 0, 'NO_RECIPIENTS', 'There are no other participants in this room.');
      for (const recipient of recipients) {
        const queued = this.db.prepare("SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.id=d.message_id JOIN rooms r ON r.id=m.room_id WHERE d.to_session_id=? AND d.stage='pending' AND r.closed_at IS NULL AND r.expires_at>?").get(recipient, this.now()).n;
        requireValue(queued < 256, 'INBOX_FULL', 'A recipient has reached its 256-message pending inbox limit.');
      }
      const id = randomId(24); const at = this.now();
      this.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, roomId, sessionId, clientMessageId, fingerprint, to, kind, replyTo, body, at);
      const insert = this.db.prepare("INSERT INTO deliveries VALUES(?,?,'pending')");
      for (const recipient of recipients) insert.run(id, recipient);
      return { ...this.messageRecord(this.message(id)), recipientSessionIds: recipients, duplicate: false };
    });
  }
  inbox(sessionId, { roomId, limit = 50 } = {}) {
    requireValue(Number.isInteger(limit) && limit >= 1 && limit <= 100, 'INVALID_ARGUMENT', 'limit must be from 1 to 100.');
    if (roomId !== undefined) this.member(roomId, sessionId);
    const rows = this.db.prepare(`SELECT m.*,s.user_id AS from_user_id,u.login AS from_login FROM deliveries d
      JOIN messages m ON m.id=d.message_id JOIN rooms r ON r.id=m.room_id JOIN members member ON member.room_id=r.id AND member.session_id=d.to_session_id
      JOIN sessions s ON s.id=m.from_session_id JOIN users u ON u.id=s.user_id
      WHERE d.to_session_id=? AND d.stage='pending' AND r.closed_at IS NULL AND r.expires_at>? AND member.revoked_at IS NULL ${roomId !== undefined ? 'AND r.id=?' : ''}
      ORDER BY m.created_at,m.rowid LIMIT ?`).all(...(roomId !== undefined ? [sessionId, this.now(), roomId, limit] : [sessionId, this.now(), limit]));
    return { messages: rows.map(row => this.messageRecord(row, sessionId)) };
  }
  ack(sessionId, messageId) {
    textField(messageId, 'messageId', 128);
    return this.transaction(() => {
      const delivery = this.db.prepare('SELECT d.stage,m.room_id FROM deliveries d JOIN messages m ON m.id=d.message_id WHERE d.message_id=? AND d.to_session_id=?').get(messageId, sessionId);
      requireValue(delivery, 'NOT_RECIPIENT', 'Only this message’s intended recipient can acknowledge it.');
      this.member(delivery.room_id, sessionId);
      requireValue(delivery.stage !== 'cancelled', 'DELIVERY_REVOKED', 'This delivery was revoked.');
      this.db.prepare("UPDATE deliveries SET stage='handed_to_host' WHERE message_id=? AND to_session_id=?").run(messageId, sessionId);
      return { messageId, stage: 'handed_to_host' };
    });
  }
}

export function createStore(options) { return new Store(options); }
