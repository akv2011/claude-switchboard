import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordSample, cycleBounds, lineView, lineTick, readStore, updateLineSettings } from '../src/core/line-usage.js';

const GB = 1e9;
const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();
const empty = (cycleStartDay = 5, limitBytes = 3300 * GB) => ({ line: { limitBytes, cycleStartDay }, router: { last: null, days: {} }, alerts: [] });
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'line-usage-')), 'line-usage.json');

test('the first sample only sets the baseline; later ones add the difference to their own day', () => {
  let s = recordSample(empty(), { rx: 100 * GB, tx: 10 * GB, at: at(2026, 11, 1) });
  assert.deepEqual(s.router.days, {});
  s = recordSample(s, { rx: 130 * GB, tx: 15 * GB, at: at(2026, 11, 1, 18) });
  s = recordSample(s, { rx: 140 * GB, tx: 16 * GB, at: at(2026, 11, 2, 1) });
  assert.deepEqual(s.router.days, { '2026-11-01': { rx: 30 * GB, tx: 5 * GB }, '2026-11-02': { rx: 10 * GB, tx: 1 * GB } });
});

test('a router reboot restarts its counters; the new value is what was used since', () => {
  let s = recordSample(empty(), { rx: 500 * GB, tx: 50 * GB, at: at(2026, 11, 2) });
  s = recordSample(s, { rx: 2 * GB, tx: 1 * GB, at: at(2026, 11, 2, 14) });
  assert.deepEqual(s.router.days['2026-11-02'], { rx: 2 * GB, tx: 1 * GB });
});

test('the cycle runs from the bill day to the same day next month, and the end of a short month clamps', () => {
  const b = cycleBounds(5, at(2026, 11, 4));
  assert.equal(new Date(b.start).getDate(), 5);
  assert.equal(new Date(b.start).getMonth(), 9);
  assert.equal(new Date(b.end).getMonth(), 10);
  const feb = cycleBounds(31, at(2027, 2, 15));
  assert.equal(new Date(feb.start).toDateString(), new Date(2027, 0, 31).toDateString());
  assert.equal(new Date(feb.end).toDateString(), new Date(2027, 1, 28).toDateString());
});

test('the view counts only this cycle, and projects the pace to the cycle end', () => {
  const s = empty(5, 3300 * GB);
  s.router.days = { '2026-10-04': { rx: 999 * GB, tx: 0 }, '2026-10-05': { rx: 900 * GB, tx: 100 * GB }, '2026-10-20': { rx: 600 * GB, tx: 50 * GB } };
  s.router.last = { rx: 0, tx: 0, at: at(2026, 10, 20) };
  const v = lineView(s, at(2026, 10, 20, 12));
  assert.equal(v.usedBytes, 1650 * GB);
  assert.equal(Math.round(v.pct), 50);
  assert.equal(Math.round(v.projectedBytes / GB), 3300, 'half the limit at exactly half the cycle projects to the limit');
  assert.equal(v.days.at(-1).date, '2026-10-20');
});

test('the tick samples at most every 5 minutes, saves, and pings each threshold once per cycle', async () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify(empty(1, 100 * GB)));
  const sent = [];
  let counters = { rx: 0, tx: 0 };
  const sample = async () => ({ ...counters });
  const tick = (now) => lineTick({ file, now, sample, notify: (m) => sent.push(m) });

  await tick(at(2026, 11, 3, 10));
  counters = { rx: 60 * GB, tx: 20 * GB };
  assert.equal((await tick(at(2026, 11, 3, 10) + 60_000)).skipped, true, 'a second tick within 5 minutes does nothing');
  await tick(at(2026, 11, 3, 11));
  assert.deepEqual(sent.map((m) => m.split(':')[0]), ['Question', 'Question'], '50 % and 75 % each pinged');
  await tick(at(2026, 11, 3, 12));
  assert.equal(sent.length, 2, 'not pinged again in the same cycle');
  assert.equal(readStore(file).router.days['2026-11-03'].rx, 60 * GB);
});

test('a router that cannot be read leaves the store as it was and says why', async () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify(empty()));
  const r = await lineTick({ file, now: at(2026, 11, 3), sample: async () => { throw new Error('needs-login'); }, notify: () => {} });
  assert.equal(r.error, 'needs-login');
  assert.equal(readStore(file).router.last, null);
  assert.equal(readStore(file).status.error, 'needs-login');
});

