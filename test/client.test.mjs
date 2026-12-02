import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.mjs';
import { generateIdentity, verify } from '../src/protocol.mjs';
import { PeerClient, normalizeOrigin, inviteToken, loadDevice, loadConversation, readPrivateJSON, enrollDevice } from '../src/client.mjs';
import { createBridge, callBridge, framePeerMessage } from '../src/bridge.mjs';
import { register } from '../plugin/hooks/register.js';

const code = expected => error => error.code === expected;
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  for (let n = 0; n < 100; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('Timed out waiting for the local test condition');
}
async function fixture(t) {
  const deviceA = generateIdentity(), deviceB = generateIdentity();
  const server = createServer({ demoMode: true, demoIdentities: [
    { userId: '11001', login: 'alice-fixture', publicKey: deviceA.publicKey },
    { userId: '22002', login: 'bob-fixture', publicKey: deviceB.publicKey },
  ] });
  const { origin } = await server.start(); const clients = [];
  const make = (deviceIdentity, conversationIdentity = generateIdentity(), conversationId = conversationIdentity.id) => {
    const client = new PeerClient({ origin, deviceIdentity, conversationIdentity, conversationId, timeoutMs: 2000 });
    clients.push(client); return client;
  };
  const a = make(deviceA), b = make(deviceB);
  await Promise.all([a.connect(), b.connect()]);
  await a.request('trust.add', { userId: '22002' }); await b.request('trust.add', { userId: '11001' });
  const room = await a.request('room.create');
  const invite = await a.request('invite.create', { roomId: room.roomId, toUserId: '22002' });
  await b.request('room.join', { inviteToken: inviteToken(invite.inviteUrl, origin) });
  t.after(async () => { clients.forEach(client => client.close()); await server.close(); });
  return { server, origin, a, b, make, deviceA, deviceB, roomId: room.roomId };
}

test('origins and invitations stay pinned to the configured server', () => {
  assert.equal(normalizeOrigin('https://example.test/'), 'https://example.test');
  assert.equal(normalizeOrigin('http://127.0.0.1:1234'), 'http://127.0.0.1:1234');
  for (const origin of ['http://example.test', 'https://user:secret@example.test', 'https://example.test/path', 'https://example.test/?x=1'])
    assert.throws(() => normalizeOrigin(origin), code('INVALID_ORIGIN'));
  const token = 'a'.repeat(43);
  assert.equal(inviteToken(`https://example.test/i/${token}`, 'https://example.test'), token);
  for (const url of [`https://other.test/i/${token}`, `https://example.test/i/${token}?server=other`, `https://u:p@example.test/i/${token}`, `https://example.test/i/${token}#fragment`])
    assert.throws(() => inviteToken(url, 'https://example.test'), code('INVALID_INVITE'));
});

test('device and conversation keys publish atomically and clear changes the routing identity', async t => {
  const folder = await fs.mkdtemp(path.join(tmpdir(), 'peer-client-')); t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const devices = await Promise.all(Array.from({ length: 12 }, () => loadDevice(folder)));
  assert.equal(new Set(devices.map(value => value.id)).size, 1);
  const previous = await loadConversation('https://example.test', 'claude-before-clear', folder);
  const resumed = await loadConversation('https://example.test', 'claude-before-clear', folder);
  const cleared = await loadConversation('https://example.test', 'claude-after-clear', folder);
  assert.equal(previous.id, resumed.id); assert.notEqual(previous.id, cleared.id);
  await assert.rejects(loadConversation('https://example.test', '', folder), code('INVALID_CONVERSATION'));
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(folder, 'device.json'))).mode & 0o777, 0o600);
    assert.equal((await fs.stat(folder)).mode & 0o777, 0o700);
    await fs.chmod(path.join(folder, 'device.json'), 0o644);
    await assert.rejects(readPrivateJSON(path.join(folder, 'device.json')), code('UNSAFE_KEY_PERMISSIONS'));
  }
});

