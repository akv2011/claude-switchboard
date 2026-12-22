// an offline machine was probed every 25 s, and each probe froze the app until ssh gave up.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'csr-down-'));
process.env.HOME = home;
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho call >> "${home}/calls"\nexit 255\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
const { readRemoteLive } = await import('../src/core/remote.js');
const remote = { host: 'box', port: null, name: 'box' };
const calls = () => fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n').length;

test('a machine that is down is not asked again for two minutes', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-22T08:00:00Z') });
  assert.equal(readRemoteLive({ remote }).reachable, false);
  t.mock.timers.tick(60_000);
  assert.equal(readRemoteLive({ remote }).reachable, false);
  assert.equal(calls(), 1, 'one minute later the app does not wait on it again');
  t.mock.timers.tick(90_000);
  readRemoteLive({ remote });
  assert.equal(calls(), 2, 'after two minutes it is asked again');
});
