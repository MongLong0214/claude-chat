#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { clientForConversation, defaultHome, enrollDevice, loadDevice, normalizeOrigin, readProfile } from './client.mjs';
import { callBridge, runBridge } from './bridge.mjs';
import { PeerError } from './protocol.mjs';

const HELP = `Peer PoC — explicit device and partner setup\n\n` +
  `peer-poc login --server https://your-server.example\n` +
  `peer-poc trust add <github-login>\npeer-poc trust remove <github-login>\npeer-poc trust list\n` +
  `peer-poc trust add --user-id <numeric-github-id>\npeer-poc status\npeer-poc identity\n\n` +
  `PEER_POC_HOME selects an isolated local profile. First login opens no browser automatically; follow its GitHub device-code instructions.\n` +
  `Then load the Claude plugin and ask it to create a room or join your partner's invitation.\n`;

async function readInput() {
  let data = '';
  for await (const chunk of process.stdin) {
    data += chunk;
    if (Buffer.byteLength(data) > 32768) throw new PeerError('FRAME_TOO_LARGE', 'Input is too large.');
  }
  return JSON.parse(data);
}

async function githubId(login) {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login || '')) throw new PeerError('INVALID_LOGIN', 'Use one GitHub login name or --user-id.');
  const response = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'peer-poc' },
    redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new PeerError('GITHUB_LOOKUP_FAILED', 'Could not resolve that GitHub user.');
  const user = await response.json();
  if (!Number.isSafeInteger(user.id) || user.login?.toLowerCase() !== login.toLowerCase())
    throw new PeerError('GITHUB_LOOKUP_FAILED', 'GitHub returned an unexpected identity.');
  return { id: String(user.id), login: user.login };
}

export async function main(args = process.argv.slice(2)) {
  const [command, ...rest] = args;
  if (!command || ['--help', '-h', 'help'].includes(command)) { process.stdout.write(HELP); return; }
  if (command === 'bridge') { await runBridge(await readInput()); return; }
  if (command === 'bridge-call') {
    try { process.stdout.write(JSON.stringify({ ok: true, result: await callBridge(await readInput()) }) + '\n'); }
    catch (cause) { process.stdout.write(JSON.stringify({ ok: false, error: { code: cause.code || 'ADAPTER_ERROR',
      message: cause instanceof PeerError ? cause.message : 'The local adapter could not be reached.' } }) + '\n'); }
    return;
  }
  if (command === 'identity') {
    const device = await loadDevice();
    process.stdout.write(JSON.stringify({ deviceId: device.id, publicKey: device.publicKey }) + '\n'); return;
  }
  if (command === 'login') {
    const at = rest.indexOf('--server');
    if (at === -1 || !rest[at + 1]) throw new PeerError('USAGE', 'Use peer-poc login --server <https://server>.');
    const origin = normalizeOrigin(rest[at + 1]);
    let previous;
    try { previous = await readProfile(); } catch (cause) { if (cause.code !== 'LOGIN_REQUIRED') throw cause; }
    if (previous && previous.origin !== origin && !rest.includes('--replace-server'))
      throw new PeerError('SERVER_PINNED', 'This profile already trusts another server. Use a separate PEER_POC_HOME, or explicitly pass --replace-server.');
    const profile = await enrollDevice({ origin, onCode: ({ verificationUri, userCode }) =>
      process.stdout.write(`Open ${verificationUri}\nEnter code: ${userCode}\nWaiting for GitHub authorization…\n`) });
    process.stdout.write(`Signed in as @${profile.user.login} (GitHub ID ${profile.user.id}).\n`); return;
  }
  if (!['trust', 'status'].includes(command)) throw new PeerError('USAGE', HELP);
  // This conversation is for human CLI setup only; never shared with a Claude conversation.
  const client = await clientForConversation('peer-human-setup-v1', { dataDir: defaultHome(), reconnect: false });
  try {
    if (command === 'status') { process.stdout.write(JSON.stringify(await client.request('profile'), null, 2) + '\n'); return; }
    const [action, target, numeric] = rest;
    if (action === 'list') { process.stdout.write(JSON.stringify(await client.request('trust.list'), null, 2) + '\n'); return; }
    if (!['add', 'remove'].includes(action)) throw new PeerError('USAGE', 'Use trust add, remove, or list.');
    const user = target === '--user-id' ? { id: numeric } : await githubId(target);
    if (!/^\d+$/.test(user.id || '')) throw new PeerError('INVALID_USER_ID', 'Use a durable numeric GitHub user ID.');
    await client.request(`trust.${action}`, { userId: user.id });
    process.stdout.write(`${action === 'add' ? 'Trusted' : 'Removed trust for'} ${user.login ? '@' + user.login + ' ' : ''}(GitHub ID ${user.id}).\n`);
    if (action === 'remove') process.stdout.write('This blocks future invitations/joins. Existing rooms stay active until their owner kicks/closes, or a member leaves. This PoC does not yet expose those room controls in the CLI.\n');
  } finally { client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(cause => {
    process.stderr.write(`${cause.code || 'PEER_ERROR'}: ${cause instanceof PeerError ? cause.message : 'Peer could not complete the operation.'}\n`);
    process.exitCode = 1;
  });
}
