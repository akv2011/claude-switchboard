// The bridge never types into a tab whose shell is running a program: that text would become a message in the running
// chat (a reconnect command typed into busy tabs landed as prompts in the chats). A real shell with a real child.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInVscodeTerminal } from '../src/core/vscode-bridge.js';

test('a shell running a program gets no text; an idle shell is still served', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-guard-'));
  const busy = spawn('/bin/sh', ['-c', 'sleep 30; true'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 300));
  const r = await runInVscodeTerminal({ shellPid: busy.pid, cwd: root, name: 'x', text: 'echo hi' }, { root, giveUpMs: 500, open: async () => {} });
  busy.kill('SIGKILL');
  assert.equal(r.ok, false);
  assert.match(r.error, /running a program/);
  assert.deepEqual(fs.existsSync(path.join(root, 'requests')) ? fs.readdirSync(path.join(root, 'requests')) : [], [], 'a request was written for a busy tab');
  const idle = spawn('/bin/sleep', ['30'], { stdio: 'ignore' }); // a process with no children stands in for an idle shell
  const r2 = await runInVscodeTerminal({ shellPid: idle.pid, cwd: root, name: 'x', text: 'echo hi' }, { root, giveUpMs: 300, open: async () => {} });
  idle.kill('SIGKILL');
  assert.match(r2.error ?? '', /did not take it/, 'an idle shell must reach the request step');
  fs.rmSync(root, { recursive: true, force: true });
});
