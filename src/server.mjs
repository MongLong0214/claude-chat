import { createServer as createHttpServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { createStore, check, PeerError } from './store.mjs';

const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_CONNECTIONS = 2000;
const HEARTBEAT_MS = 30_000;
const SWEEP_MS = 60 * 60 * 1000;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

const publicError = (error) => error instanceof PeerError
  ? { code: error.code, message: error.message } : { code: 'INTERNAL', message: 'The operation could not be completed.' };

/** Fixed-window request budget per client address. */
function rateLimiter(now) {
  const windows = new Map();
  return {
    take(key, limit) {
      const at = now();
      let entry = windows.get(key);
      if (!entry || entry.resetAt <= at) { entry = { count: 0, resetAt: at + 60_000 }; windows.set(key, entry); }
      check(++entry.count <= limit, 'RATE_LIMITED', 'Too many requests. Try again in a minute.', 429);
    },
    prune() { const at = now(); for (const [key, entry] of windows) if (entry.resetAt <= at) windows.delete(key); },
  };
}

export function createServer({ dbPath = ':memory:', host = '127.0.0.1', port = 0, publicOrigin, trustProxy = false,
  now = Date.now, log = () => {} } = {}) {
  const store = createStore({ dbPath, now });
  const limiter = rateLimiter(now);
  const listeners = new Map(); // memberId -> Set<WebSocket>
  let origin, timers = [];

  const clientAddress = (req) => (trustProxy && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || req.socket.remoteAddress;
  const push = (memberId, event) => {
    for (const ws of listeners.get(memberId) ?? []) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
  };
  const pushPending = (memberId) => { for (const message of store.pending(memberId)) push(memberId, { type: 'message', memberId, message }); };

  const routes = {
    '/v1/rooms': (_, args) => store.createRoom({ roomId: args.roomId, name: args.name, maxMembers: args.maxMembers ?? 2 }),
    '/v1/join': (_, args) => store.join(args.token, args.name),
    '/v1/invite': (member) => {
      const { token, expiresAt } = store.createInvite(member);
      return { inviteUrl: `${origin}/i/${token}`, expiresAt };
    },
    '/v1/members': (member) => store.members(member),
    '/v1/send': (member, args) => {
      const result = store.send(member, args);
      for (const recipient of result.recipients) pushPending(recipient);
      return { messageId: result.messageId, duplicate: result.duplicate };
    },
    '/v1/ack': (member, args) => store.ack(member, args.messageId),
    '/v1/leave': (member) => {
      const result = store.leave(member);
      for (const id of result.affected) push(id, { type: 'revoked', memberId: id, roomId: result.roomId });
      return { roomId: result.roomId, closed: Boolean(result.closed), left: Boolean(result.left) };
    },
  };
  const OPEN_ROUTES = new Set(['/v1/rooms', '/v1/join']);

  async function readJson(req) {
    let size = 0; const chunks = [];
    for await (const chunk of req) { size += chunk.length; check(size <= MAX_REQUEST_BYTES, 'BODY_TOO_LARGE', 'Request too large.', 413); chunks.push(chunk); }
    if (!size) return {};
    try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (value && typeof value === 'object' && !Array.isArray(value)) return value; } catch {}
    throw new PeerError('INVALID_JSON', 'Expected a JSON object.');
  }

  const http = createHttpServer(async (req, res) => {
    const started = now();
    let status = 200, body, path = '?';
    try {
      path = new URL(req.url, 'http://x').pathname;
      if (req.method === 'GET' && path === '/health') body = { ok: true };
      else if (req.method === 'GET' && path.startsWith('/i/')) {
        status = 200; body = { message: 'This is a Peer invitation. Paste the full URL into Claude Code and ask it to join.' };
      } else {
        const route = routes[path];
        check(req.method === 'POST' && route, 'NOT_FOUND', 'Endpoint not found.', 404);
        const address = clientAddress(req);
        limiter.take(`all:${address}`, 600);
        if (OPEN_ROUTES.has(path)) limiter.take(`open:${address}`, 30);
        const args = await readJson(req);
        const member = OPEN_ROUTES.has(path) ? null : store.member((req.headers.authorization ?? '').replace(/^Bearer /, ''));
        body = route(member, args);
      }
    } catch (error) {
      status = error.status ?? (error instanceof PeerError ? 400 : 500); body = { error: publicError(error) };
      if (status === 500) log({ level: 'error', path, error: String(error?.stack ?? error) });
    }
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(JSON.stringify(body));
    // Never log bodies, tokens or Authorization headers.
    log({ level: 'info', method: req.method, path: path.startsWith('/i/') ? '/i/:token' : path, status, ms: now() - started });
  });
  http.requestTimeout = 20_000; http.headersTimeout = 15_000;

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_REQUEST_BYTES, perMessageDeflate: false });
  http.on('upgrade', (req, socket, head) => {
    try {
      check(new URL(req.url, 'http://x').pathname === '/v1/listen', 'NOT_FOUND', 'Not found.', 404);
      check(wss.clients.size < MAX_CONNECTIONS, 'BUSY', 'Too many connections.', 503);
      limiter.take(`all:${clientAddress(req)}`, 600);
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });
  wss.on('connection', (ws) => {
    const subscribed = [];
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    const timer = setTimeout(() => ws.close(4003, 'Authentication timeout'), 10_000);
    ws.on('error', () => {});
    ws.on('close', () => { clearTimeout(timer); for (const id of subscribed) { listeners.get(id)?.delete(ws); if (!listeners.get(id)?.size) listeners.delete(id); } });
    ws.on('message', (raw) => { if (String(raw) === '{"type":"ping"}' && ws.readyState === WebSocket.OPEN) ws.send('{"type":"pong"}'); });
    ws.once('message', (raw) => {
      clearTimeout(timer);
      let secrets;
      try { secrets = JSON.parse(raw.toString()).secrets; } catch {}
      if (!Array.isArray(secrets) || secrets.length === 0 || secrets.length > 64) return ws.close(4003, 'Invalid authentication');
      let rejected = 0;
      for (const secret of secrets) {
        try {
          const member = store.member(secret);
          subscribed.push(member.id);
          if (!listeners.has(member.id)) listeners.set(member.id, new Set());
          listeners.get(member.id).add(ws);
        } catch { rejected += 1; }
      }
      if (!subscribed.length) return ws.close(4003, 'No active membership');
      ws.send(JSON.stringify({ type: 'ready', memberIds: subscribed, rejected }));
      for (const id of subscribed) pushPending(id);
    });
  });

  return {
    store,
    async start() {
      await new Promise((resolve, reject) => { http.once('error', reject); http.listen(port, host, resolve); });
      const address = http.address();
      origin = publicOrigin ?? `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`;
      timers = [
        setInterval(() => {
          for (const ws of wss.clients) {
            if (!ws.alive) { ws.terminate(); continue; }
            ws.alive = false; ws.ping();
            if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"heartbeat"}');
          }
          limiter.prune();
        }, HEARTBEAT_MS),
        setInterval(() => { try { const { closedIdle, purged } = store.sweep(); log({ level: 'info', sweep: { closedIdle, purged } }); } catch (error) { log({ level: 'error', error: String(error) }); } }, SWEEP_MS),
      ];
      for (const timer of timers) timer.unref();
      return { origin, port: address.port };
    },
    /** Host mode learns its public URL from the tunnel only after the relay is listening. */
    setOrigin(value) { origin = new URL(value).origin; },
    async close() {
      for (const timer of timers) clearInterval(timer);
      for (const ws of wss.clients) ws.close(1001, 'Server shutting down');
      await new Promise(resolve => wss.close(resolve));
      http.closeAllConnections();
      await new Promise(resolve => http.close(resolve));
      store.close();
    },
  };
}

