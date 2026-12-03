import { spawn } from 'node:child_process';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..');
export const CLIENT = path.join(ROOT, 'plugin/bin/peer.mjs');
export const until = async (fn, ms = 10_000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 50)); } };

export function startRelay(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.mjs')], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  child.stdout.on('data', chunk => lines.push(...String(chunk).trim().split('\n')));
  const ready = until(() => lines.some(line => line.includes('peer relay listening')));
  return { child, lines, ready, stop: () => new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); }) };
}

export function client(home, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLIENT, ...args], { env: { ...process.env, PEER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('exit', () => resolve(out));
    child.stdin.end(JSON.stringify(input));
  });
}
export const call = async (home, conversationId, op, args = {}) => JSON.parse(await client(home, ['call'], { conversationId, op, args }));

export function listener(home, conversationId) {
  const child = spawn(process.execPath, [CLIENT, 'listen'], { env: { ...process.env, PEER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  const events = []; let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let i; while ((i = buffer.indexOf('\n')) >= 0) { events.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); }
  });
  child.stdin.end(JSON.stringify({ conversationId }));
  return { events, stop: () => new Promise(resolve => { if (child.exitCode !== null || child.signalCode) return resolve(); child.once('exit', resolve); child.kill('SIGTERM'); }) };
}

