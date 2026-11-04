/**
 * The Data tab on the built view in Chromium (the tests run on a Linux machine, like model-filter.test.js).
 * The numbers it shows come from the real lineView over a fixture store; the overview is the real one from an
 * empty ~/.claude. Saving the plan answers with the real updateLineSettings result for the expected payload.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { lineView, emptyStore, dayKey, updateLineSettings, writeStore } from '../src/core/line-usage.js';

const repo = path.resolve(import.meta.dirname, '..');
const GB = 1e9;

test('the Data tab shows this cycle against the limit, flags a pace past it, charts 31 days, and saves the plan', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-view-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o755 });
  const env = { ...process.env, HOME: dir, TMUX_TMPDIR: dir, PATH: `${bin}:${process.env.PATH}` };
  delete env.TMUX;
  const overview = execFileSync(process.execPath, ['--input-type=module', '-e',
    `const { getOverview } = await import(${JSON.stringify(path.join(repo, 'src/core/api.js'))});
     process.stdout.write(JSON.stringify(getOverview({ poll: false })));`],
  { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

  const now = Date.now();
  const store = emptyStore();
  const today0 = new Date(new Date(now).toDateString()).getTime();
  store.line = { limitBytes: 3.3e12, cycleStartDay: 18, topUp: { limitBytes: 100 * GB, from: today0, until: today0 + 7 * 86_400_000 } };
  store.router = { since: today0, last: { rx: 0, tx: 0, at: now }, days: { [dayKey(now)]: { rx: 60 * GB, tx: 20 * GB } } };
  store.status = { ok: true, at: now };
  const view = { ok: true, ...lineView(store, now) };
  const storeFile = path.join(dir, 'line-usage.json');
  writeStore(store, storeFile);
  const saved = updateLineSettings({ cycleStartDay: 5, limitBytes: 2e12, topUp: null }, storeFile, now);
  assert.equal(saved.ok, true);

  const page = path.join(dir, 'view');
  execFileSync('bun', ['build', path.join(repo, 'src/mainview/index.ts'), '--outdir', page], { stdio: 'pipe' });
  fs.copyFileSync(path.join(repo, 'src/mainview/styles.css'), path.join(page, 'styles.css'));
  const shell = fs.readFileSync(path.join(repo, 'src/mainview/index.html'), 'utf8');
  const script = '<script src="index.js"></script>';
  const harness = `window.__csrMock = ${overview.replace(/</g, '\\u003c')};
    window.__csrMock.__rpc = { lineUsage: ${JSON.stringify(view)},
      setLineSettings: (p) => { window.__saved = p; return ${JSON.stringify(saved)}; } };`;
  fs.writeFileSync(path.join(page, 'index.html'), shell.replace(script, `<script>${harness}</script>${script}`));

  const browser = await chromium.launch();
  try {
    const tab = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    const errors = [];
    tab.on('pageerror', (e) => errors.push(e.message));
    await tab.goto(`file://${path.join(page, 'index.html')}`);
    await tab.click('#tab-data');
    await tab.waitForSelector('#lu-used', { timeout: 8000 }).catch(async () => {
      assert.fail(`the Data tab did not render. page errors: ${JSON.stringify(errors)}; panel: ${(await tab.innerHTML('#data-page')).slice(0, 400)}`);
    });
    assert.equal(await tab.isVisible('#data-page'), true);
    assert.equal(await tab.isVisible('#shell'), false, 'the chats list hides behind the Data tab');
    assert.equal(await tab.textContent('#lu-used'), '80.0 GB');
    assert.equal(await tab.textContent('#lu-pct'), '80%');
    assert.equal(await tab.getAttribute('#lu-cycle .am-bar', 'data-level'), 'warn', '80 % of the limit reads as a warning');
    assert.equal(await tab.getAttribute('#lu-projected', 'data-level'), 'crit');
    assert.match(await tab.textContent('#lu-projected'), /over the limit/);
    assert.equal(await tab.$$eval('#lu-chart .lu-bar', (b) => b.length), 31);
    assert.ok(await tab.$eval('#lu-chart .lu-bar.is-today i', (i) => parseFloat(i.style.height) > 0), 'today has a bar');
    assert.match(await tab.textContent('#lu-sub'), /last read just now/);
    assert.match(await tab.textContent('#lu-title'), /^Top-up until /, 'an active top-up is what the card measures');
    assert.match(await tab.textContent('#lu-next'), /Then 3\.30 TB a cycle from /);

    await tab.fill('#lu-form input[name="day"]', '5');
    await tab.fill('#lu-form input[name="limit"]', '2');
    await tab.fill('#lu-form input[name="topup"]', '');
    await tab.click('#lu-form button[type="submit"]');
    await tab.waitForSelector('text=Saved.');
    assert.deepEqual(await tab.evaluate(() => window.__saved), { cycleStartDay: 5, limitBytes: 2e12, topUp: null });
    assert.match(await tab.textContent('#lu-cycle .lu-big'), /of 2\.00 TB/);
    assert.equal(await tab.textContent('#lu-title'), 'This billing cycle', 'clearing the top-up goes back to the cycle');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
