#!/usr/bin/env node
// Peer client used by the plugin. Zero dependencies (Node.js >= 22 global fetch/WebSocket)
// so it runs straight from the installed plugin directory.
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export class PeerError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export const peerHome = () => path.resolve(process.env.PEER_HOME || path.join(homedir(), '.peer'));
const configFile = () => path.join(peerHome(), 'config.json');
const conversationFile = (conversationId) =>
  path.join(peerHome(), 'conversations', createHash('sha256').update(conversationId).digest('hex') + '.json');

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}
async function writePrivate(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(temp, file);
}

export const readConfig = () => readJson(configFile(), {});
export const writeConfig = (config) => writePrivate(configFile(), config);

export function normalizeServer(value) {
  let url;
  try { url = new URL(value); } catch { throw new PeerError('INVALID_SERVER', 'No relay configured. Give the relay URL (https://...) when creating a room.'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new PeerError('INVALID_SERVER', 'The relay must use https (http only on localhost).');
  return url.origin;
}

export function parseInvite(inviteUrl) {
  let url;
  try { url = new URL(inviteUrl); } catch { throw new PeerError('INVALID_INVITE', 'Paste the complete invitation URL.'); }
  const match = /^\/i\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
  if (!match) throw new PeerError('INVALID_INVITE', 'This is not a Peer invitation URL.');
  return { server: normalizeServer(url.origin), token: match[1] };
}

export async function api(server, route, args = {}, secret) {
  let response;
  try {
    response = await fetch(server + route, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', ...(secret ? { authorization: `Bearer ${secret}` } : {}) },
      body: JSON.stringify(args) });
  } catch { throw new PeerError('RELAY_UNREACHABLE', `Could not reach the relay at ${server}.`); }
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new PeerError(value.error?.code ?? 'RELAY_ERROR', value.error?.message ?? `Relay returned ${response.status}.`);
  return value;
}

/** Memberships of one Claude conversation. Never shared with another conversation. */
export const loadMemberships = async (conversationId) => (await readJson(conversationFile(conversationId), { memberships: [] })).memberships;
const saveMemberships = (conversationId, memberships) => writePrivate(conversationFile(conversationId), { memberships });

function pick(memberships, roomId) {
  if (roomId) {
    const found = memberships.find(m => m.roomId === roomId);
    if (!found) throw new PeerError('NOT_MEMBER', 'This conversation is not in that room.');
    return found;
  }
  if (memberships.length === 1) return memberships[0];
  if (!memberships.length) throw new PeerError('NO_ROOM', 'This conversation has not created or joined a room yet.');
  throw new PeerError('ROOM_REQUIRED', `Specify roomId: ${memberships.map(m => m.roomId).join(', ')}`);
}

/** One operation for one conversation; the plugin calls this through \`peer.mjs call\`. */
export async function call(conversationId, op, args = {}) {
  if (typeof conversationId !== 'string' || !conversationId) throw new PeerError('NO_CONVERSATION', 'A conversation ID is required.');
  const memberships = await loadMemberships(conversationId);
  const remember = async (server, joined) => {
    memberships.push({ server, roomId: joined.roomId, memberId: joined.memberId, secret: joined.secret, name: joined.name, owner: joined.owner });
    await saveMemberships(conversationId, memberships);
    return { roomId: joined.roomId, name: joined.name, owner: joined.owner };
  };
  if (op === 'status') return { rooms: memberships.map(({ roomId, name, owner, server }) => ({ roomId, name, owner, server })) };
  if (op === 'create') {
    const config = await readConfig();
    const server = normalizeServer(args.server || process.env.PEER_SERVER || config.server || '');
    const room = await api(server, '/v1/rooms', { name: args.name || 'owner', maxMembers: args.maxMembers ?? 2 });
    if (args.server && config.server !== server) await writeConfig({ ...config, server });
    return { ...(await remember(server, room)), maxMembers: room.maxMembers };
  }
  if (op === 'join') {
    const { server, token } = parseInvite(args.inviteUrl);
    return remember(server, await api(server, '/v1/join', { token, name: args.name || 'guest' }));
  }
  const member = op === 'ack' ? memberships.find(m => m.memberId === args.memberId) : pick(memberships, args.roomId);
  if (!member) throw new PeerError('NOT_MEMBER', 'Unknown membership.');
  const request = (route, body) => api(member.server, route, body, member.secret);
  if (op === 'invite') return request('/v1/invite');
  if (op === 'members') return request('/v1/members');
  if (op === 'send') return request('/v1/send', { clientMessageId: args.clientMessageId || randomUUID(), body: args.body, replyTo: args.replyTo ?? null });
  if (op === 'ack') return request('/v1/ack', { messageId: args.messageId });
  if (op === 'leave') {
    const result = await request('/v1/leave').catch(error => {
      if (['ROOM_CLOSED', 'NOT_MEMBER', 'UNAUTHORIZED'].includes(error.code)) return { roomId: member.roomId, left: true };
      throw error;
    });
    await saveMemberships(conversationId, memberships.filter(m => m !== member));
    return result;
  }
  throw new PeerError('UNKNOWN_OPERATION', `Unknown operation ${op}.`);
}

const HEARTBEAT_TIMEOUT_MS = 75_000; // The relay sends a heartbeat every 30 s.

/** Streams pushed messages for every room of this conversation as JSON lines until aborted. */
export async function listen(conversationId, writeLine, { signal } = {}) {
  const memberships = await loadMemberships(conversationId);
  const byServer = Map.groupBy(memberships, m => m.server);
  await Promise.all([...byServer].map(async ([server, members]) => {
    let attempt = 0;
    while (!signal?.aborted) {
      await new Promise(resolve => {
        const url = new URL('/v1/listen', server); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(url);
        let watchdog;
        const stop = () => ws.close();
        const alive = () => { clearTimeout(watchdog); watchdog = setTimeout(stop, HEARTBEAT_TIMEOUT_MS); };
        signal?.addEventListener('abort', stop, { once: true });
        alive();
        ws.addEventListener('open', () => ws.send(JSON.stringify({ secrets: members.map(m => m.secret) })));
        ws.addEventListener('message', ({ data }) => {
          alive();
          const event = JSON.parse(String(data));
          if (event.type === 'ready') attempt = 0;
          if (event.type === 'message' || event.type === 'revoked') writeLine({ ...event, conversationId });
        });
        ws.addEventListener('close', () => { clearTimeout(watchdog); signal?.removeEventListener('abort', stop); resolve(); });
        ws.addEventListener('error', () => {});
      });
      if (signal?.aborted) return;
      await new Promise(resolve => setTimeout(resolve, Math.min(30_000, 500 * 2 ** attempt++) * (0.5 + Math.random() / 2)));
    }
  }));
}

async function stdinJson() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return JSON.parse(data || '{}');
}

