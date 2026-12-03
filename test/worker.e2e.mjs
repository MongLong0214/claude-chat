// Runs the client against the Cloudflare relay locally (wrangler dev), including a restart.
// npm run test:worker
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT, call, listener, until } from './helpers.mjs';

function wranglerDev(port, persist) {
  const child = spawn(path.join(ROOT, 'node_modules/.bin/wrangler'), ['dev', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', persist, '--show-interactive-dev-session=false'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  let out = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const ready = until(() => fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false), 60_000);
  return { ready, output: () => out, stop: () => new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill('SIGINT'); }) };
}

test('Cloudflare relay: rooms, E2EE delivery, leaked invite, restart redelivery, close', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'peer-worker-'));
  const fe = path.join(dir, 'fe'), be = path.join(dir, 'be'), attacker = path.join(dir, 'x');
  const port = 30000 + Math.floor(Math.random() * 20000);
  const persist = path.join(dir, 'state');
  let dev = wranglerDev(port, persist);
  t.after(async () => { await dev.stop(); rmSync(dir, { recursive: true, force: true }); });
  await dev.ready;
  const server = `http://127.0.0.1:${port}`;

  assert.equal((await call(fe, 'fe', 'create', { name: 'FE', server })).ok, true);
  const { result: { inviteUrl } } = await call(fe, 'fe', 'invite');
  assert.ok(inviteUrl.startsWith(server + '/i/'));
  assert.equal((await call(be, 'be', 'join', { inviteUrl, name: 'BE' })).ok, true);
  assert.equal((await call(attacker, 'x', 'join', { inviteUrl, name: 'X' })).error.code, 'INVITE_USED');
  assert.deepEqual((await call(be, 'be', 'members')).result.members.map(m => m.name), ['FE', 'BE']);

  const beListener = listener(be, 'be');
  t.after(() => beListener.stop());
  const question = await call(fe, 'fe', 'send', { body: 'contract?', clientMessageId: 'q1' });
  await until(() => beListener.events.some(e => e.message?.body === 'contract?' && e.message.from.name === 'FE'));
  assert.equal((await call(fe, 'fe', 'send', { body: 'contract?', clientMessageId: 'q1' })).result.duplicate, true);

  // Restart the relay: storage persists and the unacknowledged message comes back.
  await dev.stop();
  dev = wranglerDev(port, persist);
  await dev.ready;
  const seen = beListener.events.length;
  await until(() => beListener.events.slice(seen).some(e => e.message?.id === question.result.messageId), 45_000);
  const delivered = beListener.events.find(e => e.message?.id === question.result.messageId);
  assert.equal((await call(be, 'be', 'ack', { memberId: delivered.memberId, messageId: question.result.messageId })).result.acked, true);

  const feListener = listener(fe, 'fe');
  t.after(() => feListener.stop());
  await call(be, 'be', 'send', { body: 'answer', replyTo: question.result.messageId });
  await until(() => feListener.events.some(e => e.message?.replyTo === question.result.messageId && e.message.body === 'answer'));

  assert.equal((await call(fe, 'fe', 'leave')).result.closed, true);
  await until(() => beListener.events.some(e => e.type === 'revoked'));
  assert.equal((await call(be, 'be', 'send', { body: 'still there?' })).error.code, 'ROOM_CLOSED');
});
