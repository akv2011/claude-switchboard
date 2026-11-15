// lazy-mcp and lazy-mcp-stub against a real stdio MCP conversation, driven the way Claude Code drives them.
// Only the far side is a stand-in: a tiny server that records each start. The stub must say byte for byte what
// lazy-mcp says, and neither may start the server for a chat that never calls a tool.
//   node --test tools/offload/test_lazy_mcp_stub.mjs     (builds the stub from lazy-mcp-stub.c first)
//   LAZY_MCP_UNDER_TEST=<an older lazy-mcp> node --test ...  (the "stays asleep" test fails on one without saved lists)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = import.meta.dirname;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-mcp-test-'));
// Run a copy, as it is installed (~/.local/bin): next to a package.json with "type": "module" Node would load
// this extension-less CommonJS script as an ES module and refuse its require().
const SCRIPT = path.join(dir, 'lazy-mcp');
fs.copyFileSync(process.env.LAZY_MCP_UNDER_TEST ?? path.join(here, 'lazy-mcp'), SCRIPT);
const STUB = path.join(dir, 'lazy-mcp-stub');
const SERVER = path.join(dir, 'server.mjs');
const MARK = path.join(dir, 'starts');
const HOME = path.join(dir, 'home');

fs.writeFileSync(SERVER, `
import fs from 'node:fs'; import readline from 'node:readline';
fs.appendFileSync(process.env.FAKE_MARK, 'start ' + process.pid + ' handover-env:' + (process.env.LAZY_MCP_RESUME_FD ?? 'none') + '\\n');
const pad = 'x'.repeat(Number(process.env.FAKE_BIG ?? 0));
if (process.env.FAKE_STUBBORN) { process.stdin.on('end', () => {}); setInterval(() => {}, 1000); process.on('SIGHUP', () => {}); }
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.method === 'initialize') say({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {}, prompts: {} }, serverInfo: { name: 'fake "srv" \\\\ {x}', version: '1' }, instructions: 'braces } ] and "quotes" inside' } });
  else if (m.method === 'tools/list') say({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: 'says it back' + pad, inputSchema: { type: 'object' } }] } });
  else if (m.method === 'prompts/list') say({ jsonrpc: '2.0', id: m.id, result: { prompts: [{ name: 'p1', description: 'a prompt' }] } });
  else if (m.method === 'tools/call') say({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(m.params.arguments).length + ':' + String(m.params.arguments.say).slice(0, 20) }] } });
  else if (m.id !== undefined) say({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no ' + m.method } });
});`);

const INIT = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'claude-code', version: 'test' } } };
const HANDSHAKE = [INIT, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { jsonrpc: '2.0', id: 2, method: 'prompts/list' }];
const call = (id, say) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'echo', arguments: { say } } });

