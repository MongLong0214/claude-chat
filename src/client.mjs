import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { generateIdentity, identityId, sign, verify, PeerError, MAX_FRAME_BYTES } from './protocol.mjs';

const error = (code, message) => new PeerError(code, message);
export function normalizeOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw error('INVALID_ORIGIN', 'Use an absolute HTTPS server origin.'); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) throw error('INVALID_ORIGIN', 'Only HTTPS origins, or HTTP on loopback, are allowed.');
  return url.origin;
}

export function inviteToken(inviteUrl, origin) {
  let url;
  try { url = new URL(inviteUrl); } catch { throw error('INVALID_INVITE', 'Paste the complete invitation URL.'); }
  const match = /^\/i\/([A-Za-z0-9_-]{43})$/.exec(url.pathname);
  if (url.origin !== normalizeOrigin(origin) || url.username || url.password || url.search || url.hash || !match)
    throw error('INVALID_INVITE', 'The invitation must belong to your configured server and have an unchanged token.');
  return match[1];
}

/** One authenticated device and one durable conversation. No message is ACKed automatically. */
export class PeerClient extends EventEmitter {
  constructor({ origin, deviceIdentity, conversationIdentity, conversationId, reconnect = true, timeoutMs = 10000 }) {
    super();
    this.origin = normalizeOrigin(origin);
    this.device = deviceIdentity;
    this.conversation = conversationIdentity;
    if (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 256)
      throw error('INVALID_CONVERSATION', 'A real, nonempty conversation ID is required.');
    this.conversationId = conversationId;
    this.sessionId = identityId(conversationIdentity.publicKey);
    this.deviceId = identityId(deviceIdentity.publicKey);
    this.reconnect = reconnect;
    this.timeoutMs = timeoutMs;
    this.pending = new Map();
    this.closed = false;
    this.ready = false;
    this.attempt = 0;
  }

