import { canonicalPublicKey, randomId, verify, requireValue, fail } from './protocol.mjs';

// This adapter owns the provider device_code and token. Neither is returned to a client.
// There are deliberately no configurable provider URLs or repository scopes.
export function createGitHubEnrollment({ clientId, origin, store, now = Date.now, fetchImpl = globalThis.fetch }) {
  const pending = new Map();
  let starting = 0;
  const expire = () => { for (const [id, item] of pending) if (item.expiresAt <= now()) pending.delete(id); };
  async function fetchJson(url, options) {
    let response;
    try { response = await fetchImpl(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(10_000) }); }
    catch { fail('PROVIDER_UNAVAILABLE', 'GitHub authentication is currently unavailable.', 502); }
    requireValue(response.ok, 'PROVIDER_UNAVAILABLE', 'GitHub authentication is currently unavailable.', 502);
    let data = '';
    try {
      for await (const part of response.body) {
        data += Buffer.from(part).toString('utf8');
        requireValue(Buffer.byteLength(data) <= 64 * 1024, 'PROVIDER_RESPONSE_INVALID', 'Invalid authentication provider response.', 502);
      }
      return JSON.parse(data);
    } catch (error) {
      if (error.code) throw error;
      fail('PROVIDER_RESPONSE_INVALID', 'Invalid authentication provider response.', 502);
    }
  }
  const post = (url, fields) => fetchJson(url, { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
  return {
    async start(publicKey) {
      requireValue(typeof clientId === 'string' && clientId.length > 0 && clientId.length <= 256, 'ENROLLMENT_UNAVAILABLE', 'GitHub enrollment is not configured.', 503);
      expire();
      publicKey = canonicalPublicKey(publicKey);
      // Reserve before awaiting the provider so simultaneous starts cannot exceed the cap.
      requireValue(pending.size + starting < 128, 'ENROLLMENT_LIMIT', 'Too many pending enrollments. Try later.', 429);
      starting++;
      let result;
      try { result = await post('https://github.com/login/device/code', { client_id: clientId }); }
      finally { starting--; }
      requireValue(typeof result.device_code === 'string' && result.device_code.length <= 4096 && typeof result.user_code === 'string' && result.user_code.length <= 64, 'PROVIDER_RESPONSE_INVALID', 'Invalid authentication provider response.', 502);
      requireValue(result.verification_uri === 'https://github.com/login/device', 'PROVIDER_RESPONSE_INVALID', 'Unexpected GitHub verification URL.', 502);
      requireValue(Number.isInteger(result.expires_in) && result.expires_in > 0 && result.expires_in <= 3600 && Number.isInteger(result.interval) && result.interval >= 1 && result.interval <= 120, 'PROVIDER_RESPONSE_INVALID', 'Invalid provider enrollment lifetime.', 502);
      const enrollmentId = randomId(32); const nonce = randomId(32); const expiresAt = now() + result.expires_in * 1000;
      pending.set(enrollmentId, { publicKey, nonce, expiresAt, deviceCode: result.device_code, interval: result.interval, nextPollAt: now() + result.interval * 1000, busy: false, success: null });
      return { enrollmentId, nonce, verificationUri: result.verification_uri, userCode: result.user_code, expiresAt, interval: result.interval };
    },
    async poll(enrollmentId, signature) {
      expire();
      const item = typeof enrollmentId === 'string' ? pending.get(enrollmentId) : null;
      requireValue(item, 'ENROLLMENT_EXPIRED', 'Enrollment is unknown or expired.');
      requireValue(verify(item.publicKey, ['peer-enroll-v1', origin, enrollmentId, item.nonce], signature), 'ENROLLMENT_PROOF_INVALID', 'The device key proof is invalid.', 401);
      if (item.success) return item.success;
      if (item.busy || item.nextPollAt > now()) return { status: 'pending', interval: item.interval, retryAfterMs: Math.max(1000, item.nextPollAt - now()) };
      item.busy = true; item.nextPollAt = now() + item.interval * 1000;
      try {
        const response = await post('https://github.com/login/oauth/access_token', { client_id: clientId, device_code: item.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
        if (response.error === 'authorization_pending') return { status: 'pending', interval: item.interval };
        if (response.error === 'slow_down') {
          item.interval = Math.min(item.interval + 5, 120); item.nextPollAt = now() + item.interval * 1000;
          return { status: 'slow_down', interval: item.interval };
        }
        if (response.error) {
          pending.delete(enrollmentId);
          fail('ENROLLMENT_DENIED', 'GitHub enrollment was denied or expired.', 401);
        }
        requireValue(typeof response.access_token === 'string' && response.access_token.length > 0 && response.access_token.length <= 4096 && /^[A-Za-z0-9_]+$/.test(response.access_token), 'PROVIDER_RESPONSE_INVALID', 'Invalid authentication provider token.', 502);
        const account = await fetchJson('https://api.github.com/user', { headers: { accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'user-agent': 'peer-poc', authorization: `Bearer ${response.access_token}` } });
        // Account identity is fetched with our exchanged token, never trusted from caller input.
        requireValue(Number.isSafeInteger(account.id) && account.id > 0 && typeof account.login === 'string' && /^[A-Za-z0-9-]{1,39}$/.test(account.login), 'PROVIDER_RESPONSE_INVALID', 'Invalid GitHub account identity.', 502);
        requireValue(item.expiresAt > now(), 'ENROLLMENT_EXPIRED', 'Enrollment expired before authentication completed.');
        const identity = store.enrollDevice({ userId: String(account.id), login: account.login, publicKey: item.publicKey });
        item.success = { status: 'success', ...identity };
        item.deviceCode = null;
        // No upstream token is persisted. Only the verified account ID and device public key survive.
        return item.success;
      } finally { item.busy = false; }
    },
    close() { pending.clear(); },
  };
}
