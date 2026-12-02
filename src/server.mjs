import { createServer as createHttpServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { createStore } from './store.mjs';
import { createGitHubEnrollment } from './github.mjs';
import { MAX_FRAME_BYTES, randomId, verify, identityId, record, textField, requireValue, fail, publicError } from './protocol.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
function validateOrigin(value) {
  let parsed;
  try { parsed = new URL(value); } catch { fail('INVALID_ORIGIN', 'publicOrigin must be an HTTP(S) origin.'); }
  requireValue(['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password && parsed.pathname === '/' && !parsed.search && !parsed.hash, 'INVALID_ORIGIN', 'publicOrigin must contain only an HTTP(S) scheme, hostname, and optional port.');
  requireValue(parsed.protocol === 'https:' || LOOPBACK.has(parsed.hostname), 'TLS_REQUIRED', 'Non-loopback deployments require an HTTPS public origin.');
  return parsed.origin;
}

export function createServer({ dbPath = ':memory:', host = '127.0.0.1', port = 0, publicOrigin, demoMode = false, demoIdentities = [], githubClientId, now = Date.now } = {}) {
  requireValue(Array.isArray(demoIdentities), 'INVALID_FIXTURES', 'demoIdentities must be an array.');
  requireValue(demoIdentities.length === 0 || demoMode === true, 'FIXTURE_MODE_REQUIRED', 'Fixture identities require explicit demoMode.');
  if (publicOrigin !== undefined) publicOrigin = validateOrigin(publicOrigin);
  if (demoMode) {
    requireValue(process.env.NODE_ENV !== 'production' && LOOPBACK.has(host) && (!publicOrigin || LOOPBACK.has(new URL(publicOrigin).hostname)), 'FIXTURE_PRODUCTION_FORBIDDEN', 'Fixture mode is restricted to non-production loopback use.');
    requireValue(!githubClientId, 'FIXTURE_AUTH_CONFLICT', 'Fixture mode cannot enable GitHub enrollment.');
  }
  requireValue(LOOPBACK.has(host) || publicOrigin?.startsWith('https://'), 'TLS_REQUIRED', 'External listening requires an explicit HTTPS public origin behind a TLS proxy.');
  const store = createStore({ dbPath, now });
  try { store.bindAuthenticationMode(demoMode ? 'fixture' : 'github'); for (const fixture of demoIdentities) store.enrollDevice(fixture); }
  catch (error) { store.close(); throw error; }
  const live = new Map(); const sockets = new Set(); const ipBudgets = new Map();
  let endpoint = null; let enrollment = null; let closing = false; let heartbeat = null;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  const server = createHttpServer((req, res) => { handleHttp(req, res).catch(error => json(res, error.status ?? 500, { error: publicError(error) })); });
  server.requestTimeout = 15_000; server.headersTimeout = 10_000; server.keepAliveTimeout = 5000;

  function json(res, status, body) {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(body));
  }
  function validRequestHost(req) { return endpoint && req.headers.host === new URL(endpoint.origin).host && (!req.headers.origin || req.headers.origin === endpoint.origin); }
  function budget(key, max = 120, interval = 60_000) {
    const at = now();
    let item = ipBudgets.get(key);
    if (!item || item.until <= at) { item = { n: 0, until: at + interval }; ipBudgets.set(key, item); }
    requireValue(++item.n <= max, 'RATE_LIMITED', 'Too many requests. Try again later.', 429);
  }
  async function body(req) {
    requireValue((req.headers['content-type'] ?? '').split(';')[0].trim() === 'application/json', 'CONTENT_TYPE', 'Send application/json.', 415);
    const length = Number(req.headers['content-length'] ?? 0);
    requireValue(!Number.isNaN(length) && length <= 4096, 'BODY_TOO_LARGE', 'Request body exceeds the limit.', 413);
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; requireValue(size <= 4096, 'BODY_TOO_LARGE', 'Request body exceeds the limit.', 413); chunks.push(chunk); }
    let value; try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('INVALID_JSON', 'Expected a JSON object.'); }
    requireValue(record(value), 'INVALID_JSON', 'Expected a JSON object.'); return value;
  }
  async function handleHttp(req, res) {
    requireValue(validRequestHost(req), 'INVALID_ORIGIN', 'Unexpected service origin.', 403);
    const path = new URL(req.url, endpoint.origin).pathname;
    if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true, mode: demoMode ? 'fixture' : 'github' });
    requireValue(req.method === 'POST' && ['/v1/enroll/start', '/v1/enroll/poll'].includes(path), 'NOT_FOUND', 'Endpoint not found.', 404);
    budget(`http:${req.socket.remoteAddress}`, path.endsWith('/start') ? 12 : 120);
    const args = await body(req);
    requireValue(enrollment, 'ENROLLMENT_UNAVAILABLE', 'GitHub enrollment is not configured.', 503);
    const result = path.endsWith('/start') ? await enrollment.start(args.publicKey) : await enrollment.poll(args.enrollmentId, args.signature);
    json(res, 200, result);
  }
  function send(ws, value) {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > 256 * 1024) { ws.close(4008, 'Slow consumer'); return false; }
    ws.send(JSON.stringify(value)); return true;
  }
  function notify(sessionId, event) {
    const ctx = live.get(sessionId);
    if (ctx) {
      if (event.roomId && ['membership_revoked', 'room_closed'].includes(event.event)) for (const [id, roomId] of ctx.offered) if (roomId === event.roomId) ctx.offered.delete(id);
      send(ctx.ws, { type: 'event', ...event });
    }
  }
  function pushPending(sessionId) {
    // Never infer deliverability from send's historic recipient list: query current authorized inbox.
    const ctx = live.get(sessionId); if (!ctx || store.device(ctx.device.id)?.revoked) return;
    for (const message of store.inbox(sessionId, { limit: 100 }).messages) {
      if (!ctx.offered.has(message.id) && send(ctx.ws, { type: 'event', event: 'message', message })) ctx.offered.set(message.id, message.roomId);
    }
  }
  function requireSession(ctx) {
    requireValue(ctx.sessionId && live.get(ctx.sessionId) === ctx, 'SESSION_REQUIRED', 'Register this conversation first.');
    const device = store.device(ctx.device.id);
    requireValue(device && !device.revoked, 'DEVICE_REVOKED', 'This device has been revoked.');
  }
  function dispatch(ctx, op, args) {
    if (op === 'session.register') {
      requireValue(!ctx.sessionId, 'ALREADY_REGISTERED', 'This connection already has a conversation.');
      requireValue(ctx.expiresAt > now(), 'AUTH_EXPIRED', 'The registration challenge has expired.');
      textField(args.conversationId, 'conversationId', 256);
      requireValue(verify(args.publicKey, ['peer-session-v1', endpoint.origin, ctx.connectionId, ctx.nonce, ctx.device.id, args.conversationId, args.publicKey], args.signature), 'SESSION_PROOF_INVALID', 'The conversation key proof is invalid.', 401);
      const result = store.registerSession(ctx.device, args.conversationId, args.publicKey);
      const previous = live.get(result.sessionId);
      ctx.sessionId = result.sessionId; live.set(result.sessionId, ctx); clearTimeout(ctx.deadline);
      if (previous && previous !== ctx) previous.ws.close(4001, 'Conversation connected elsewhere');
      return { result, after: () => pushPending(result.sessionId) };
    }
    requireSession(ctx);
    const sid = ctx.sessionId; const uid = ctx.device.user_id;
    let result; let after;
    switch (op) {
      case 'profile': result = store.profile(sid); break;
      case 'trust.add': result = store.trustAdd(uid, args.userId); break;
      case 'trust.remove': result = store.trustRemove(uid, args.userId); break;
      case 'trust.list': result = store.trustList(uid); break;
      case 'room.create': result = store.createRoom(sid, args.maxSessions ?? 2); break;
      case 'invite.create': {
        const invite = store.createInvite(sid, args.roomId, args.toUserId);
        result = { inviteUrl: `${endpoint.origin}/i/${invite.token}`, expiresAt: invite.expiresAt }; break;
      }
      case 'room.join': result = store.join(sid, args.inviteToken); break;
      case 'room.members': {
        result = store.members(sid, args.roomId); result.members = result.members.map(member => ({ ...member, connected: Boolean(live.get(member.sessionId)) })); break;
      }
      case 'room.send': {
        result = store.send(sid, args);
        // Retry must not re-push cancelled messages or messages already accepted by a host.
        if (!result.duplicate) after = () => { for (const target of result.recipientSessionIds) pushPending(target); };
        break;
      }
      case 'inbox.pull': result = store.inbox(sid, args); break;
      case 'message.ack': result = store.ack(sid, args.messageId); ctx.offered.delete(args.messageId); after = () => pushPending(sid); break;
      case 'room.limit': result = store.setLimit(sid, args.roomId, args.maxSessions); break;
      case 'room.kick': result = store.removeMember(sid, args.roomId, args.sessionId); after = () => notify(args.sessionId, { event: 'membership_revoked', roomId: args.roomId, sessionId: args.sessionId }); break;
      case 'room.leave': result = store.removeMember(sid, args.roomId, sid, true); after = () => notify(sid, { event: 'membership_revoked', roomId: args.roomId, sessionId: sid }); break;
      case 'room.close': {
        const closed = store.closeRoom(sid, args.roomId);
        result = { roomId: closed.roomId, closed: true };
        after = () => { for (const sessionId of closed.sessionIds) notify(sessionId, { event: 'room_closed', roomId: closed.roomId }); }; break;
      }
      default: fail('UNKNOWN_OPERATION', 'Unknown operation.');
    }
    return { result, after };
  }
  server.on('upgrade', (req, socket, head) => {
    try {
      requireValue(!closing && validRequestHost(req) && req.url === '/v1/connect', 'INVALID_ORIGIN', 'Unexpected WebSocket endpoint.');
      requireValue(sockets.size < 256, 'CONNECTION_LIMIT', 'Too many connections.');
      budget(`ws:${req.socket.remoteAddress}`, 120);
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });
  wss.on('connection', (ws, req) => {
    sockets.add(ws);
    const ctx = { ws, connectionId: randomId(24), nonce: randomId(32), expiresAt: now() + 30_000, device: null, sessionId: null, deadline: null, n: 0, window: now() + 60_000, alive: true, offered: new Map() };
    ctx.deadline = setTimeout(() => ws.close(4003, 'Authentication deadline'), 30_000); ctx.deadline.unref();
    send(ws, { type: 'challenge', connectionId: ctx.connectionId, nonce: ctx.nonce, expiresAt: ctx.expiresAt, origin: endpoint.origin });
    ws.on('pong', () => { ctx.alive = true; });
    ws.on('error', () => {});
    ws.on('close', () => { sockets.delete(ws); clearTimeout(ctx.deadline); if (ctx.sessionId && live.get(ctx.sessionId) === ctx) live.delete(ctx.sessionId); });
    ws.on('message', (raw, binary) => {
      let request;
      try {
        requireValue(!binary, 'INVALID_FRAME', 'Only JSON text frames are accepted.');
        if (ctx.window <= now()) { ctx.n = 0; ctx.window = now() + 60_000; }
        requireValue(++ctx.n <= 240, 'RATE_LIMITED', 'Connection request limit reached.');
        try { request = JSON.parse(raw.toString('utf8')); } catch { fail('INVALID_JSON', 'Expected a JSON object.'); }
        requireValue(record(request), 'INVALID_FRAME', 'Expected a JSON object.');
        if (!ctx.device) {
          requireValue(request.type === 'authenticate' && typeof request.deviceId === 'string' && request.deviceId.length === 64 && ctx.expiresAt > now(), 'AUTH_FAILED', 'Device authentication failed.', 401);
          const device = store.device(request.deviceId);
          requireValue(device && !device.revoked && verify(device.public_key, ['peer-auth-v1', endpoint.origin, ctx.connectionId, ctx.nonce, device.id], request.signature), 'AUTH_FAILED', 'Device authentication failed.', 401);
          ctx.device = device;
          send(ws, { type: 'authenticated', user: { id: device.user_id, login: device.login }, deviceId: device.id }); return;
        }
        requireValue(request.type === 'request', 'INVALID_FRAME', 'Expected an RPC request.');
        textField(request.id, 'request id', 128); textField(request.op, 'operation', 64);
        requireValue(record(request.args ?? {}), 'INVALID_ARGUMENT', 'args must be an object.');
        const { result, after } = dispatch(ctx, request.op, request.args ?? {});
        send(ws, { type: 'response', id: request.id, ok: true, result });
        after?.();
      } catch (error) {
        if (ctx.device && request?.type === 'request' && typeof request.id === 'string' && request.id.length <= 128) send(ws, { type: 'response', id: request.id, ok: false, error: publicError(error) });
        else { send(ws, { type: 'error', error: publicError(error) }); ws.close(4003, 'Invalid authentication or frame'); }
      }
    });
    ws.peerContext = ctx;
  });
  return {
    store,
    async start() {
      requireValue(!endpoint && !closing, 'SERVER_STATE', 'Server was already started or closed.');
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
      const address = server.address();
      if (demoMode && !LOOPBACK.has(address.address)) { await new Promise(resolve => server.close(resolve)); store.close(); fail('FIXTURE_PRODUCTION_FORBIDDEN', 'Fixture server did not bind to loopback.'); }
      const hostname = address.family === 'IPv6' ? `[${address.address}]` : address.address;
      const origin = publicOrigin ?? `http://${hostname}:${address.port}`;
      endpoint = { origin, wsUrl: `${origin.replace(/^http/, 'ws')}/v1/connect`, host: address.address, port: address.port };
      if (githubClientId && !demoMode) enrollment = createGitHubEnrollment({ clientId: githubClientId, origin, store, now });
      heartbeat = setInterval(() => {
        for (const ws of sockets) { const ctx = ws.peerContext; if (!ctx.alive) ws.terminate(); else { ctx.alive = false; ws.ping(); } }
        for (const [key, item] of ipBudgets) if (item.until <= now()) ipBudgets.delete(key);
      }, 30_000); heartbeat.unref();
      return { ...endpoint };
    },
    address() { return endpoint ? { ...endpoint } : null; },
    async close() {
      if (closing) return; closing = true; clearInterval(heartbeat); enrollment?.close();
      for (const ws of sockets) ws.terminate();
      await new Promise(resolve => wss.close(resolve));
      if (server.listening) await new Promise(resolve => server.close(resolve));
      store.close();
    },
  };
}

// The executable path never accepts fixture identities or enables demo mode.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    requireValue(process.env.GITHUB_CLIENT_ID, 'ENROLLMENT_UNAVAILABLE', 'Set GITHUB_CLIENT_ID to an OAuth app with device flow enabled.');
    const port = process.env.PEER_PORT === undefined ? 8787 : Number(process.env.PEER_PORT);
    requireValue(Number.isInteger(port) && port >= 0 && port <= 65535, 'INVALID_PORT', 'PEER_PORT must be an integer from 0 to 65535.');
    const service = createServer({
      dbPath: process.env.PEER_DB ?? resolve('.peer-data/server.sqlite'),
      host: process.env.PEER_HOST ?? '127.0.0.1', port,
      publicOrigin: process.env.PEER_PUBLIC_ORIGIN,
      githubClientId: process.env.GITHUB_CLIENT_ID,
    });
    const endpoint = await service.start();
    process.stdout.write(`Peer server listening at ${endpoint.origin}\n`);
    const stop = async () => { await service.close(); process.exitCode = 0; };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch (error) {
    const safe = publicError(error);
    process.stderr.write(`${safe.code}: ${safe.message}\n`);
    process.exitCode = 1;
  }
}
