import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.mjs';
import { PeerClient, inviteToken } from '../src/client.mjs';
import { generateIdentity } from '../src/protocol.mjs';

// This demo uses real localhost WebSockets and SQLite, with fixture accounts.
// Agent replies and host acceptance below are scripted, not live Claude turns.
function receive(client) {
  const queue = [], waiters = [];
  client.on('message', message => {
    const waiter = waiters.shift();
    if (waiter) { clearTimeout(waiter.timer); waiter.resolve(message); }
    else queue.push(message);
  });
  return () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve, reject) => {
    const waiter = { resolve, reject };
    waiter.timer = setTimeout(() => {
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
      reject(new Error('Demo timed out waiting for a WebSocket message.'));
    }, 5000);
    waiters.push(waiter);
  });
}

const directory = await mkdtemp(path.join(tmpdir(), 'peer-protocol-demo-'));
const identities = [
  { userId: '1001', login: 'frontend-demo', device: generateIdentity(), conversation: generateIdentity() },
  { userId: '1002', login: 'backend-demo', device: generateIdentity(), conversation: generateIdentity() },
  { userId: '1003', login: 'outsider-demo', device: generateIdentity(), conversation: generateIdentity() }
];
const clients = [];
let server;
try {
  server = createServer({
    dbPath: path.join(directory, 'demo.sqlite'), demoMode: true,
    demoIdentities: identities.map(({ userId, login, device }) => ({ userId, login, publicKey: device.publicKey }))
  });
  const { origin } = await server.start();
  const makeClient = (identity) => {
    const client = new PeerClient({ origin, deviceIdentity: identity.device,
      conversationIdentity: identity.conversation, conversationId: identity.login + '-conversation', reconnect: false });
    clients.push(client); return client;
  };
  const [fe, be, outsider] = identities.map(makeClient);
  const nextFE = receive(fe), nextBE = receive(be);
  await Promise.all(clients.map(client => client.connect()));

  // Equivalent to the two explicit human partner-setup steps.
  await fe.request('trust.add', { userId: identities[1].userId });
  await be.request('trust.add', { userId: identities[0].userId });
  const room = await fe.request('room.create', { maxSessions: 2 });
  const invitation = await fe.request('invite.create', { roomId: room.roomId, toUserId: identities[1].userId });
  const token = inviteToken(invitation.inviteUrl, origin);
  await assert.rejects(outsider.request('room.join', { inviteToken: token }), { code: 'INVITE_RECIPIENT_MISMATCH' });
  await be.request('room.join', { inviteToken: token });
  assert.equal((await fe.request('room.members', { roomId: room.roomId })).members.length, 2);

  const question = { roomId: room.roomId, clientMessageId: 'demo-contract-question', kind: 'question',
    body: 'Login API contract: which endpoint and successful response should the FE use?' };
  const sent = await fe.request('room.send', question);
  const incoming = await nextBE();
  assert.equal(incoming.id, sent.id);
  assert.equal((await be.request('inbox.pull')).messages.length, 1, 'Socket receipt must not consume the message.');
  // A simulated host accepts the input here. Real Mod acceptance is a separate release gate.
  await be.request('message.ack', { messageId: incoming.id });
  const reply = await be.request('room.send', { roomId: room.roomId, clientMessageId: 'demo-contract-answer',
    kind: 'answer', replyTo: incoming.id, body: 'Demo contract: POST /api/login returns { user: { id, name } }.' });
  assert.equal((await nextFE()).replyTo, sent.id);
  await fe.request('message.ack', { messageId: reply.id });
  const duplicate = await fe.request('room.send', question);
  assert.equal(duplicate.id, sent.id); assert.equal(duplicate.duplicate, true);

  be.close();
  const queued = await fe.request('room.send', { roomId: room.roomId, clientMessageId: 'demo-offline-update',
    kind: 'update', body: 'FE will add validation and loading states using that contract.' });
  const resumedBE = makeClient(identities[1]);
  const nextResumedBE = receive(resumedBE);
  await resumedBE.connect();
  assert.equal((await nextResumedBE()).id, queued.id);
  assert.equal(resumedBE.sessionId, be.sessionId);
  assert.equal((await fe.request('room.members', { roomId: room.roomId })).members.length, 2);
  await resumedBE.request('message.ack', { messageId: queued.id });
  await fe.request('room.kick', { roomId: room.roomId, sessionId: resumedBE.sessionId });
  await assert.rejects(resumedBE.request('room.send', { roomId: room.roomId, clientMessageId: 'demo-after-kick',
    body: 'This must be rejected.' }), { code: 'MEMBER_REVOKED' });
  await fe.request('room.close', { roomId: room.roomId });

  console.log(JSON.stringify({
    result: 'PASS', mode: 'Local protocol demo; fixture accounts and scripted agents; no live GitHub or Claude',
    checks: {
      stolenInviteRejected: true, intendedRecipientJoinedAfterRejection: true,
      exactTwoConversationRoom: true, websocketQuestionAndReply: true,
      noAckOnSocketReceipt: true, duplicateSendReusesMessageId: true,
      pendingMessageRecoveredAfterReconnect: true, reconnectDoesNotConsumeAnotherSlot: true,
      kickedConversationDenied: true
    },
    cleanup: 'Temporary database and in-memory fixture keys are discarded after this run.'
  }, null, 2));
} finally {
  for (const client of clients) client.close();
  if (server) await server.close();
  await rm(directory, { recursive: true, force: true });
}