  connect() {
    if (this.closed) return Promise.reject(error('CLIENT_CLOSED', 'This conversation adapter is closed.'));
    if (this.ready) return Promise.resolve(this);
    if (this.connecting) return this.connecting;
    clearTimeout(this.retryTimer);
    this.connecting = new Promise((resolve, reject) => {
      const url = new URL('/v1/connect', this.origin);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(url, { maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false, handshakeTimeout: this.timeoutMs });
      this.socket = ws;
      let challenge, phase = 'challenge', finished = false;
      const finish = (failure) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (failure) reject(failure); else resolve(this);
      };
      const timer = setTimeout(() => { finish(error('CONNECT_TIMEOUT', 'Server authentication timed out.')); ws.terminate(); }, this.timeoutMs);
      ws.on('message', (data, binary) => {
        if (this.socket !== ws || this.closed) return;
        try {
          if (binary) throw error('BAD_FRAME', 'Binary server frames are not supported.');
          const frame = JSON.parse(data.toString());
          if (frame.type === 'challenge') {
            if (phase !== 'challenge' || frame.origin !== this.origin || typeof frame.connectionId !== 'string' ||
                typeof frame.nonce !== 'string' || !Number.isFinite(frame.expiresAt) || frame.expiresAt <= Date.now()) throw error('BAD_CHALLENGE', 'The server challenge is invalid.');
            challenge = frame;
            phase = 'authenticating';
            ws.send(JSON.stringify({ type: 'authenticate', deviceId: this.deviceId,
              signature: sign(this.device.privateKey, ['peer-auth-v1', this.origin, frame.connectionId, frame.nonce, this.deviceId]) }));
          } else if (frame.type === 'authenticated') {
            if (phase !== 'authenticating' || frame.deviceId !== this.deviceId) throw error('BAD_AUTH', 'Unexpected authentication response.');
            phase = 'registering';
            this.user = frame.user;
            const args = { conversationId: this.conversationId, publicKey: this.conversation.publicKey,
              signature: sign(this.conversation.privateKey, ['peer-session-v1', this.origin, challenge.connectionId,
                challenge.nonce, this.deviceId, this.conversationId, this.conversation.publicKey]) };
            this._request('session.register', args, ws).then((registered) => {
              if (this.socket !== ws || this.closed) return;
              if (registered.sessionId !== this.sessionId) throw error('BAD_SESSION', 'The server registered the wrong conversation.');
              this.ready = true;
              phase = 'ready';
              this.attempt = 0;
              finish();
              this.emit('ready', { sessionId: this.sessionId, user: this.user });
            }).catch((failure) => { finish(failure); ws.terminate(); });
          } else if (frame.type === 'response') {
            const call = this.pending.get(frame.id);
            if (!call || call.socket !== ws) return;
            this.pending.delete(frame.id);
            clearTimeout(call.timer);
            if (frame.ok) call.resolve(frame.result);
            else call.reject(error(frame.error?.code || 'REQUEST_FAILED', frame.error?.message || 'Request failed.'));
          } else if (frame.type === 'event') {
            if (!['registering', 'ready'].includes(phase)) throw error('BAD_FRAME', 'An event arrived before conversation authentication.');
            if (frame.event === 'message') {
              if (frame.message?.toSessionId !== this.sessionId) throw error('WRONG_RECIPIENT', 'Rejected a message for another conversation.');
              this.emit('message', frame.message);
            } else this.emit('notice', frame);
          } else if (frame.type === 'error') {
            throw error(frame.error?.code || frame.code || 'AUTH_FAILED', frame.error?.message || frame.message || 'Server refused authentication.');
          }
        } catch (failure) { finish(failure); this.emit('fault', failure); ws.terminate(); }
      });
      ws.on('error', () => finish(error('CONNECTION_FAILED', 'Could not connect to the configured server.')));
      ws.on('close', (code) => {
        finish(error('DISCONNECTED', 'The server connection closed.'));
        if (this.socket !== ws) return;
        this.ready = false;
        this.connecting = undefined;
        for (const [id, call] of this.pending) if (call.socket === ws) {
          clearTimeout(call.timer); this.pending.delete(id);
          call.reject(error('DISCONNECTED', 'Connection lost; retry a send with the same clientMessageId.'));
        }
        if (code === 4001) {
          this.closed = true; // A second owner replaced this exact conversation; never evict it back.
          this.emit('fault', error('SESSION_REPLACED', 'Another adapter owns this conversation. This receiver stopped.'));
        }
        this.emit('disconnected');
        if (!this.closed && this.reconnect) {
          const delay = Math.min(30000, 250 * 2 ** Math.min(this.attempt++, 7));
          this.retryTimer = setTimeout(() => this.connect().catch(() => {}), delay);
          this.retryTimer.unref();
        }
      });
    });
    return this.connecting;
  }

  _request(op, args, socket = this.socket) {
    return new Promise((resolve, reject) => {
      if (socket?.readyState !== WebSocket.OPEN) return reject(error('DISCONNECTED', 'The conversation is not connected.'));
      const id = randomUUID();
      const frame = JSON.stringify({ type: 'request', id, op, args });
      if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) return reject(error('FRAME_TOO_LARGE', 'The request is too large.'));
      const timer = setTimeout(() => { this.pending.delete(id); reject(error('REQUEST_TIMEOUT', 'Request timed out; reuse the same clientMessageId when retrying a send.')); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, socket });
      socket.send(frame, (failure) => {
        if (!failure) return;
        clearTimeout(timer); this.pending.delete(id); reject(error('DISCONNECTED', 'The request could not be sent.'));
      });
    });
  }
  async request(op, args = {}) { await this.connect(); return this._request(op, args); }
  close() {
    this.closed = true; this.ready = false; clearTimeout(this.retryTimer);
    this.socket?.terminate();
  }
}

