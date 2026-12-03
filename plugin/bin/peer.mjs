#!/usr/bin/env node
// Peer client used by the plugin. Zero dependencies (Node.js >= 22 global fetch/WebSocket)
// so it runs straight from the installed plugin directory.
import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { promises as fs, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export class PeerError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** The public relay used when nobody configured another one. It only ever sees ciphertext. */
export const DEFAULT_RELAY = 'https://peer-relay.weplay0628.workers.dev';
export const MAX_BODY_BYTES = 8192;

// End-to-end encryption. The room key lives only in clients and in the invite link's #fragment,
// which browsers and HTTP clients never send to a server. AAD binds each ciphertext to its room
// and sender, so the relay cannot move a message between rooms or relabel who sent it.
const SEALED = /^p1\.[A-Za-z0-9_-]+$/;
export function seal(key, plaintext, aad) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return 'p1.' + Buffer.concat([iv, body]).toString('base64url');
}
export function open(key, sealed, aad) {
  try {
    if (!SEALED.test(sealed)) throw new Error('format');
    const data = Buffer.from(sealed.slice(3), 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), data.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(data.subarray(data.length - 16));
    return Buffer.concat([decipher.update(data.subarray(12, data.length - 16)), decipher.final()]).toString('utf8');
  } catch { throw new PeerError('UNDECRYPTABLE', 'A message could not be decrypted with this room key.'); }
}
const nameAad = (roomId) => `peer/name/${roomId}`;
const bodyAad = (roomId, memberId) => `peer/body/${roomId}/${memberId}`;
const openName = (member, sealed) => { try { return open(member.key, sealed, nameAad(member.roomId)); } catch { return '?'; } };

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
  const match = /^\/i\/([A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43})$/.exec(url.pathname);
  if (!match) throw new PeerError('INVALID_INVITE', 'This is not a Peer invitation URL.');
  const key = url.hash.slice(1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new PeerError('INVALID_INVITE', 'The invitation is missing its key (the part after #). Paste the whole link.');
  return { server: normalizeServer(url.origin), token: match[1], key };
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

/** Room IDs are chosen by the creator so the sealed name can be bound to the room it belongs to. */
const reserveRoomId = async () => randomBytes(12).toString('base64url');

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
  const remember = async (server, joined, { key, name, hosted = false }) => {
    memberships.push({ server, roomId: joined.roomId, memberId: joined.memberId, secret: joined.secret, key, name, owner: joined.owner, hosted });
    await saveMemberships(conversationId, memberships);
    return { roomId: joined.roomId, name, owner: joined.owner };
  };
  if (op === 'status') {
    const relay = process.env.PEER_SERVER || (await readConfig()).server || DEFAULT_RELAY;
    return { relay, rooms: memberships.map(({ roomId, name, owner, server, hosted }) => ({ roomId, name, owner, server, hosted: Boolean(hosted) })) };
  }
  if (op === 'create') {
    const config = await readConfig();
    const server = normalizeServer(args.server || process.env.PEER_SERVER || config.server || DEFAULT_RELAY);
    const roomId = await reserveRoomId();
    const key = randomBytes(32).toString('base64url');
    const name = args.name || 'owner';
    const room = await api(server, '/v1/rooms', { roomId, name: seal(key, name, nameAad(roomId)), maxMembers: args.maxMembers ?? 2 });
    if (room.roomId !== roomId) throw new PeerError('RELAY_ERROR', 'The relay assigned an unexpected room.');
    if (args.server && !args.hosted && config.server !== server) await writeConfig({ ...config, server });
    return { ...(await remember(server, room, { key, name, hosted: Boolean(args.hosted) })), maxMembers: room.maxMembers };
  }
  if (op === 'join') {
    const { server, token, key } = parseInvite(args.inviteUrl);
    const name = args.name || 'guest';
    const roomId = token.split('.')[0];
    return remember(server, await api(server, '/v1/join', { token, name: seal(key, name, nameAad(roomId)) }), { key, name });
  }
  if (op === 'relay') {
    const config = await readConfig();
    if (args.server) config.server = normalizeServer(args.server); else delete config.server;
    await writeConfig(config);
    return { relay: config.server ?? null };
  }
  if (op === 'drop') {
    const kept = memberships.filter(m => m.roomId !== args.roomId);
    await saveMemberships(conversationId, kept);
    return { dropped: memberships.length - kept.length };
  }
  if (op === 'forget') {
    // Drops hosted rooms whose relay is gone for good (a tunnel URL that changed).
    const kept = memberships.filter(m => !(m.hosted && m.server !== args.keepServer));
    await saveMemberships(conversationId, kept);
    return { forgotten: memberships.length - kept.length };
  }
  if (op === 'join') {
    const { server, token } = parseInvite(args.inviteUrl);
    return remember(server, await api(server, '/v1/join', { token, name: args.name || 'guest' }));
  }
  const member = op === 'ack' ? memberships.find(m => m.memberId === args.memberId) : pick(memberships, args.roomId);
  if (!member) throw new PeerError('NOT_MEMBER', 'Unknown membership.');
  const request = (route, body) => api(member.server, route, body, member.secret);
  if (op === 'invite') {
    const invite = await request('/v1/invite');
    return { inviteUrl: `${invite.inviteUrl}#${member.key}`, expiresAt: invite.expiresAt };
  }
  if (op === 'members') {
    const result = await request('/v1/members');
    return { ...result, members: result.members.map(m => ({ ...m, name: openName(member, m.name) })) };
  }
  if (op === 'send') {
    if (typeof args.body !== 'string' || !args.body || Buffer.byteLength(args.body) > MAX_BODY_BYTES) throw new PeerError('BODY_TOO_LARGE', `body must be 1..${MAX_BODY_BYTES} UTF-8 bytes.`);
    const body = seal(member.key, args.body, bodyAad(member.roomId, member.memberId));
    return request('/v1/send', { clientMessageId: args.clientMessageId || randomUUID(), body, replyTo: args.replyTo ?? null });
  }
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

const PING_MS = 30_000;
const SILENCE_TIMEOUT_MS = 75_000; // No pong or event for this long means the connection is dead.

/** Decrypts a pushed message; one that does not open with the room key is dropped and acknowledged. */
async function deliver(member, event, writeLine, conversationId) {
  const { message } = event;
  let body, from;
  try {
    body = open(member.key, message.body, bodyAad(member.roomId, message.from.memberId));
    from = openName(member, message.from.name);
  } catch {
    await api(member.server, '/v1/ack', { messageId: message.id }, member.secret).catch(() => {});
    return;
  }
  writeLine({ ...event, conversationId, message: { ...message, body, from: { ...message.from, name: from } } });
}

/** Streams pushed messages for every room of this conversation as JSON lines until aborted. */
export async function listen(conversationId, writeLine, { signal } = {}) {
  const memberships = await loadMemberships(conversationId);
  await Promise.all(memberships.map(async (member) => {
    let attempt = 0;
    while (!signal?.aborted) {
      const closed = await new Promise(resolve => {
        const url = new URL(`/v1/listen?room=${member.roomId}`, member.server); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(url);
        let watchdog, pinger;
        const stop = () => ws.close();
        const alive = () => { clearTimeout(watchdog); watchdog = setTimeout(stop, SILENCE_TIMEOUT_MS); };
        signal?.addEventListener('abort', stop, { once: true });
        alive();
        ws.addEventListener('open', () => {
          ws.send(JSON.stringify({ secrets: [member.secret] }));
          pinger = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}'); }, PING_MS);
        });
        ws.addEventListener('message', ({ data }) => {
          alive();
          const event = JSON.parse(String(data));
          if (event.type === 'ready') attempt = 0;
          if (event.type === 'message') void deliver(member, event, writeLine, conversationId);
          if (event.type === 'revoked') writeLine({ ...event, conversationId });
        });
        ws.addEventListener('close', ({ code }) => {
          clearTimeout(watchdog); clearInterval(pinger); signal?.removeEventListener('abort', stop);
          if (code === 4003) writeLine({ type: 'revoked', roomId: member.roomId, memberId: member.memberId, conversationId });
          resolve(code);
        });
        ws.addEventListener('error', () => {});
      });
      if (signal?.aborted || closed === 4003) return; // The room is gone or we left it: stop reconnecting.
      await new Promise(resolve => setTimeout(resolve, Math.min(30_000, 500 * 2 ** attempt++) * (0.5 + Math.random() / 2)));
    }
  }));
}