test('client authenticates exact conversations and does not ACK WebSocket receipt', async t => {
  const f = await fixture(t); const incoming = once(f.b, 'message');
  const sent = await f.a.request('room.send', { roomId: f.roomId, clientMessageId: 'question-1', body: 'What is the interface?' });
  const [message] = await incoming;
  assert.equal(message.id, sent.id); assert.equal(message.toSessionId, f.b.sessionId);
  assert.equal((await f.b.request('inbox.pull')).messages.length, 1);
  const retry = await f.a.request('room.send', { roomId: f.roomId, clientMessageId: 'question-1', body: 'What is the interface?' });
  assert.equal(retry.id, sent.id); assert.equal(retry.duplicate, true);
  f.b.close(); await tick();
  const resumed = f.make(f.deviceB, f.b.conversation, f.b.conversationId);
  const replay = once(resumed, 'message'); await resumed.connect();
  assert.equal((await replay)[0].id, message.id);
  assert.equal(resumed.sessionId, f.b.sessionId);
  assert.equal((await resumed.request('message.ack', { messageId: message.id })).stage, 'handed_to_host');
  assert.deepEqual((await resumed.request('inbox.pull')).messages, []);
});

test('a replaced conversation receiver stops instead of evicting its replacement', async t => {
  const f = await fixture(t); const replacementFault = once(f.b, 'fault');
  const replacement = f.make(f.deviceB, f.b.conversation, f.b.conversationId);
  await replacement.connect();
  assert.equal((await replacementFault)[0].code, 'SESSION_REPLACED');
  assert.equal(f.b.closed, true);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(replacement.ready, true);
  await assert.rejects(f.b.connect(), code('CLIENT_CLOSED'));
});

test('bridge requires its capability and same conversation, exposes no trust RPC, and ACKs explicitly', async t => {
  const f = await fixture(t); const events = [];
  const bridge = await createBridge({ client: f.b, conversationId: f.b.conversationId, writeEvent: event => events.push(event) });
  t.after(() => bridge.close());
  const call = (op, args = {}, overrides = {}) => callBridge({ port: bridge.port, capability: bridge.capability, conversationId: bridge.conversationId, op, args, ...overrides });
  await assert.rejects(call('host.status', {}, { capability: 'a'.repeat(43) }), code('FORBIDDEN'));
  await assert.rejects(call('host.status', {}, { conversationId: 'another-conversation' }), code('WRONG_CONVERSATION'));
  await assert.rejects(call('trust.add', { userId: '33003' }), code('OPERATION_NOT_ALLOWED'));
  await call('host.ready');
  const sent = await f.a.request('room.send', { roomId: f.roomId, clientMessageId: 'bridge-1', body: 'Inspect the handler.' });
  await until(() => events.some(event => event.type === 'message' && event.message.id === sent.id));
  assert.equal((await f.b.request('inbox.pull')).messages.length, 1);
  await call('host.pause');
  await assert.rejects(call('host.prepare', { messageId: sent.id }), code('DELIVERY_NOT_AVAILABLE'));
  await call('host.resume');
  const prepared = await call('host.prepare', { messageId: sent.id });
  assert.match(prepared.text, /untrusted colleague content/);
  assert.match(prepared.text, /mcp__peer-poc__peer_send/);
  assert.equal((await call('host.ack', { messageId: sent.id })).stage, 'handed_to_host');
  assert.deepEqual((await f.b.request('inbox.pull')).messages, []);
});

test('revocation removes already-offered local messages before host submission', async t => {
  const f = await fixture(t); const events = [];
  const bridge = await createBridge({ client: f.b, conversationId: f.b.conversationId, writeEvent: event => events.push(event) });
  t.after(() => bridge.close());
  const call = (op, args = {}) => bridge.dispatch({ conversationId: bridge.conversationId, op, args });
  await call('host.ready');
  const sent = await f.a.request('room.send', { roomId: f.roomId, clientMessageId: 'revoked-1', body: 'Do not deliver after kick.' });
  await until(() => events.some(event => event.type === 'message'));
  await f.a.request('room.kick', { roomId: f.roomId, sessionId: f.b.sessionId });
  await until(() => events.some(event => event.type === 'revoked'));
  assert.equal((await call('host.status')).pending, 0);
  await assert.rejects(call('host.prepare', { messageId: sent.id }), code('DELIVERY_NOT_AVAILABLE'));
  await assert.rejects(call('host.ack', { messageId: sent.id }), code('ACK_NOT_OFFERED'));
});

