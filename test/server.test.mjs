import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createServer } from '../src/server.mjs';
import { createStore } from '../src/store.mjs';
import { createGitHubEnrollment } from '../src/github.mjs';
import { generateIdentity, sign, verify, identityId, MAX_FRAME_BYTES, ROOM_TTL_MS, INVITE_TTL_MS } from '../src/protocol.mjs';

class WireClient {
  constructor(url) {
    this.ws = new WebSocket(url); this.queue = []; this.waiters = []; this.events = []; this.i = 0;
    this.ws.on('error', () => {});
    this.ws.on('message', raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'event') this.events.push(message);
      const index = this.waiters.findIndex(w => w.predicate(message));
      if (index >= 0) { const waiter = this.waiters.splice(index, 1)[0]; clearTimeout(waiter.timer); waiter.resolve(message); }
      else this.queue.push(message);
    });
  }
  wait(predicate) {
    const index = this.queue.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.queue.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: setTimeout(() => { this.waiters = this.waiters.filter(w => w !== waiter); reject(new Error('Wire response timed out')); }, 2000) };
      this.waiters.push(waiter);
    });
  }
  send(message) { this.ws.send(JSON.stringify(message)); }
  async authenticate(device, tupleOverride) {
    this.challenge = await this.wait(m => m.type === 'challenge');
    const c = this.challenge;
    this.send({ type: 'authenticate', deviceId: device.id, signature: sign(device.privateKey, tupleOverride ?? ['peer-auth-v1', c.origin, c.connectionId, c.nonce, device.id]) });
    return this.wait(m => ['authenticated', 'error'].includes(m.type));
  }
  async register(device, identity = generateIdentity(), conversationId = `conversation-${identity.id}`) {
    const c = this.challenge;
    this.identity = identity; this.conversationId = conversationId;
    const result = await this.request('session.register', { conversationId, publicKey: identity.publicKey, signature: sign(identity.privateKey, ['peer-session-v1', c.origin, c.connectionId, c.nonce, device.id, conversationId, identity.publicKey]) });
    this.sessionId = result.sessionId; return result;
  }
  async request(op, args = {}) {
    const id = String(++this.i); this.send({ type: 'request', id, op, args });
    const response = await this.wait(m => m.type === 'response' && m.id === id);
    if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.result;
  }
  close() { this.ws.terminate(); for (const waiter of this.waiters) clearTimeout(waiter.timer); this.waiters = []; }
}

async function fixture(t, { dbPath, fixtureKeys, initialTime = Date.now() } = {}) {
  const identities = fixtureKeys ?? { a: generateIdentity(), b: generateIdentity(), c: generateIdentity() };
  let at = initialTime;
  const server = createServer({ dbPath, demoMode: true, demoIdentities: [
    { userId: '1001', login: 'frontend', publicKey: identities.a.publicKey },
    { userId: '2002', login: 'backend', publicKey: identities.b.publicKey },
    { userId: '3003', login: 'outsider', publicKey: identities.c.publicKey },
  ], now: () => at });
  const address = await server.start(); const clients = [];
  t.after(async () => { for (const client of clients) client.close(); await server.close(); });
  async function connect(which, identity, conversationId) {
    const client = new WireClient(address.wsUrl); clients.push(client);
    const authenticated = await client.authenticate(identities[which]); assert.equal(authenticated.type, 'authenticated');
    await client.register(identities[which], identity, conversationId); return client;
  }
  return { server, address, identities, clients, connect, advance: ms => { at += ms; }, time: () => at };
}
async function pair(t, options = {}) {
  const f = await fixture(t, options); const a = await f.connect('a'); const b = await f.connect('b');
  await a.request('trust.add', { userId: '2002' }); await b.request('trust.add', { userId: '1001' });
  const room = await a.request('room.create', { maxSessions: 2 });
  const invite = await a.request('invite.create', { roomId: room.roomId, toUserId: '2002' });
  const inviteToken = new URL(invite.inviteUrl).pathname.split('/').at(-1);
  await b.request('room.join', { inviteToken });
  return { ...f, a, b, roomId: room.roomId, inviteToken };
}
const code = expected => error => error.code === expected;