const TUNNEL_TIMEOUT_MS = 30_000;

function hasCommand(command) {
  try { return spawnSync(command, ['version'], { stdio: 'ignore', timeout: 5000 }).status === 0; } catch { return false; }
}

/** Starts a public HTTPS tunnel to a local port; resolves with its URL and process. */
function startTunnel(kind, port) {
  if (kind === 'local') return Promise.resolve({ url: `http://127.0.0.1:${port}`, child: null });
  const argv = kind === 'ngrok'
    ? ['ngrok', ['http', String(port), '--log', 'stdout', '--log-format', 'json']]
    : ['cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`]];
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv[1], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', settled = false;
    const finish = (error, url) => {
      if (settled) return; settled = true; clearTimeout(timer);
      if (error) { child.kill(); reject(error); } else resolve({ url, child });
    };
    const timer = setTimeout(() => finish(new PeerError('TUNNEL_FAILED', `${kind} did not report a public URL in time.`)), TUNNEL_TIMEOUT_MS);
    const read = (chunk) => {
      output = (output + chunk).slice(-8192);
      if (kind === 'ngrok') {
        for (const line of String(chunk).split('\n')) {
          let entry; try { entry = JSON.parse(line); } catch { continue; }
          if (typeof entry.url === 'string' && entry.url.startsWith('https://')) return finish(null, entry.url);
          if (entry.lvl === 'eror' || entry.err && entry.err !== '<nil>') return finish(new PeerError('TUNNEL_FAILED', `ngrok: ${entry.err || entry.msg}`));
        }
      } else {
        const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(output);
        if (match) finish(null, match[0]);
      }
    };
    child.stdout.on('data', read); child.stderr.on('data', read);
    child.on('error', () => finish(new PeerError('TUNNEL_FAILED', `Could not start ${kind}.`)));
    child.on('exit', code => finish(new PeerError('TUNNEL_FAILED', `${kind} exited (${code}): ${output.trim().split('\n').at(-1) ?? ''}`)));
  });
}

