import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';

export const MAX_FRAME_BYTES = 32 * 1024;
export const MAX_BODY_BYTES = 8192;
export const ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const INVITE_TTL_MS = 15 * 60 * 1000;

export class PeerError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'PeerError'; this.code = code; this.status = status; }
}
export function fail(code, message, status) { throw new PeerError(code, message, status); }
export function requireValue(condition, code, message, status) { if (!condition) fail(code, message, status); }
export function textField(value, name, max = 256, min = 1) {
  requireValue(typeof value === 'string' && value.length >= min && value.length <= max, 'INVALID_ARGUMENT', `${name} must be ${min}..${max} characters.`);
  return value;
}
export function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
export function randomId(bytes = 24) { return randomBytes(bytes).toString('base64url'); }
export function hash(value) { return createHash('sha256').update(value).digest('hex'); }
export function canonicalPublicKey(publicKey) {
  textField(publicKey, 'publicKey', 1024);
  // A public-key field must never accept a private key, including via createPublicKey's conversion.
  requireValue(/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(publicKey), 'INVALID_KEY', 'Expected an Ed25519 public key in SPKI PEM format.');
  try {
    const key = createPublicKey(publicKey);
    requireValue(key.asymmetricKeyType === 'ed25519', 'INVALID_KEY', 'Only Ed25519 public keys are accepted.');
    return key.export({ type: 'spki', format: 'pem' }).toString();
  } catch (error) {
    if (error instanceof PeerError) throw error;
    fail('INVALID_KEY', 'Invalid Ed25519 public key.');
  }
}
export function identityId(publicKey) {
  const key = createPublicKey(canonicalPublicKey(publicKey));
  return hash(key.export({ type: 'spki', format: 'der' }));
}
export function generateIdentity() {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKey = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { publicKey, privateKey, id: identityId(publicKey) };
}
export function sign(privateKey, data) { return cryptoSign(null, Buffer.from(JSON.stringify(data), 'utf8'), privateKey).toString('base64url'); }
export function verify(publicKey, data, signature) {
  if (typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try { return cryptoVerify(null, Buffer.from(JSON.stringify(data), 'utf8'), canonicalPublicKey(publicKey), Buffer.from(signature, 'base64url')); }
  catch { return false; }
}
export function publicError(error) {
  return error instanceof PeerError ? { code: error.code, message: error.message } : { code: 'INTERNAL', message: 'The operation could not be completed.' };
}
