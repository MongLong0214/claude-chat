import { expect, test } from 'claude-code/testing';

test('interactive setup registers six tools and does not start a process', async ($, on) => {
  const names: string[] = [];
  on('tool.register', (_$, e) => { names.push(e.name); return { value: undefined }; });
  on('session.start', () => ({ cwd: '/work' }));
  on('process.spawn', async function* () { throw new Error('No receiver before explicit peer use'); });
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true });
  expect(names).toEqual(['room_create', 'room_invite', 'room_join', 'room_members', 'peer_send', 'peer_status']);
});

test('headless setup registers no tools', async ($, on) => {
  const names: string[] = [];
  on('tool.register', (_$, e) => { names.push(e.name); return { value: undefined }; });
  on('session.start', () => ({ cwd: '/work' }));
  await $.session.start({ cwd: '/work', surface: null, isInteractive: false });
  expect(names).toEqual([]);
});

test('subagents cannot borrow the main conversation room', async ($, on) => {
  on('tool.run', () => ({ result: 'unexpected fallthrough' }));
  const answer = await $.tool.run({ tool: 'mcp__peer-poc__room_create', tool_use_id: 'test-subagent', agentId: 'fork-1', maxSessions: 2 });
  expect(JSON.parse(String(answer.result)).error.code).toBe('MAIN_CONVERSATION_ONLY');
});

test('Stop stays paused after a plugin-origin prompt', async ($, on) => {
  on('session.stop', ($, e) => ({ isTurnRunning: e.isTurnRunning }));
  on('prompt.submit', ($, e) => ({ text: e.text, origin: e.origin }));
  on('tool.run', () => ({ result: 'unexpected fallthrough' }));
  await $.session.stop({ isTurnRunning: false, source: 'user' });
  await $.prompt.submit({ text: 'teammate content', origin: { kind: 'plugin', name: 'someone-else' } });
  const answer = await $.tool.run({ tool: 'mcp__peer-poc__room_create', tool_use_id: 'test-stop', maxSessions: 2 });
  expect(JSON.parse(String(answer.result)).error.code).toBe('PEER_PAUSED');
});

test('real Mod dispatch uses documented process fields and the current conversation', async ($, on) => {
  const calls: Array<{ conversationId: string; op: string; args: unknown }> = [];
  let finish: () => void = () => {};
  const ended = new Promise<void>(resolve => { finish = resolve; });
  on('tool.register', () => ({ value: undefined }));
  on('session.start', () => ({ cwd: '/work' }));
  on('session.end', ($, e) => ({ sessionId: e.sessionId }));
  on('session.id', () => ({ value: 'official-test-conversation' }));
  on('env.get', () => ({ value: '/fake/peer-poc' }));
  on('process.spawn', async function* ($, e) {
    expect(e.argv).toEqual(['/fake/peer-poc', 'bridge']);
    expect(JSON.parse(String(e.input)).conversationId).toBe('official-test-conversation');
    yield { stream: 'stdout' as const, text: JSON.stringify({ type: 'ready', port: 12345, capability: 'a'.repeat(43), conversationId: 'official-test-conversation' }) + '\n' };
    await ended;
    return { code: 0, signal: null };
  });
  on('process.run', ($, e) => {
    expect(e.argv).toEqual(['/fake/peer-poc', 'bridge-call']);
    const call = JSON.parse(String(e.init?.stdin)); calls.push(call);
    return { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { roomId: 'room-fixture' } }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } };
  });
  on('tool.run', () => ({ result: 'unexpected fallthrough' }));
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true });
  const answer = await $.tool.run({ tool: 'mcp__peer-poc__room_create', tool_use_id: 'test-room', maxSessions: 2 });
  expect(JSON.parse(String(answer.result)).roomId).toBe('room-fixture');
  expect(calls.some(call => call.op === 'room.create' && call.conversationId === 'official-test-conversation')).toBe(true);
  await $.session.end({ sessionId: 'official-test-conversation', reason: 'clear' });
  finish();
});
