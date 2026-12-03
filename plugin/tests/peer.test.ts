import { expect, test } from 'claude-code/testing';

test('interactive session registers the six peer tools and /peer', async ($, on) => {
  const names: string[] = [];
  const commands: string[] = [];
  on('tool.register', (_$, e) => { names.push(e.name); return { value: undefined }; });
  on('command.register', (_$, e) => { commands.push(e.name); return { value: { command: e.name } }; });
  on('session.start', () => ({ cwd: '/work' }));
  on('session.id', () => ({ value: 'conversation-1' }));
  on('env.get', () => ({ value: '/fake/peer' }));
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify({ ok: true, result: { rooms: [] } }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }));
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true });
  expect(names).toEqual(['create_room', 'invite', 'join', 'send', 'members', 'leave']);
  expect(commands).toEqual(['peer']);
});

test('headless sessions register no tools', async ($, on) => {
  const names: string[] = [];
  on('tool.register', (_$, e) => { names.push(e.name); return { value: undefined }; });
  on('session.start', () => ({ cwd: '/work' }));
  await $.session.start({ cwd: '/work', surface: null, isInteractive: false });
  expect(names).toEqual([]);
});

test('tool.run dispatches to peer call with the current conversation', async ($, on) => {
  const calls: Array<{ conversationId: string; op: string }> = [];
  on('session.id', () => ({ value: 'conversation-1' }));
  on('env.get', () => ({ value: '/fake/peer' }));
  on('process.run', ($, e) => {
    expect(e.argv).toEqual(['/fake/peer', 'call']);
    const call = JSON.parse(String(e.init?.stdin)); calls.push(call);
    const result = call.op === 'status' ? { rooms: [] } : { members: [] };
    return { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } };
  });
  on('process.spawn', async function* () { return { code: 0, signal: null }; });
  on('tool.run', () => ({ result: 'unexpected fallthrough' }));
  const answer = await $.tool.run({ tool: 'mcp__peer__members', tool_use_id: 't1' });
  expect(JSON.parse(String(answer.result))).toEqual({ members: [] });
  expect(calls[0]).toMatchObject({ conversationId: 'conversation-1', op: 'members' });
});