test('the plan form refuses a bill day outside 1-31 or a nonsense limit, and keeps a valid one', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify(empty()));
  assert.equal(updateLineSettings({ cycleStartDay: 40, limitBytes: 3e12 }, file).ok, false);
  assert.equal(updateLineSettings({ cycleStartDay: 5, limitBytes: 0 }, file).ok, false);
  assert.deepEqual(readStore(file).line, empty().line, 'a refused change writes nothing');
  const r = updateLineSettings({ cycleStartDay: 12, limitBytes: 2e12 }, file);
  assert.equal(r.ok, true);
  assert.deepEqual(readStore(file).line, { limitBytes: 2e12, cycleStartDay: 12, topUp: null });
});

test('a cycle tracked only from mid-way paces from when tracking began, not from the bill day, and says so', () => {
  let s = recordSample(empty(1, 3300 * GB), { rx: 0, tx: 0, at: at(2026, 11, 4, 12) });
  s = recordSample(s, { rx: 100 * GB, tx: 0, at: at(2026, 11, 5, 12) });
  const v = lineView(s, at(2026, 11, 5, 12));
  assert.equal(v.trackedSince, at(2026, 11, 4, 12));
  assert.equal(v.partial, true, 'Nov 1 to 4 were never seen');
  assert.equal(Math.round(v.avgPerDay / GB), 100, 'one tracked day carrying 100 GB is 100 GB a day');
  assert.equal(Math.round(v.projectedBytes / GB), 100 + 100 * 25.5, 'used so far plus the 25.5 days from Nov 5 noon to Dec 1 at that pace');
});

test('a top-up replaces the limit until it ends, then the normal cycle is back', () => {
  const s = empty(18, 3300 * GB);
  s.line.topUp = { limitBytes: 490 * GB, from: at(2026, 11, 4, 19), until: at(2026, 11, 18, 0) };
  s.router = { since: at(2026, 11, 4, 19), last: { rx: 0, tx: 0, at: at(2026, 11, 6, 19) }, days: { '2026-11-04': { rx: 10 * GB, tx: 0 }, '2026-11-05': { rx: 100 * GB, tx: 20 * GB }, '2026-11-06': { rx: 115 * GB, tx: 0 } } };
  const during = lineView(s, at(2026, 11, 6, 19));
  assert.equal(during.kind, 'top-up');
  assert.equal(during.limitBytes, 490 * GB);
  assert.equal(during.usedBytes, 245 * GB);
  assert.equal(Math.round(during.pct), 50);
  assert.equal(during.cycle.end, at(2026, 11, 18, 0), 'counts down to the top-up end');
  assert.equal(during.nextLimitBytes, 3300 * GB, 'says what comes back after it');
  const after = lineView(s, at(2026, 11, 19, 12));
  assert.equal(after.kind, 'cycle');
  assert.equal(after.limitBytes, 3300 * GB);
  assert.equal(new Date(after.cycle.start).getDate(), 18);
});

test('top-up alerts are their own set, so crossing 50 % of a top-up pings even after the cycle passed 100 %', async () => {
  const file = tmpFile();
  const s = empty(18, 100 * GB);
  s.alerts = ['cycle:2026-10-18:50', 'cycle:2026-10-18:75', 'cycle:2026-10-18:90', 'cycle:2026-10-18:100'];
  s.line.topUp = { limitBytes: 100 * GB, from: at(2026, 11, 4, 19), until: at(2026, 11, 18, 0) };
  s.router = { since: at(2026, 11, 4, 19), last: { rx: 0, tx: 0, at: at(2026, 11, 4, 19) }, days: {} };
  fs.writeFileSync(file, JSON.stringify(s));
  const sent = [];
  await lineTick({ file, now: at(2026, 11, 5, 12), sample: async () => ({ rx: 55 * GB, tx: 0 }), notify: (m) => sent.push(m) });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^Question: home line at 50% of the 100 GB top-up/);
});

test('the plan form sets or clears a top-up, and refuses one already over', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify(empty()));
  const now = at(2026, 11, 4, 19);
  assert.equal(updateLineSettings({ cycleStartDay: 18, limitBytes: 3.3e12, topUp: { limitBytes: 490e9, until: at(2026, 11, 1) } }, file, now).ok, false);
  assert.equal(updateLineSettings({ cycleStartDay: 18, limitBytes: 3.3e12, topUp: { limitBytes: 490e9, until: at(2026, 11, 18, 0) } }, file, now).ok, true);
  assert.deepEqual(readStore(file).line.topUp, { limitBytes: 490e9, from: now, until: at(2026, 11, 18, 0) });
  updateLineSettings({ cycleStartDay: 18, limitBytes: 3.3e12, topUp: null }, file, now);
  assert.equal(readStore(file).line.topUp, null);
});
