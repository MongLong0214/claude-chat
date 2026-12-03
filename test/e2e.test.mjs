// End-to-end over real processes: the relay entry point and the plugin's client executable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLIENT = path.join(ROOT, 'plugin/bin/peer.mjs');
const until = async (fn, ms = 10_000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 50)); } };

function startRelay(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.mjs')], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  child.stdout.on('data', chunk => lines.push(...String(chunk).trim().split('\n')));
  const ready = until(() => lines.some(line => line.includes('peer relay listening')));
  return { child, lines, ready, stop: () => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); }) };
}

function client(home, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLIENT, ...args], { env: { ...process.env, PEER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('exit', () => resolve(out));
    child.stdin.end(JSON.stringify(input));
  });
}
const call = async (home, conversationId, op, args = {}) => JSON.parse(await client(home, ['call'], { conversationId, op, args }));

function listener(home, conversationId) {
  const child = spawn(process.execPath, [CLIENT, 'listen'], { env: { ...process.env, PEER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  const events = []; let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let i; while ((i = buffer.indexOf('\n')) >= 0) { events.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); }
  });
  child.stdin.end(JSON.stringify({ conversationId }));
  return { events, stop: () => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); }) };
}

test('two machines collaborate through a relay that restarts, and a leaked invite is useless', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'peer-e2e-'));
  const fe = path.join(dir, 'fe'), be = path.join(dir, 'be'), attacker = path.join(dir, 'attacker');
  const port = String(20000 + Math.floor(Math.random() * 20000));
  const env = { PEER_PORT: port, PEER_DB: path.join(dir, 'relay.sqlite') };
  let relay = startRelay(env);
  t.after(async () => { await relay.stop(); rmSync(dir, { recursive: true, force: true }); });
  await relay.ready;
  const server = `http://127.0.0.1:${port}`;

  const room = await call(fe, 'conv-fe', 'create', { name: 'FE', server });
  assert.equal(room.ok, true);
  const invite = await call(fe, 'conv-fe', 'invite');
  assert.equal((await call(be, 'conv-be', 'join', { inviteUrl: invite.result.inviteUrl, name: 'BE' })).ok, true);
  const leaked = await call(attacker, 'conv-x', 'join', { inviteUrl: invite.result.inviteUrl, name: 'X' });
  assert.equal(leaked.error.code, 'INVITE_USED');
  assert.equal((await call(attacker, 'conv-x', 'send', { body: 'hi' })).error.code, 'NO_ROOM');

  const beListener = listener(be, 'conv-be');
  const question = await call(fe, 'conv-fe', 'send', { body: 'Login response shape?', clientMessageId: 'q1' });
  await until(() => beListener.events.some(e => e.message?.id === question.result.messageId));

  // Relay restarts with the same database: membership survives, unacknowledged mail is redelivered.
  await relay.stop();
  relay = startRelay(env);
  await relay.ready;
  const before = beListener.events.length;
  await until(() => beListener.events.slice(before).some(e => e.message?.id === question.result.messageId), 20_000);
  const delivered = beListener.events.find(e => e.message?.id === question.result.messageId);
  await call(be, 'conv-be', 'ack', { memberId: delivered.memberId, messageId: question.result.messageId });
  assert.equal((await call(fe, 'conv-fe', 'send', { body: 'Login response shape?', clientMessageId: 'q1' })).result.duplicate, true);

  const answer = await call(be, 'conv-be', 'send', { body: '{ accessToken }', replyTo: question.result.messageId });
  assert.equal(answer.ok, true);
  const feListener = listener(fe, 'conv-fe');
  await until(() => feListener.events.some(e => e.message?.replyTo === question.result.messageId));

  assert.equal((await call(fe, 'conv-fe', 'leave')).result.closed, true);
  await until(() => beListener.events.some(e => e.type === 'revoked'));
  assert.equal((await call(be, 'conv-be', 'send', { body: 'still there?' })).error.code, 'ROOM_CLOSED');
  await Promise.all([beListener.stop(), feListener.stop()]);
  assert.equal(relay.lines.some(line => line.includes('Login response shape') || line.includes(invite.result.inviteUrl.split('/i/')[1])), false);
});

test('host mode: the bundled relay runs from the plugin and teammates reach it through its URL', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'peer-host-'));
  const fe = path.join(dir, 'fe'), be = path.join(dir, 'be');
  const hostProcess = spawn(process.execPath, [CLIENT, 'host'], { env: { ...process.env, PEER_HOME: fe, PEER_TUNNEL: 'local' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  hostProcess.stdout.on('data', chunk => { out += chunk; });
  t.after(() => { hostProcess.kill('SIGTERM'); rmSync(dir, { recursive: true, force: true }); });
  await until(() => out.includes('"ready"'));
  const { url } = JSON.parse(out.split('\n')[0]);

  const room = await call(fe, 'conv-fe', 'create', { name: 'FE', server: url, hosted: true });
  assert.equal(room.ok, true);
  assert.equal((await call(fe, 'conv-fe', 'status')).result.relay, null); // Hosting never becomes the shared relay.
  const { result: { inviteUrl } } = await call(fe, 'conv-fe', 'invite');
  assert.ok(inviteUrl.startsWith(url + '/i/'));
  await call(be, 'conv-be', 'join', { inviteUrl, name: 'BE' });
  const beListener = listener(be, 'conv-be');
  await call(fe, 'conv-fe', 'send', { body: 'hosted hello' });
  await until(() => beListener.events.some(e => e.message?.body === 'hosted hello'));
  await beListener.stop();

  const exited = new Promise(resolve => hostProcess.once('exit', resolve));
  hostProcess.kill('SIGTERM');
  await exited;
  assert.equal((await call(be, 'conv-be', 'send', { body: 'anyone?' })).error.code, 'RELAY_UNREACHABLE');
});