const HELP = `peer — Peer plugin client

  peer.mjs config [relay-url]   show or set the default relay for new rooms
  peer.mjs call                 stdin {conversationId, op, args} -> stdout JSON   (used by the plugin)
  peer.mjs listen               stdin {conversationId} -> JSON lines              (used by the plugin)
`;

export async function main([command, ...rest] = process.argv.slice(2)) {
  if (command === 'call') {
    const { conversationId, op, args } = await stdinJson();
    try { process.stdout.write(JSON.stringify({ ok: true, result: await call(conversationId, op, args) }) + '\n'); }
    catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, error: { code: error.code ?? 'PEER_ERROR',
        message: error instanceof PeerError ? error.message : 'The Peer client failed unexpectedly.' } }) + '\n');
    }
    return;
  }
  if (command === 'listen') {
    const { conversationId } = await stdinJson();
    const controller = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => controller.abort());
    process.stdout.once('error', () => controller.abort());
    await listen(conversationId, event => process.stdout.write(JSON.stringify(event) + '\n'), { signal: controller.signal });
    return;
  }
  if (command === 'config') {
    if (rest[0]) await writeConfig({ ...(await readConfig()), server: normalizeServer(rest[0]) });
    process.stdout.write(JSON.stringify(await readConfig()) + '\n');
    return;
  }
  process.stdout.write(HELP);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(`${error.code ?? 'PEER_ERROR'}: ${error.message}\n`); process.exitCode = 1; });
}
