// End-to-end over real processes: the relay entry point and the plugin's client executable.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { CLIENT, call, listener, startRelay, until } from './helpers.mjs';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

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
  assert.notEqual((await call(fe, 'conv-fe', 'status')).result.relay, url); // Hosting never becomes the shared relay.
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

test('end-to-end encryption: the relay stores only ciphertext and drops what does not open', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'peer-e2ee-'));
  const fe = path.join(dir, 'fe'), be = path.join(dir, 'be');
  const port = String(20000 + Math.floor(Math.random() * 20000));
  const dbPath = path.join(dir, 'relay.sqlite');
  const relay = startRelay({ PEER_PORT: port, PEER_DB: dbPath });
  t.after(async () => { await relay.stop(); rmSync(dir, { recursive: true, force: true }); });
  await relay.ready;
  const server = `http://127.0.0.1:${port}`;

  await call(fe, 'conv-fe', 'create', { name: 'Frontend-Secret-Name', server });
  const { result: { inviteUrl } } = await call(fe, 'conv-fe', 'invite');
  assert.match(inviteUrl, /#[A-Za-z0-9_-]{43}$/);
  assert.equal((await call(be, 'conv-be', 'join', { inviteUrl: inviteUrl.split('#')[0] })).error.code, 'INVALID_INVITE');
  await call(be, 'conv-be', 'join', { inviteUrl, name: 'BE' });
  assert.deepEqual((await call(be, 'conv-be', 'members')).result.members.map(m => m.name), ['Frontend-Secret-Name', 'BE']);

  const beListener = listener(be, 'conv-be');
  t.after(() => beListener.stop());
  await call(fe, 'conv-fe', 'send', { body: 'TOP-SECRET-PLAINTEXT', clientMessageId: 'x' });
  await until(() => beListener.events.some(e => e.message?.body === 'TOP-SECRET-PLAINTEXT' && e.message.from.name === 'Frontend-Secret-Name'));

  // A relay (or anyone with a member secret) cannot inject readable messages without the room key.
  const feSecret = JSON.parse(readFileSync(path.join(fe, 'conversations', readdirSync(path.join(fe, 'conversations'))[0]), 'utf8')).memberships[0].secret;
  await fetch(server + '/v1/send', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + feSecret },
    body: JSON.stringify({ clientMessageId: 'forged', body: 'p1.' + Buffer.alloc(48).toString('base64url') }) });
  await call(fe, 'conv-fe', 'send', { body: 'after-forgery', clientMessageId: 'y' });
  await until(() => beListener.events.some(e => e.message?.body === 'after-forgery'));
  // Unacknowledged messages are pushed again with each new one; the plugin de-duplicates by id.
  assert.deepEqual([...new Set(beListener.events.filter(e => e.type === 'message').map(e => e.message.body))], ['TOP-SECRET-PLAINTEXT', 'after-forgery']);

  const stored = readFileSync(dbPath).toString('latin1') + (existsSync(dbPath + '-wal') ? readFileSync(dbPath + '-wal').toString('latin1') : '');
  assert.equal(stored.includes('TOP-SECRET-PLAINTEXT'), false);
  assert.equal(stored.includes('Frontend-Secret-Name'), false);
});