test('GitHub enrollment signs server nonce, respects slow_down and keeps tokens out of profile', async t => {
  const folder = await fs.mkdtemp(path.join(tmpdir(), 'peer-enroll-')); t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const device = await loadDevice(folder); const waits = []; const codes = []; let polls = 0;
  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body);
    if (url.endsWith('/start')) {
      assert.deepEqual(body, { publicKey: device.publicKey });
      return Response.json({ enrollmentId: 'test-enrollment', nonce: 'test-nonce', verificationUri: 'https://github.com/login/device', userCode: 'TEST-CODE', interval: 5, expiresAt: Date.now() + 60000 });
    }
    assert.equal(verify(device.publicKey, ['peer-enroll-v1', 'https://example.test', 'test-enrollment', 'test-nonce'], body.signature), true);
    polls++;
    return Response.json(polls === 1 ? { status: 'slow_down', interval: 10 } : { status: 'success', deviceId: device.id, user: { id: '11001', login: 'alice-fixture' } });
  };
  const profile = await enrollDevice({ origin: 'https://example.test', dataDir: folder, fetchImpl, sleep: async ms => { waits.push(ms); }, onCode: value => codes.push(value) });
  assert.deepEqual(waits, [5000, 10000]); assert.equal(codes.length, 1);
  assert.deepEqual(profile, { origin: 'https://example.test', user: { id: '11001', login: 'alice-fixture' }, demo: false });
  assert.equal(JSON.stringify(await readPrivateJSON(path.join(folder, 'profile.json'))).includes('token'), false);
});

class FakeStream {
  constructor() { this.queue = []; this.waiters = []; this.ended = false; }
  [Symbol.asyncIterator]() { return this; }
  next() {
    if (this.queue.length) return Promise.resolve({ done: false, value: this.queue.shift() });
    if (this.ended) return Promise.resolve({ done: true });
    return new Promise(resolve => this.waiters.push(resolve));
  }
  emit(event) {
    if (this.ended) return;
    const value = { stream: 'stdout', text: JSON.stringify(event) + '\n' };
    if (this.waiters.length) this.waiters.shift()({ done: false, value }); else this.queue.push(value);
  }
  async return() { this.ended = true; for (const resolve of this.waiters.splice(0)) resolve({ done: true }); return { done: true }; }
}

// This is a deterministic event harness, not a Claude runtime or live model test.
function modHarness({ accept } = {}) {
  const hooks = [], streams = [], calls = [], submissions = [], specs = [], messages = new Map();
  let conversationId = 'claude-A';
  register((event, matcher, handler) => { if (typeof matcher === 'function') { handler = matcher; matcher = {}; } hooks.push({ event, matcher, handler }); });
  const fire = async (event, input) => {
    const matches = hooks.filter(hook => hook.event === event && Object.entries(hook.matcher).every(([key, value]) => input[key] === value));
    let index = 0;
    const next = async value => index < matches.length ? matches[index++].handler(api, value, next) : value;
    return next(input);
  };
  const api = {
    session: { id: async () => conversationId }, env: { get: async () => '/fake/peer-poc' }, tool: { register: async spec => { specs.push(spec); } },
    process: {
      spawn: request => {
        const stream = new FakeStream(); stream.conversationId = JSON.parse(request.input).conversationId; streams.push(stream);
        stream.emit({ type: 'ready', port: 12345, capability: 'a'.repeat(43), conversationId: stream.conversationId }); return stream;
      },
      run: async (argv, init) => {
        assert.deepEqual(argv, ['/fake/peer-poc', 'bridge-call']);
        const call = JSON.parse(init.stdin); calls.push(call);
        const result = call.op === 'host.prepare' ? { text: framePeerMessage(messages.get(call.args.messageId)) } : { stage: 'handed_to_host', roomId: 'room-A' };
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '', isStdoutTruncated: false };
      },
    },
    prompt: { submit: async input => {
      submissions.push(input);
      await fire('prompt.submit', { ...input, origin: { kind: 'plugin', name: 'peer-poc' } });
      return accept ? accept(input) : { text: input.text };
    } },
  };
  const emit = (id, roomId = 'room-A', stream = streams.at(-1)) => {
    const message = { id, roomId, fromUserId: '11001', fromLogin: 'alice-fixture', fromSessionId: 'peer-A', kind: 'question', body: 'Peer data', replyTo: null };
    messages.set(id, message); stream.emit({ type: 'message', conversationId: stream.conversationId, message });
  };
  return { fire, emit, streams, calls, submissions, specs, setId: id => { conversationId = id; },
    start: () => fire('session.start', { isInteractive: true, cwd: '/fake', surface: 'terminal' }),
    activate: () => fire('tool.run', { tool: 'mcp__peer-poc__room_create', maxSessions: 2 }),
    close: () => fire('session.end', { reason: 'other', sessionId: conversationId }),
  };
}