/** Run one wrapper, send `chunks` (strings, each one write), wait for `want` answers or `ms`, close stdin. */
function run(which, chunks, want, { ms = 8000, name = 'fake', env = {} } = {}) {
  fs.rmSync(MARK, { force: true });
  const argv = which === 'stub' ? [STUB, name, '--', process.execPath, SERVER] : [process.execPath, SCRIPT, name, '--', process.execPath, SERVER];
  const child = spawn(argv[0], argv.slice(1), { env: { ...process.env, HOME, FAKE_MARK: MARK, LAZY_MCP_SCRIPT: SCRIPT, LAZY_MCP_NODE: process.execPath, TMPDIR: dir, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  return new Promise((resolve) => {
    const finish = () => { child.stdin.end(); };
    const timer = setTimeout(finish, ms);
    child.stdout.on('data', (d) => { out += d; if (out.split('\n').length - 1 >= want) { clearTimeout(timer); setTimeout(finish, 150); } });
    child.on('exit', (code) => resolve({ code, out, lines: out.split('\n').filter(Boolean),
      starts: fs.existsSync(MARK) ? fs.readFileSync(MARK, 'utf8').split('\n').filter(Boolean).length : 0, rssKb: child.rssKb }));
    (async () => {
      for (const c of chunks) { child.stdin.write(c); await new Promise((r) => setTimeout(r, 30)); }
      if (which === 'stub' && want === 4) { // asleep now: how big is it?
        await new Promise((r) => setTimeout(r, 200));
        try { child.rssKb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' })); } catch { /* gone */ }
      }
    })();
  });
}
const lines = (msgs) => msgs.map((m) => JSON.stringify(m) + '\n');
const sorted = (r) => r.lines.map((l) => JSON.parse(l)).sort((a, b) => String(a.id ?? a.method).localeCompare(String(b.id ?? b.method)));

after(() => fs.rmSync(dir, { recursive: true, force: true }));
const marks = () => (fs.existsSync(MARK) ? fs.readFileSync(MARK, 'utf8').split('\n').filter(Boolean) : []);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  execFileSync('cc', ['-O2', '-Wall', '-Wextra', '-o', STUB, path.join(here, 'lazy-mcp-stub.c')], { stdio: 'inherit' });
  fs.mkdirSync(HOME, { recursive: true });
  // First run with nothing saved: the wrapper starts the real server and saves what it says.
  const cold = await run('node', lines(HANDSHAKE), 3);
  assert.equal(cold.starts, 1, 'a first run starts the server');
  const saved = JSON.parse(fs.readFileSync(path.join(HOME, '.cache/lazy-mcp/fake.json'), 'utf8'));
  assert.equal(saved.tools.tools[0].name, 'echo');
});

test('a chat that calls no tool never starts the server, and the stub answers exactly as lazy-mcp does', async () => {
  const node = await run('node', lines(HANDSHAKE), 3);
  const stub = await run('stub', lines(HANDSHAKE), 4); // want 4 is never reached: it waits, so the stub is measured asleep
  assert.equal(node.starts, 0, 'lazy-mcp started the server for a chat that only listed tools and prompts');
  assert.equal(stub.starts, 0, 'the stub started the server for a chat that only listed tools and prompts');
  assert.equal(stub.out, node.out, 'the stub and lazy-mcp answer the handshake with different bytes');
  assert.equal(node.lines.length, 3);
  assert.equal(JSON.parse(node.lines[2]).result.prompts[0].name, 'p1');
  assert.equal(stub.code, 0);
  assert.ok(stub.rssKb > 0 && stub.rssKb < 2500, `the sleeping stub holds ${stub.rssKb} KB`);
});

test('the first tool call starts the server once and is answered, through both', async () => {
  for (const which of ['node', 'stub']) {
    const r = await run(which, [...lines(HANDSHAKE), ...lines([call(3, 'hello')])], 4);
    assert.equal(r.starts, 1, `${which}: server starts`);
    const answers = sorted(r);
    assert.equal(answers.find((a) => a.id === 3).result.content[0].text, '15:hello', which);
    assert.equal(answers.length, 4, `${which}: ${r.out}`);
  }
});

test('requests that arrive in one write with the call, and after it, all reach the server', async () => {
  const all = [...HANDSHAKE, call(3, 'one'), call(4, 'two'), { jsonrpc: '2.0', id: 5, method: 'ping' }].map((m) => JSON.stringify(m)).join('\n') + '\n';
  for (const which of ['node', 'stub']) {
    const r = await run(which, [all, ...lines([call(6, 'three')])], 7);
    const byId = Object.fromEntries(sorted(r).map((a) => [a.id, a]));
    assert.equal(byId[3].result.content[0].text, '13:one', which);
    assert.equal(byId[4].result.content[0].text, '13:two', which);
    assert.equal(byId[6].result.content[0].text, '15:three', which);
    assert.equal(r.starts, 1, which);
  }
});

test('a 400 KB tool call split across writes arrives whole', async () => {
  const big = JSON.stringify(call(3, 'x'.repeat(400_000))) + '\n';
  const parts = [big.slice(0, 1000), big.slice(1000, 150_000), big.slice(150_000)];
  for (const which of ['node', 'stub']) {
    const r = await run(which, [...lines(HANDSHAKE), ...parts], 4);
    assert.equal(sorted(r).find((a) => a.id === 3).result.content[0].text, '400010:xxxxxxxxxxxxxxxxxxxx', which);
  }
});

test('a probe before initialize is refused the same way, without starting the server', async () => {
  const probe = [{ jsonrpc: '2.0', id: 'd1', method: 'server/discover' }, ...HANDSHAKE];
  const node = await run('node', lines(probe), 4);
  const stub = await run('stub', lines(probe), 4);
  assert.equal(stub.out, node.out);
  assert.equal(JSON.parse(node.lines[0]).error.code, -32601);
  assert.equal(node.starts + stub.starts, 0);
});

test('with nothing saved the stub hands straight to lazy-mcp, which saves the answers', async () => {
  const r = await run('stub', lines(HANDSHAKE), 3, { name: 'fresh' });
  assert.equal(r.starts, 1);
  assert.equal(r.lines.length, 3);
  assert.ok(JSON.parse(fs.readFileSync(path.join(HOME, '.cache/lazy-mcp/fresh.json'), 'utf8')).lists['prompts/list']);
});

// The real playwright-mcp behind the stub, where the global @playwright/mcp is installed. The CDP endpoint is a dead port, so a
// call that reaches the real server comes back fast with an error; what matters is that it comes back.
const PW = '/opt/homebrew/lib/node_modules/@playwright/mcp/cli.js';
test('the stub in front of the real playwright-mcp: saved handshake, then a real tool call', { skip: !fs.existsSync(PW) && 'playwright-mcp is not installed here' }, async () => {
  const real = (which, msgs, want) => new Promise((resolve) => {
    const cmd = [process.execPath, PW, '--cdp-endpoint', 'ws://127.0.0.1:1/x'];
    const argv = which === 'stub' ? [STUB, 'pw-real', '--', ...cmd] : [process.execPath, SCRIPT, 'pw-real', '--', ...cmd];
    const child = spawn(argv[0], argv.slice(1), { env: { ...process.env, HOME, LAZY_MCP_SCRIPT: SCRIPT, LAZY_MCP_NODE: process.execPath, TMPDIR: dir }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill(), 20_000);
    child.stdout.on('data', (d) => { out += d; if (out.split('\n').length - 1 >= want) { clearTimeout(timer); child.stdin.end(); setTimeout(() => child.kill(), 500); } });
    child.on('exit', () => resolve(out.split('\n').filter(Boolean).map((l) => JSON.parse(l))));
    for (const m of msgs) child.stdin.write(JSON.stringify(m) + '\n');
  });
  const hs = [INIT, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }];
  const cold = await real('node', hs, 2); // saves the real server's answers
  assert.ok(cold.find((m) => m.id === 1).result.tools.length > 5, 'the real tool list was saved');
  const warm = await real('stub', [...hs, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_tabs', arguments: { action: 'list' } } }], 3);
  assert.deepEqual(warm.find((m) => m.id === 1).result, cold.find((m) => m.id === 1).result, 'the stub serves the saved tool list');
  const answer = warm.find((m) => m.id === 3);
  assert.ok(answer && (answer.result || answer.error), `the tool call was not answered: ${JSON.stringify(warm).slice(0, 300)}`);
});

test('chats that start one server at the same moment all get their answers (2 MB tool list)', async () => {
  const runs = await Promise.all(Array.from({ length: 16 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, 'crowd', '--', process.execPath, SERVER], { env: { ...process.env, HOME, FAKE_MARK: MARK, FAKE_BIG: '2000000', TMPDIR: dir }, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill(), 20_000);
    child.stdout.on('data', (d) => { out += d; if (out.split('\n').length - 1 >= 3) { clearTimeout(timer); child.stdin.end(); } });
    child.on('exit', () => resolve(out.split('\n').filter(Boolean).length));
    for (const l of lines(HANDSHAKE)) child.stdin.write(l);
  })));
  assert.deepEqual(runs, Array(16).fill(3), 'some wrappers died before answering: saving the tool list must not kill a chat\'s server');
  assert.equal(JSON.parse(fs.readFileSync(path.join(HOME, '.cache/lazy-mcp/crowd.json'), 'utf8')).tools.tools[0].name, 'echo');
  assert.deepEqual(fs.readdirSync(path.join(HOME, '.cache/lazy-mcp')).filter((f) => f.endsWith('.tmp')), [], 'temp files left behind');
});

test('a call is answered even when the saved copy vanished after the stub started; nothing is left on disk', async () => {
  const cacheFile = path.join(HOME, '.cache/lazy-mcp/fake.json');
  const child = spawn(STUB, ['fake', '--', process.execPath, SERVER], { env: { ...process.env, HOME, FAKE_MARK: MARK, LAZY_MCP_SCRIPT: SCRIPT, LAZY_MCP_NODE: process.execPath, TMPDIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
  fs.rmSync(MARK, { force: true });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  for (const l of lines(HANDSHAKE)) child.stdin.write(l);
  await sleep(300);
  fs.renameSync(cacheFile, `${cacheFile}.away`);
  child.stdin.write(lines([call(3, 'still here')])[0]);
  for (let i = 0; i < 60 && !out.includes('"id":3'); i += 1) await sleep(100);
  fs.renameSync(`${cacheFile}.away`, cacheFile);
  child.stdin.end();
  const guard = setTimeout(() => child.kill('SIGKILL'), 8000); // a wrapper that never exits fails below instead of hanging the run
  await new Promise((r) => child.on('exit', r));
  clearTimeout(guard);
  assert.match(out, /"id":3,"result"/, 'the first call after the handover was never answered');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('lazy-mcp-resume')), [], 'the handover file stayed on disk');
  assert.match(marks()[0], /handover-env:none$/, 'the real server inherited the handover variable');
});

test('a notification after the handshake does not start the server', async () => {
  const msgs = [...HANDSHAKE, { jsonrpc: '2.0', method: 'notifications/roots/list_changed' }, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }];
  for (const which of ['node', 'stub']) assert.equal((await run(which, lines(msgs), 3, { ms: 1500 })).starts, 0, which);
});

test('the real server dies with its chat: on SIGTERM to the wrapper, and on end of input even when it ignores it', async () => {
  for (const how of ['SIGTERM', 'eof']) {
    fs.rmSync(MARK, { force: true });
    const child = spawn(STUB, ['fake', '--', process.execPath, SERVER], { env: { ...process.env, HOME, FAKE_MARK: MARK, FAKE_STUBBORN: '1', LAZY_MCP_SCRIPT: SCRIPT, LAZY_MCP_NODE: process.execPath, TMPDIR: dir }, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    for (const l of lines([...HANDSHAKE, call(3, 'wake')])) child.stdin.write(l);
    for (let i = 0; i < 60 && !out.includes('"id":3'); i += 1) await sleep(100);
    const server = Number(marks()[0].split(' ')[1]);
    assert.ok(alive(server), 'the server is running after a call');
    if (how === 'SIGTERM') child.kill('SIGTERM'); else child.stdin.end();
    for (let i = 0; i < 60 && (alive(server) || alive(child.pid)); i += 1) await sleep(100);
    const left = { server: alive(server), wrapper: alive(child.pid) };
    for (const pid of [server, child.pid]) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    assert.deepEqual(left, { server: false, wrapper: false }, `${how}: something outlived its chat`);
  }
});