export function chooseTunnel(preferred = 'auto', available = hasCommand) {
  if (preferred !== 'auto') return preferred;
  if (available('ngrok')) return 'ngrok';
  if (available('cloudflared')) return 'cloudflared';
  throw new PeerError('NO_TUNNEL', 'Hosting needs a tunnel so your teammate can reach you. Install cloudflared (brew install cloudflared) or ngrok, or set a shared relay with /peer relay <https-url>.');
}

/**
 * Host mode: runs the bundled relay on this machine behind a public tunnel until aborted.
 * Writes {type:'ready', url} once teammates can reach it, and {type:'stopped'} when it ends.
 */
export async function host(writeLine, { signal, tunnel } = {}) {
  const kind = chooseTunnel(tunnel || process.env.PEER_TUNNEL || (await readConfig()).tunnel || 'auto');
  const { createServer } = await import(new URL('./relay.mjs', import.meta.url));
  const relay = createServer({ dbPath: path.join(peerHome(), 'host', 'peer.sqlite'), host: '127.0.0.1', port: 0 });
  const { port } = await relay.start();
  let child = null;
  try {
    const tunnelled = await startTunnel(kind, port);
    child = tunnelled.child;
    relay.setOrigin(tunnelled.url);
    await waitReachable(tunnelled.url);
    writeLine({ type: 'ready', url: tunnelled.url, tunnel: kind });
    await new Promise(resolve => {
      signal?.addEventListener('abort', resolve, { once: true });
      child?.once('exit', () => { writeLine({ type: 'stopped', reason: 'tunnel exited' }); resolve(); });
    });
  } finally {
    child?.kill();
    await relay.close();
  }
}

async function waitReachable(url) {
  const deadline = Date.now() + TUNNEL_TIMEOUT_MS;
  while (!(await fetch(url + '/health', { signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false))) {
    if (Date.now() > deadline) throw new PeerError('TUNNEL_FAILED', 'The tunnel started but the relay is not reachable through it.');
    await new Promise(r => setTimeout(r, 1000));
  }
}

async function stdinJson() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return JSON.parse(data || '{}');
}

const HELP = `peer — Peer plugin client

  peer.mjs config [relay-url]   show or set the shared relay for new rooms (none: host mode)
  peer.mjs host                 run the bundled relay here behind a tunnel (used by /peer)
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
  if (command === 'host') {
    const controller = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => controller.abort());
    process.stdout.once('error', () => controller.abort());
    const parent = process.ppid;
    setInterval(() => { if (process.ppid !== parent) controller.abort(); }, 2000).unref(); // Never outlive Claude.
    try { await host(event => process.stdout.write(JSON.stringify(event) + '\n'), { signal: controller.signal }); }
    catch (error) {
      process.stdout.write(JSON.stringify({ type: 'error', error: { code: error.code ?? 'HOST_FAILED', message: error.message } }) + '\n');
      process.exitCode = 1;
    }
    process.exit();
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