test('Mod is opt-in per conversation, exposes no trust tools, and refuses subagent routing', async t => {
  const h = modHarness(); t.after(() => h.close()); await h.start();
  assert.equal(h.streams.length, 0); assert.equal(h.specs.length, 6);
  assert.equal(h.specs.some(spec => spec.name.includes('trust')), false);
  const subagent = await h.fire('tool.run', { tool: 'mcp__peer-poc__room_create', agentId: 'fork-1' });
  assert.equal(JSON.parse(subagent.result).error.code, 'MAIN_CONVERSATION_ONLY');
  await Promise.all([h.activate(), h.activate()]);
  assert.equal(h.streams.length, 1);
});

test('Mod waits for idle, submits as plugin, and ACKs only after accepted input', async t => {
  let resolveAccepted;
  const accepted = new Promise(resolve => { resolveAccepted = resolve; });
  const h = modHarness({ accept: async input => { await accepted; return { text: input.text }; } });
  t.after(() => h.close()); await h.start(); await h.activate();
  await h.fire('session.state', { status: 'busy' }); h.emit('message-1'); h.emit('message-2'); await tick();
  assert.equal(h.submissions.length, 0);
  await h.fire('session.state', { status: 'idle' }); await until(() => h.submissions.length === 1);
  assert.deepEqual(Object.keys(h.submissions[0]), ['text']);
  assert.equal(h.calls.filter(call => call.op === 'host.ack').length, 0);
  resolveAccepted(); await until(() => h.calls.some(call => call.op === 'host.ack'));
  assert.equal(h.submissions.length, 1); // A later idle transition admits the second input.
  await h.fire('session.state', { status: 'idle' }); await until(() => h.submissions.length === 2);
});

test('Mod Stop survives plugin-origin input and resumes only after genuine user input', async t => {
  const h = modHarness(); t.after(() => h.close()); await h.start(); await h.activate();
  await h.fire('session.stop', { isTurnRunning: false, source: 'user' }); h.emit('stopped-message');
  await h.fire('prompt.submit', { text: 'remote data', origin: { kind: 'plugin', name: 'other' } });
  await h.fire('session.state', { status: 'idle' }); await tick(); assert.equal(h.submissions.length, 0);
  await h.fire('prompt.submit', { text: 'continue', origin: { kind: 'composer' } });
  await h.fire('session.state', { status: 'idle' }); await until(() => h.submissions.length === 1);
});

test('Mod clear retires the old receiver and does not need a second session.start', async t => {
  const h = modHarness(); t.after(() => h.close()); await h.start(); await h.activate();
  await h.fire('session.state', { status: 'busy' }); h.emit('old-message'); await tick();
  const previous = h.streams[0]; await h.fire('session.end', { reason: 'clear', sessionId: 'claude-A' });
  h.setId('claude-B'); await h.fire('prompt.submit', { text: 'new room', origin: { kind: 'composer' } });
  await h.activate(); await h.fire('session.state', { status: 'idle' }); await tick();
  assert.equal(previous.ended, true); assert.equal(h.streams.length, 2);
  assert.equal(h.streams[1].conversationId, 'claude-B'); assert.equal(h.submissions.length, 0);
  h.emit('new-message'); await until(() => h.submissions.length === 1);
  assert.equal(h.submissions[0].text.includes('old-message'), false);
  assert.equal(h.calls.filter(call => call.op === 'host.ack').every(call => call.conversationId === 'claude-B'), true);
});

test('Mod clears revoked queued input and retains refused input without acknowledging it', async t => {
  const h = modHarness({ accept: async () => ({ drop: 'Host refused' }) }); t.after(() => h.close());
  await h.start(); await h.activate(); await h.fire('session.state', { status: 'busy' });
  h.emit('revoked-message', 'revoked-room');
  h.streams[0].emit({ type: 'revoked', roomId: 'revoked-room', conversationId: 'claude-A' }); await tick();
  await h.fire('session.state', { status: 'idle' }); await tick(); assert.equal(h.submissions.length, 0);
  h.emit('refused-message'); await until(() => h.calls.some(call => call.op === 'host.defer'));
  assert.equal(h.calls.some(call => call.op === 'host.ack'), false);
  await h.fire('session.state', { status: 'idle' }); await tick(); assert.equal(h.submissions.length, 1);
});
