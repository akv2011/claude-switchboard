import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'csr-launched-'));
process.env.HOME = home;
const { scanSessions } = await import('../src/core/sessions.js');
const { parseProbe } = await import('../src/core/remote.js');

const START = Date.parse('2026-12-22T07:15:00Z');
const cwd = '/home/x/Projects';
const dir = path.join(home, '.claude', 'projects', '-home-x-Projects');
fs.mkdirSync(dir, { recursive: true });

const chats = [
  { pid: 11, id: 'aaaaaaaa-0000-4000-8000-000000000001', replied: '2026-12-22T02:53:31Z', args: 'claude --name A --model claude-opus-5-6[1m] --effort xhigh --resume x', want: ['opus 5.6', 'xhigh'] },
  { pid: 12, id: 'aaaaaaaa-0000-4000-8000-000000000002', replied: '2026-12-22T07:20:00Z', args: 'claude --name B --model claude-opus-5-6[1m] --effort xhigh --resume x', want: ['opus 5.5', 'high'] },
  { pid: 13, id: 'aaaaaaaa-0000-4000-8000-000000000003', replied: '2026-12-22T02:53:31Z', args: 'claude --name C --resume x', want: ['opus 5.5', 'high'] },
];
for (const c of chats) {
  fs.writeFileSync(path.join(dir, `${c.id}.jsonl`), [
    { type: 'user', cwd, sessionId: c.id, timestamp: '2026-12-22T02:00:00Z', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', cwd, sessionId: c.id, timestamp: c.replied, effort: 'high', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Done.' }] } },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
}

test('a chat restarted on another model shows that model until it replies', () => {
  const probe = [
    ...chats.map((c) => JSON.stringify({ pid: c.pid, sessionId: c.id, cwd, kind: 'interactive', entrypoint: 'cli', status: 'idle', startedAt: START })),
    '---MEM---', ...chats.map((c) => `ARGS:   ${c.pid} ${c.args}`), '---TMUX---', '---PS---',
  ].join('\n');
  const { sessions } = scanSessions({ remoteLive: { reachable: true, ...parseProbe(probe) } });
  for (const c of chats) {
    const s = sessions.find((x) => x.sessionId === c.id);
    assert.deepEqual([s?.modelShort, s?.effort], c.want, c.args);
  }
});