export const defaultHome = () => path.resolve(process.env.PEER_POC_HOME || path.join(homedir(), '.peer-poc'));
export async function ensurePrivateDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()))
    throw error('UNSAFE_KEY_PATH', 'The Peer data directory must be owned by this OS user and must not be a symlink.');
  await fs.chmod(directory, 0o700);
}
export async function readPrivateJSON(file) {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || (process.platform !== 'win32' && ((info.mode & 0o077) || (process.getuid && info.uid !== process.getuid()))))
      throw error('UNSAFE_KEY_PERMISSIONS', 'Peer identity files must be owned by this user and readable only by this user (0600).');
    return JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
}
export async function writePrivateJSON(file, value, { exclusive = false } = {}) {
  await ensurePrivateDirectory(path.dirname(file));
  if (!exclusive) {
    try { if ((await fs.lstat(file)).isSymbolicLink()) throw error('UNSAFE_KEY_PATH', 'Refusing to replace a symlink.'); }
    catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
  }
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(value) + '\n'); await handle.sync(); } finally { await handle.close(); }
    // A fully written inode is published atomically. Concurrent key creators can never read partial JSON.
    if (exclusive) await fs.link(temp, file);
    else await fs.rename(temp, file);
  }
  finally { await fs.rm(temp, { force: true }); }
}
function validIdentity(value) {
  if (!value?.publicKey || !value?.privateKey || identityId(value.publicKey) !== value.id ||
      !verify(value.publicKey, ['peer-local-key-check'], sign(value.privateKey, ['peer-local-key-check'])))
    throw error('INVALID_LOCAL_KEY', 'The saved identity is invalid.');
  return value;
}
async function identityAt(file) {
  try { return validIdentity(await readPrivateJSON(file)); }
  catch (failure) { if (failure.code !== 'ENOENT') throw failure; }
  const identity = generateIdentity();
  try { await writePrivateJSON(file, identity, { exclusive: true }); return identity; }
  catch (failure) { if (failure.code !== 'EEXIST') throw failure; return validIdentity(await readPrivateJSON(file)); }
}
export async function loadDevice(dataDir = defaultHome()) {
  await ensurePrivateDirectory(dataDir); return identityAt(path.join(dataDir, 'device.json'));
}
export async function loadConversation(origin, conversationId, dataDir = defaultHome()) {
  if (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 256)
    throw error('INVALID_CONVERSATION', 'A real conversation ID is required; PID and project fallbacks are disabled.');
  const key = createHash('sha256').update(JSON.stringify([normalizeOrigin(origin), conversationId])).digest('hex');
  await ensurePrivateDirectory(path.join(dataDir, 'conversations'));
  return identityAt(path.join(dataDir, 'conversations', key + '.json'));
}
export async function readProfile(dataDir = defaultHome()) {
  let profile;
  try { profile = await readPrivateJSON(path.join(dataDir, 'profile.json')); }
  catch (failure) { if (failure.code === 'ENOENT') throw error('LOGIN_REQUIRED', 'Run peer-poc login --server <https://server> in your terminal first.'); throw failure; }
  profile.origin = normalizeOrigin(profile.origin);
  return profile;
}
export async function writeProfile(profile, dataDir = defaultHome()) {
  return writePrivateJSON(path.join(dataDir, 'profile.json'), { ...profile, origin: normalizeOrigin(profile.origin) });
}
export async function clientForConversation(conversationId, { dataDir = defaultHome(), reconnect = true } = {}) {
  const profile = await readProfile(dataDir);
  const deviceIdentity = await loadDevice(dataDir);
  const conversationIdentity = await loadConversation(profile.origin, conversationId, dataDir);
  return new PeerClient({ origin: profile.origin, deviceIdentity, conversationIdentity, conversationId, reconnect });
}

export async function enrollDevice({ origin, dataDir = defaultHome(), onCode = () => {}, fetchImpl = fetch, sleep = (ms) => new Promise(r => setTimeout(r, ms)) }) {
  origin = normalizeOrigin(origin);
  const identity = await loadDevice(dataDir);
  const post = async (endpoint, body) => {
    const response = await fetchImpl(origin + endpoint, { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const value = await response.json();
    if (!response.ok) throw error(value.error?.code || 'ENROLLMENT_FAILED', value.error?.message || 'Enrollment failed.');
    return value;
  };
  const started = await post('/v1/enroll/start', { publicKey: identity.publicKey });
  if (!started.enrollmentId || !started.nonce || !started.verificationUri || !started.userCode || !started.expiresAt)
    throw error('BAD_ENROLLMENT', 'The server returned an invalid enrollment response.');
  onCode({ verificationUri: started.verificationUri, userCode: started.userCode, expiresAt: started.expiresAt });
  let interval = Math.max(5, Number(started.interval) || 5);
  while (Date.now() < started.expiresAt) {
    await sleep(interval * 1000);
    const result = await post('/v1/enroll/poll', { enrollmentId: started.enrollmentId,
      signature: sign(identity.privateKey, ['peer-enroll-v1', origin, started.enrollmentId, started.nonce]) });
    if (result.status === 'success') {
      if (result.deviceId !== identity.id || !/^\d+$/.test(result.user?.id || '') || typeof result.user?.login !== 'string')
        throw error('BAD_ENROLLMENT', 'The enrollment response did not match this device and GitHub account.');
      const profile = { origin, user: result.user, demo: false };
      await writeProfile(profile, dataDir); return profile;
    }
    if (result.status === 'slow_down') interval = Math.max(interval + 5, result.interval || 0);
    else if (result.status !== 'pending') throw error('ENROLLMENT_FAILED', 'GitHub authorization was denied or expired.');
  }
  throw error('ENROLLMENT_EXPIRED', 'GitHub enrollment expired. Run login again.');
}