test('Ed25519 identifiers and signatures bind exact domain-separated tuples', () => {
  const key = generateIdentity(); const other = generateIdentity();
  assert.equal(identityId(key.publicKey), key.id);
  const tuple = ['peer-auth-v1', 'http://127.0.0.1', 'connection', 'nonce', key.id];
  const signature = sign(key.privateKey, tuple);
  assert.equal(verify(key.publicKey, tuple, signature), true);
  assert.equal(verify(other.publicKey, tuple, signature), false);
  assert.equal(verify(key.publicKey, ['peer-enroll-v1', ...tuple.slice(1)], signature), false);
  assert.equal(verify(key.privateKey, tuple, signature), false);
});

test('fixture authentication requires explicit local mode and cannot cross into a real-auth DB', async t => {
  const key = generateIdentity(); const demoIdentities = [{ userId: '1', login: 'fixture', publicKey: key.publicKey }];
  assert.throws(() => createServer({ demoIdentities }), code('FIXTURE_MODE_REQUIRED'));
  assert.throws(() => createServer({ demoMode: true, demoIdentities, host: '0.0.0.0', publicOrigin: 'https://example.test' }), code('FIXTURE_PRODUCTION_FORBIDDEN'));
  assert.throws(() => createServer({ demoMode: true, demoIdentities, publicOrigin: 'https://example.test' }), code('FIXTURE_PRODUCTION_FORBIDDEN'));
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try { assert.throws(() => createServer({ demoMode: true, demoIdentities }), code('FIXTURE_PRODUCTION_FORBIDDEN')); }
  finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
  const folder = mkdtempSync(join(tmpdir(), 'peer-fixture-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  const dbPath = join(folder, 'room.db');
  const server = createServer({ dbPath, demoMode: true, demoIdentities }); await server.start(); await server.close();
  assert.throws(() => createServer({ dbPath }), code('AUTH_MODE_MISMATCH'));
});

test('wrong device key and replayed connection challenge cannot authenticate', async t => {
  const f = await fixture(t); const wrong = new WireClient(f.address.wsUrl); f.clients.push(wrong);
  const c = await wrong.wait(m => m.type === 'challenge');
  wrong.send({ type: 'authenticate', deviceId: f.identities.a.id, signature: sign(f.identities.b.privateKey, ['peer-auth-v1', c.origin, c.connectionId, c.nonce, f.identities.a.id]) });
  assert.equal((await wrong.wait(m => m.type === 'error')).error.code, 'AUTH_FAILED');
  const first = new WireClient(f.address.wsUrl); f.clients.push(first); await first.authenticate(f.identities.a);
  const previous = first.challenge;
  const replay = new WireClient(f.address.wsUrl); f.clients.push(replay);
  const result = await replay.authenticate(f.identities.a, ['peer-auth-v1', previous.origin, previous.connectionId, previous.nonce, f.identities.a.id]);
  assert.equal(result.error.code, 'AUTH_FAILED');
});

test('device and conversation keys cannot silently rebind identity', async t => {
  const f = await fixture(t); const a = await f.connect('a');
  assert.throws(() => f.server.store.enrollDevice({ userId: '2002', login: 'backend', publicKey: f.identities.a.publicKey }), code('DEVICE_ACCOUNT_CONFLICT'));
  const b = new WireClient(f.address.wsUrl); f.clients.push(b); await b.authenticate(f.identities.b);
  await assert.rejects(b.register(f.identities.b, a.identity, a.conversationId), code('SESSION_IDENTITY_CONFLICT'));
  const second = new WireClient(f.address.wsUrl); f.clients.push(second); await second.authenticate(f.identities.a);
  await assert.rejects(second.register(f.identities.a, generateIdentity(), a.conversationId), code('SESSION_KEY_CONFLICT'));
});

test('recipient mismatch and missing reciprocal issuer trust do not consume the invite', async t => {
  const f = await fixture(t); const a = await f.connect('a'); const b = await f.connect('b'); const c = await f.connect('c');
  await a.request('trust.add', { userId: '2002' });
  const room = await a.request('room.create');
  const invite = await a.request('invite.create', { roomId: room.roomId, toUserId: '2002' }); const token = invite.inviteUrl.split('/').at(-1);
  await assert.rejects(c.request('room.join', { inviteToken: token, inviterUserId: '1001' }), code('INVITE_RECIPIENT_MISMATCH'));
  await assert.rejects(b.request('room.join', { inviteToken: token }), code('INVITER_NOT_TRUSTED'));
  await b.request('trust.add', { userId: '1001' });
  assert.equal((await b.request('room.join', { inviteToken: token })).joined, true);
  const attackerRoom = await c.request('room.create'); await c.request('trust.add', { userId: '2002' });
  const attackerInvite = await c.request('invite.create', { roomId: attackerRoom.roomId, toUserId: '2002' });
  await assert.rejects(b.request('room.join', { inviteToken: attackerInvite.inviteUrl.split('/').at(-1), inviterUserId: '1001' }), code('INVITER_NOT_TRUSTED'));
});

test('modified, expired and revoked invites fail; redeemed retry belongs to the same conversation', async t => {
  const f = await pair(t);
  assert.equal((await f.b.request('room.join', { inviteToken: f.inviteToken })).duplicate, true);
  const b2 = await f.connect('b');
  await assert.rejects(b2.request('room.join', { inviteToken: f.inviteToken }), code('INVITE_USED'));
  const altered = `${f.inviteToken[0] === 'A' ? 'B' : 'A'}${f.inviteToken.slice(1)}`;
  await assert.rejects(b2.request('room.join', { inviteToken: altered }), code('INVITE_INVALID'));
  const second = await f.a.request('room.create');
  const invite = await f.a.request('invite.create', { roomId: second.roomId, toUserId: '2002' });
  f.advance(INVITE_TTL_MS + 1);
  await assert.rejects(b2.request('room.join', { inviteToken: invite.inviteUrl.split('/').at(-1) }), code('INVITE_EXPIRED'));
  const third = await f.a.request('room.create'); const revoked = await f.a.request('invite.create', { roomId: third.roomId, toUserId: '2002' });
  await f.a.request('room.close', { roomId: third.roomId });
  await assert.rejects(b2.request('room.join', { inviteToken: revoked.inviteUrl.split('/').at(-1) }), code('INVITE_INVALID'));
});

test('concurrent admission serializes capacity including the creator and preserves the losing invite', async t => {
  const f = await fixture(t); const a = await f.connect('a'); const b = await f.connect('b'); const b2 = await f.connect('b');
  await a.request('trust.add', { userId: '2002' }); await b.request('trust.add', { userId: '1001' });
  const room = await a.request('room.create', { maxSessions: 2 });
  const first = await a.request('invite.create', { roomId: room.roomId, toUserId: '2002' });
  const second = await a.request('invite.create', { roomId: room.roomId, toUserId: '2002' });
  const tokens = [first, second].map(i => i.inviteUrl.split('/').at(-1));
  const results = await Promise.allSettled([b.request('room.join', { inviteToken: tokens[0] }), b2.request('room.join', { inviteToken: tokens[1] })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'ROOM_FULL');
  assert.equal((await a.request('room.members', { roomId: room.roomId })).members.length, 2);
  await a.request('room.limit', { roomId: room.roomId, maxSessions: 3 });
  const losingIndex = results.findIndex(r => r.status === 'rejected');
  await [b, b2][losingIndex].request('room.join', { inviteToken: tokens[losingIndex] });
  await assert.rejects(a.request('room.limit', { roomId: room.roomId, maxSessions: 2 }), code('BELOW_MEMBER_COUNT'));
  await assert.rejects(b.request('room.limit', { roomId: room.roomId, maxSessions: 8 }), code('OWNER_REQUIRED'));
});

test('sender authority, persisted idempotency and recipient-bound ACK prevent mailbox forgery', async t => {
  const f = await pair(t); const outsider = await f.connect('c');
  const args = { roomId: f.roomId, clientMessageId: 'stable-id', kind: 'question', body: 'Implement the endpoint?', fromSessionId: outsider.sessionId, fromUserId: '3003' };
  const sent = await f.a.request('room.send', args);
  assert.equal(sent.fromSessionId, f.a.sessionId); assert.equal(sent.fromUserId, '1001');
  const event = await f.b.wait(m => m.type === 'event' && m.event === 'message');
  assert.equal(event.message.toSessionId, f.b.sessionId);
  const duplicate = await f.a.request('room.send', args); assert.equal(duplicate.id, sent.id); assert.equal(duplicate.duplicate, true);
  await assert.rejects(f.a.request('room.send', { ...args, body: 'Changed payload' }), code('IDEMPOTENCY_CONFLICT'));
  await assert.rejects(f.a.request('message.ack', { messageId: sent.id }), code('NOT_RECIPIENT'));
  await assert.rejects(outsider.request('message.ack', { messageId: sent.id }), code('NOT_RECIPIENT'));
  assert.equal((await f.b.request('inbox.pull')).messages.length, 1);
  assert.equal((await f.b.request('message.ack', { messageId: sent.id })).stage, 'handed_to_host');
  assert.equal((await f.b.request('inbox.pull')).messages.length, 0);
});

test('a different current room member cannot ACK a targeted delivery', async t => {
  const f = await pair(t); const c = await f.connect('c');
  await f.a.request('trust.add', { userId: '3003' }); await c.request('trust.add', { userId: '1001' });
  await f.a.request('room.limit', { roomId: f.roomId, maxSessions: 3 });
  const invite = await f.a.request('invite.create', { roomId: f.roomId, toUserId: '3003' }); await c.request('room.join', { inviteToken: invite.inviteUrl.split('/').at(-1) });
  const sent = await f.a.request('room.send', { roomId: f.roomId, clientMessageId: 'targeted', toSessionId: f.b.sessionId, body: 'Only backend' });
  await assert.rejects(c.request('message.ack', { messageId: sent.id }), code('NOT_RECIPIENT'));
  assert.equal((await c.request('inbox.pull')).messages.length, 0);
});

test('reconnect preserves the slot, pushes pending mail after registration, and stale close cannot remove replacement', async t => {
  const f = await pair(t);
  const old = f.b; const replacement = await f.connect('b', old.identity, old.conversationId);
  await once(old.ws, 'close').catch(() => {});
  assert.equal((await f.a.request('room.members', { roomId: f.roomId })).members.filter(m => m.sessionId === old.sessionId).length, 1);
  assert.equal((await f.a.request('room.members', { roomId: f.roomId })).members.find(m => m.sessionId === old.sessionId).connected, true);
  const sent = await f.a.request('room.send', { roomId: f.roomId, clientMessageId: 'reconnect-message', body: 'Pending until host accepts' });
  assert.equal((await replacement.wait(m => m.type === 'event' && m.event === 'message')).message.id, sent.id);
  replacement.close();
  const resumed = await f.connect('b', old.identity, old.conversationId);
  assert.equal((await resumed.wait(m => m.type === 'event' && m.event === 'message')).message.id, sent.id);
  const cleared = await f.connect('b', generateIdentity(), 'fresh-after-clear');
  assert.equal((await cleared.request('inbox.pull')).messages.length, 0);
  await assert.rejects(cleared.request('room.members', { roomId: f.roomId }), code('NOT_MEMBER'));
});

test('kick cancels queued deliveries; duplicate retry, reconnect and old invite cannot restore membership', async t => {
  const f = await pair(t);
  const args = { roomId: f.roomId, clientMessageId: 'kick-pending', body: 'Do not deliver after revocation' };
  const message = await f.a.request('room.send', args); await f.b.wait(m => m.type === 'event' && m.event === 'message');
  await f.a.request('room.kick', { roomId: f.roomId, sessionId: f.b.sessionId });
  assert.equal((await f.b.wait(m => m.type === 'event' && m.event === 'membership_revoked')).roomId, f.roomId);
  assert.equal((await f.b.request('inbox.pull')).messages.length, 0);
  await assert.rejects(f.b.request('message.ack', { messageId: message.id }), code('MEMBER_REVOKED'));
  assert.equal((await f.a.request('room.send', args)).duplicate, true);
  assert.equal(f.b.queue.filter(m => m.type === 'event' && m.event === 'message').length, 0);
  const resumed = await f.connect('b', f.b.identity, f.b.conversationId);
  assert.equal((await resumed.request('inbox.pull')).messages.length, 0);
  await assert.rejects(resumed.request('room.join', { inviteToken: f.inviteToken }), code('MEMBER_REVOKED'));
});

test('closed and expired rooms cannot deliver or acknowledge pending messages', async t => {
  const f = await pair(t);
  const message = await f.a.request('room.send', { roomId: f.roomId, clientMessageId: 'close-pending', body: 'Close this room' });
  await f.a.request('room.close', { roomId: f.roomId });
  assert.equal((await f.b.request('inbox.pull')).messages.length, 0);
  await assert.rejects(f.b.request('message.ack', { messageId: message.id }), code('ROOM_CLOSED'));
  const room2 = await f.a.request('room.create'); const invite2 = await f.a.request('invite.create', { roomId: room2.roomId, toUserId: '2002' }); await f.b.request('room.join', { inviteToken: invite2.inviteUrl.split('/').at(-1) });
  const message2 = await f.a.request('room.send', { roomId: room2.roomId, clientMessageId: 'expire-pending', body: 'Expires' });
  f.advance(ROOM_TTL_MS + 1);
  assert.equal((await f.b.request('inbox.pull')).messages.length, 0);
  await assert.rejects(f.b.request('message.ack', { messageId: message2.id }), code('ROOM_EXPIRED'));
});

test('revocation belongs to one conversation, not every conversation of the same account', async t => {
  const f = await pair(t); const b2 = await f.connect('b');
  await f.a.request('room.limit', { roomId: f.roomId, maxSessions: 3 });
  const invite = await f.a.request('invite.create', { roomId: f.roomId, toUserId: '2002' });
  await b2.request('room.join', { inviteToken: invite.inviteUrl.split('/').at(-1) });
  const sent = await f.a.request('room.send', { roomId: f.roomId, clientMessageId: 'two-backend-sessions', body: 'Separate conversations' });
  await f.a.request('room.kick', { roomId: f.roomId, sessionId: f.b.sessionId });
  await assert.rejects(f.b.request('message.ack', { messageId: sent.id }), code('MEMBER_REVOKED'));
  assert.equal((await b2.request('message.ack', { messageId: sent.id })).stage, 'handed_to_host');
  assert.equal((await b2.request('room.send', { roomId: f.roomId, clientMessageId: 'still-member', body: 'B2 remains authorized' })).fromSessionId, b2.sessionId);
  const b1 = await f.connect('b', f.b.identity, f.b.conversationId);
  await assert.rejects(b1.request('room.members', { roomId: f.roomId }), code('MEMBER_REVOKED'));
});

test('UTF-8 body limit and transport frame limit are enforced', async t => {
  const f = await pair(t);
  await assert.rejects(f.a.request('room.send', { roomId: f.roomId, clientMessageId: 'big-body', body: '가'.repeat(3000) }), code('BODY_TOO_LARGE'));
  const closed = once(f.a.ws, 'close'); f.a.ws.send('x'.repeat(MAX_FRAME_BYTES + 1));
  assert.equal((await closed)[0], 1009);
});

test('room burst budget is persisted, retries do not consume it, and window resets', async t => {
  const f = await pair(t);
  for (let i = 0; i < 30; i++) f.server.store.send(f.a.sessionId, { roomId: f.roomId, clientMessageId: `budget-${i}`, body: 'bounded' });
  assert.equal(f.server.store.send(f.a.sessionId, { roomId: f.roomId, clientMessageId: 'budget-0', body: 'bounded' }).duplicate, true);
  assert.throws(() => f.server.store.send(f.a.sessionId, { roomId: f.roomId, clientMessageId: 'budget-30', body: 'bounded' }), code('ROOM_BURST_LIMIT'));
  f.advance(60_001);
  assert.equal(f.server.store.send(f.a.sessionId, { roomId: f.roomId, clientMessageId: 'budget-30', body: 'bounded' }).duplicate, false);
});

test('pending inbox and room lifetime storage budgets reject without writing partial delivery', async t => {
  const f = await pair(t); const store = f.server.store; const ids = [];
  for (let i = 0; i < 256; i++) {
    if (i % 30 === 0) f.advance(60_001);
    ids.push(store.send(f.a.sessionId, { roomId: f.roomId, clientMessageId: `bounded-${i}`, body: 'queued' }).id);
  }
  assert.throws(() => store.send(f.a.sessionId, { roomId: f.roomId, clientMessageId: 'inbox-overflow', body: 'queued' }), code('INBOX_FULL'));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE room_id=?').get(f.roomId).n, 256);
  for (const id of ids) store.ack(f.b.sessionId, id);
  for (let i = 256; i < 1000; i++) {
    if (i % 30 === 0) f.advance(60_001);
    const message = store.send(f.a.sessionId, { roomId: f.roomId, clientMessageId: `bounded-${i}`, body: 'handed to host' });
    store.ack(f.b.sessionId, message.id);
  }
  f.advance(60_001);
  assert.throws(() => store.send(f.a.sessionId, { roomId: f.roomId, clientMessageId: 'lifetime-overflow', body: 'full' }), code('ROOM_MESSAGE_LIMIT'));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE room_id=?').get(f.roomId).n, 1000);
});

test('database restart preserves identities, memberships, message dedupe and pending inbox', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'peer-restart-')); t.after(() => rmSync(folder, { recursive: true, force: true }));
  const dbPath = join(folder, 'rooms.db');
  const f = await pair(t, { dbPath });
  const args = { roomId: f.roomId, clientMessageId: 'durable', body: 'Survives process restart' };
  const sent = await f.a.request('room.send', args);
  for (const client of f.clients) client.close(); await f.server.close();
  const restarted = await fixture(t, { dbPath, fixtureKeys: f.identities });
  const a = await restarted.connect('a', f.a.identity, f.a.conversationId);
  const b = await restarted.connect('b', f.b.identity, f.b.conversationId);
  assert.equal((await a.request('room.members', { roomId: f.roomId })).members.length, 2);
  assert.equal((await a.request('room.send', args)).id, sent.id);
  assert.equal((await b.wait(m => m.type === 'event' && m.event === 'message')).message.id, sent.id);
  await b.request('message.ack', { messageId: sent.id }); assert.equal((await b.request('inbox.pull')).messages.length, 0);
});

