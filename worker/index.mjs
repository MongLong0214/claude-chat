// Peer relay on Cloudflare Workers: one Durable Object per room, SQLite storage,
// hibernating WebSockets. Same HTTP/WebSocket protocol and room rules as src/server.mjs.
import { DurableObject } from 'cloudflare:workers';
import { createRooms, SCHEMA, PeerError, check, roomIdOf, ROOM_IDLE_TTL_MS, CLOSED_RETENTION_MS } from '../src/rooms.mjs';

const MAX_REQUEST_BYTES = 16 * 1024;
const ROOM_ID = /^[A-Za-z0-9_-]{16}$/;
const SOURCE = 'https://github.com/MongLong0214/claude-chat';

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});
const failure = (error) => error instanceof PeerError
  ? json(error.status ?? 400, { error: { code: error.code, message: error.message } })
  : json(500, { error: { code: 'INTERNAL', message: 'The operation could not be completed.' } });

async function limited(limiter, key) {
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  check(success, 'RATE_LIMITED', 'Too many requests. Try again in a minute.', 429);
}

async function readJson(request) {
  const text = await request.text();
  check(text.length <= MAX_REQUEST_BYTES, 'BODY_TOO_LARGE', 'Request too large.', 413);
  if (!text) return {};
  try { const value = JSON.parse(text); if (value && typeof value === 'object' && !Array.isArray(value)) return value; } catch {}
  throw new PeerError('INVALID_JSON', 'Expected a JSON object.');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/health') return json(200, { ok: true });
      if (request.method === 'GET' && url.pathname === '/') return json(200, { service: 'peer relay', source: SOURCE });
      if (request.method === 'GET' && url.pathname.startsWith('/i/'))
        return json(200, { message: 'This is a Peer invitation. In Claude Code, type /peer followed by the full link.', source: SOURCE });
      const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
      await limited(env.API_LIMITER, ip);

      let roomId;
      if (url.pathname === '/v1/listen') {
        check(request.headers.get('upgrade') === 'websocket', 'UPGRADE_REQUIRED', 'Expected a WebSocket upgrade.', 426);
        roomId = url.searchParams.get('room');
        check(ROOM_ID.test(roomId ?? ''), 'INVALID_ARGUMENT', 'room is required.');
        return env.ROOMS.get(env.ROOMS.idFromName(roomId)).fetch(request);
      }
      check(request.method === 'POST' && url.pathname.startsWith('/v1/'), 'NOT_FOUND', 'Endpoint not found.', 404);
      const args = await readJson(request);
      if (url.pathname === '/v1/rooms' || url.pathname === '/v1/join') await limited(env.OPEN_LIMITER, ip);
      if (url.pathname === '/v1/rooms') roomId = ROOM_ID.test(args.roomId ?? '') ? args.roomId : null;
      else if (url.pathname === '/v1/join') roomId = roomIdOf(args.token);
      else roomId = roomIdOf((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
      check(roomId, url.pathname === '/v1/join' ? 'INVITE_INVALID' : url.pathname === '/v1/rooms' ? 'INVALID_ARGUMENT' : 'UNAUTHORIZED',
        url.pathname === '/v1/rooms' ? 'roomId must be 16 base64url characters.' : 'Invalid credentials.', url.pathname === '/v1/rooms' || url.pathname === '/v1/join' ? 400 : 401);
      return env.ROOMS.get(env.ROOMS.idFromName(roomId)).fetch(new Request(request.url, {
        method: 'POST', headers: request.headers, body: JSON.stringify(args),
      }));
    } catch (error) { return failure(error); }
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const db = ctx.storage.sql;
    for (const statement of SCHEMA) db.exec(statement);
    const sql = {
      get: (query, ...params) => db.exec(query, ...params).toArray()[0],
      all: (query, ...params) => db.exec(query, ...params).toArray(),
      run: (query, ...params) => ({ changes: db.exec(query, ...params).rowsWritten }),
    };
    this.rooms = createRooms(sql, { transaction: (fn) => ctx.storage.transactionSync(fn) });
    // Keep-alives are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  listeners(memberId) {
    return this.ctx.getWebSockets().filter(ws => (ws.deserializeAttachment()?.memberIds ?? []).includes(memberId));
  }
  push(memberId, event) {
    for (const ws of this.listeners(memberId)) { try { ws.send(JSON.stringify(event)); } catch {} }
  }
  pushPending(memberId) {
    for (const message of this.rooms.pending(memberId)) this.push(memberId, { type: 'message', memberId, message });
  }
  revoke(roomId, memberIds) {
    for (const id of memberIds) {
      this.push(id, { type: 'revoked', memberId: id, roomId });
      for (const ws of this.listeners(id)) { try { ws.close(4003, 'Room closed'); } catch {} }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/v1/listen') {
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ memberIds: [] });
      return new Response(null, { status: 101, webSocket: client });
    }
    try {
      const args = await request.json();
      const member = () => this.rooms.member((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
      switch (url.pathname) {
        case '/v1/rooms': {
          const room = this.rooms.createRoom({ roomId: args.roomId, name: args.name, maxMembers: args.maxMembers ?? 2 });
          await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_TTL_MS);
          return json(200, room);
        }
        case '/v1/join': return json(200, this.rooms.join(args.token, args.name));
        case '/v1/invite': {
          const { token, expiresAt } = this.rooms.createInvite(member());
          return json(200, { inviteUrl: `${url.origin}/i/${token}`, expiresAt });
        }
        case '/v1/members': return json(200, this.rooms.members(member()));
        case '/v1/send': {
          const result = this.rooms.send(member(), args);
          for (const recipient of result.recipients) this.pushPending(recipient);
          return json(200, { messageId: result.messageId, duplicate: result.duplicate });
        }
        case '/v1/ack': return json(200, this.rooms.ack(member(), args.messageId));
        case '/v1/leave': {
          const result = this.rooms.leave(member());
          this.revoke(result.roomId, result.affected);
          if (result.closed) await this.ctx.storage.setAlarm(Date.now() + CLOSED_RETENTION_MS);
          return json(200, { roomId: result.roomId, closed: Boolean(result.closed), left: Boolean(result.left) });
        }
        default: throw new PeerError('NOT_FOUND', 'Endpoint not found.', 404);
      }
    } catch (error) { return failure(error); }
  }

  async webSocketMessage(ws, raw) {
    if ((ws.deserializeAttachment()?.memberIds ?? []).length) return; // Authenticated already.
    let secrets;
    try { secrets = JSON.parse(String(raw)).secrets; } catch {}
    if (!Array.isArray(secrets) || secrets.length === 0 || secrets.length > 8) return ws.close(4003, 'Invalid authentication');
    const memberIds = [];
    for (const secret of secrets) { try { memberIds.push(this.rooms.member(secret).id); } catch {} }
    if (!memberIds.length) return ws.close(4003, 'No active membership');
    ws.serializeAttachment({ memberIds });
    ws.send(JSON.stringify({ type: 'ready', memberIds, rejected: secrets.length - memberIds.length }));
    for (const id of memberIds) this.pushPending(id);
  }

  async webSocketClose(ws, code) { try { ws.close(code === 1005 ? 1000 : code); } catch {} }

  /** Idle rooms close after a week; closed rooms are deleted a day later. */
  async alarm() {
    const roomId = this.ctx.storage.sql.exec('SELECT id FROM rooms LIMIT 1').toArray()[0]?.id;
    if (!roomId) return this.ctx.storage.deleteAll();
    const { idleRoomIds } = this.rooms.sweep();
    if (idleRoomIds.length) {
      const ids = this.ctx.storage.sql.exec('SELECT id FROM members WHERE room_id=? AND left_at IS NULL', roomId).toArray().map(row => row.id);
      this.revoke(roomId, ids);
    }
    const room = this.rooms.room(roomId);
    if (!room) {
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(4003, 'Room deleted'); } catch {} }
      return this.ctx.storage.deleteAll();
    }
    await this.ctx.storage.setAlarm(room.closed_at !== null ? room.closed_at + CLOSED_RETENTION_MS + 1000 : room.active_at + ROOM_IDLE_TTL_MS + 1000);
  }
}