export function configFromEnv(env = process.env) {
  const host = env.PEER_HOST ?? '127.0.0.1';
  const port = Number(env.PEER_PORT ?? 8787);
  check(Number.isInteger(port) && port >= 0 && port <= 65535, 'INVALID_CONFIG', 'PEER_PORT must be 0..65535.');
  let publicOrigin = env.PEER_PUBLIC_ORIGIN;
  if (publicOrigin) {
    const url = new URL(publicOrigin);
    check(url.protocol === 'https:' || LOOPBACK.has(url.hostname), 'INVALID_CONFIG', 'PEER_PUBLIC_ORIGIN must be https unless it is localhost.');
    publicOrigin = url.origin;
  }
  check(LOOPBACK.has(host) || publicOrigin, 'INVALID_CONFIG', 'Set PEER_PUBLIC_ORIGIN (the https URL clients use) when listening beyond localhost.');
  return { host, port, publicOrigin, dbPath: env.PEER_DB ?? resolve('.peer-data/peer.sqlite'), trustProxy: env.PEER_TRUST_PROXY === '1' };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const log = (entry) => process.stdout.write(JSON.stringify({ time: new Date().toISOString(), ...entry }) + '\n');
    const service = createServer({ ...configFromEnv(), log });
    const { origin, port } = await service.start();
    log({ level: 'info', msg: 'peer relay listening', port, origin });
    let stopping = false;
    const stop = async () => { if (stopping) return; stopping = true; await service.close(); log({ level: 'info', msg: 'stopped' }); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch (error) {
    process.stderr.write(`${error.code ?? 'ERROR'}: ${error.message}\n`);
    process.exitCode = 1;
  }
}