test('mock provider enrollment owns device_code, proves pending key and binds only provider-returned account', async t => {
  const store = createStore(); t.after(() => store.close());
  let at = 10_000; const requests = []; const key = generateIdentity(); const wrong = generateIdentity();
  let tokens = 0;
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith('/device/code')) return new Response(JSON.stringify({ device_code: 'provider_private_device_code', user_code: 'TEST-CODE', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }));
    if (url.endsWith('/oauth/access_token')) {
      assert.equal(options.body.get('device_code'), 'provider_private_device_code');
      return new Response(JSON.stringify(++tokens === 1 ? { error: 'slow_down' } : { access_token: 'mock_token_123' }));
    }
    assert.equal(url, 'https://api.github.com/user'); assert.equal(options.headers.authorization, 'Bearer mock_token_123');
    return new Response(JSON.stringify({ id: 2002, login: 'backend' }));
  };
  const enrollment = createGitHubEnrollment({ clientId: 'public-client-id', origin: 'https://peer.example', store, now: () => at, fetchImpl });
  const start = await enrollment.start(key.publicKey);
  assert.equal(JSON.stringify(start).includes('provider_private_device_code'), false);
  const tuple = ['peer-enroll-v1', 'https://peer.example', start.enrollmentId, start.nonce];
  await assert.rejects(enrollment.poll(start.enrollmentId, sign(wrong.privateKey, tuple)), code('ENROLLMENT_PROOF_INVALID'));
  assert.equal((await enrollment.poll(start.enrollmentId, sign(key.privateKey, tuple))).status, 'pending'); assert.equal(tokens, 0);
  at += 5000;
  const slow = await enrollment.poll(start.enrollmentId, sign(key.privateKey, tuple)); assert.equal(slow.status, 'slow_down'); assert.equal(slow.interval, 10);
  at += 10_000;
  const success = await enrollment.poll(start.enrollmentId, sign(key.privateKey, tuple)); assert.equal(success.status, 'success'); assert.equal(success.user.id, '2002'); assert.equal(success.deviceId, key.id);
  assert.equal(JSON.stringify(success).includes('mock_token'), false);
  assert.equal((await enrollment.poll(start.enrollmentId, sign(key.privateKey, tuple))).status, 'success'); assert.equal(tokens, 2);
  assert.equal(store.device(key.id).user_id, '2002');
  assert.equal(requests[0].options.body.has('scope'), false);
});
