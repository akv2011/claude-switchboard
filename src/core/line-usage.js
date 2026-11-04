/**
 * Home internet line usage against the ISP's monthly data limit.
 *
 * The router's internet-side counters are the source of truth: they see every device in the house and are what
 * the ISP bills. Each machine's own counters include copies between the machines, which never touch the line, so
 * they cannot stand in for it. A line that passes its limit is usually throttled without warning; this exists to
 * warn before that happens.
 *
 * Store (~/.claude-switchboard/line-usage.json):
 *   { line: { limitBytes, cycleStartDay }, router: { last: { rx, tx, at } | null, days: { "YYYY-MM-DD": { rx, tx } } },
 *     alerts: ["<cycle start day>:<pct>"], status: { ok | error, at } }
 * A sample is the router's cumulative counters; a smaller value than last time means the router rebooted and its
 * counters restarted, so the new value itself is what was used since.
 */
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './paths.js';

export const LINE_FILE = () => path.join(stateDir(), 'line-usage.json');
export const SAMPLE_EVERY_MS = 5 * 60_000;
export const THRESHOLDS = [50, 75, 90, 100];
const DAY_MS = 86_400_000;
const DEFAULTS = { limitBytes: 1e12, cycleStartDay: 1 };

const pad = (n) => String(n).padStart(2, '0');
export const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

export function emptyStore() {
  return { line: { ...DEFAULTS }, router: { last: null, days: {} }, alerts: [], status: null };
}

export function readStore(file = LINE_FILE()) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  const base = emptyStore();
  return { ...base, ...raw, line: { ...base.line, ...raw.line }, router: { ...base.router, ...raw.router } };
}

export function writeStore(store, file = LINE_FILE()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store));
  fs.renameSync(tmp, file);
}

/** Add one counter reading. Pure: returns a new store. */
export function recordSample(store, { rx, tx, at }) {
  const last = store.router.last;
  const days = { ...store.router.days };
  if (last) {
    const drx = rx >= last.rx ? rx - last.rx : rx;
    const dtx = tx >= last.tx ? tx - last.tx : tx;
    const key = dayKey(at);
    const day = days[key] ?? { rx: 0, tx: 0 };
    days[key] = { rx: day.rx + drx, tx: day.tx + dtx };
  }
  return { ...store, router: { last: { rx, tx, at }, days, since: store.router.since ?? at } };
}

/** The billing cycle holding `now`: from the bill day to the same day next month, clamped to short months. */
export function cycleBounds(startDay, now) {
  const at = (y, m) => { const last = new Date(y, m + 1, 0).getDate(); return new Date(y, m, Math.min(startDay, last)).getTime(); };
  const d = new Date(now);
  let y = d.getFullYear(), m = d.getMonth();
  if (now < at(y, m)) { m -= 1; if (m < 0) { m = 11; y -= 1; } }
  const ny = m === 11 ? y + 1 : y, nm = (m + 1) % 12;
  return { start: at(y, m), end: at(ny, nm) };
}

/**
 * The period being measured: a bought top-up while it lasts (ISPs sell one after the monthly limit runs out, valid
 * until the next bill day), else the billing cycle.
 */
export function activePeriod(line, now) {
  const t = line.topUp;
  if (t && now >= t.from && now < t.until) return { kind: 'top-up', start: t.from, end: t.until, limitBytes: t.limitBytes };
  return { kind: 'cycle', ...cycleBounds(line.cycleStartDay, now), limitBytes: line.limitBytes };
}

/** Everything the window shows, from the store and a clock. */
export function lineView(store, now = Date.now()) {
  const { cycleStartDay } = store.line;
  const { kind, start, end, limitBytes } = activePeriod(store.line, now);
  let rx = 0, tx = 0;
  for (const [key, v] of Object.entries(store.router.days)) {
    if (key >= dayKey(start) && key < dayKey(end)) { rx += v.rx; tx += v.tx; }
  }
  const usedBytes = rx + tx;
  // Days before the first reading were never seen, so the pace counts only from then: tracking that starts mid-cycle
  // would otherwise spread a few hours of use over the whole cycle and project far too low.
  const since = store.router.since ?? null;
  const trackedFrom = since && since > start ? since : start;
  const rate = usedBytes / Math.max((now - trackedFrom) / DAY_MS, 1 / 24);
  const days = [];
  for (let t = now - 30 * DAY_MS; dayKey(t) <= dayKey(now); t += DAY_MS) {
    const v = store.router.days[dayKey(t)] ?? { rx: 0, tx: 0 };
    days.push({ date: dayKey(t), rx: v.rx, tx: v.tx });
  }
  return {
    kind, limitBytes, cycleStartDay, cycle: { start, end },
    nextLimitBytes: kind === 'top-up' ? store.line.limitBytes : null,
    topUp: store.line.topUp ?? null,
    usedBytes, rxBytes: rx, txBytes: tx,
    pct: limitBytes ? (usedBytes / limitBytes) * 100 : 0,
    avgPerDay: rate,
    projectedBytes: usedBytes + rate * Math.max(0, (end - now) / DAY_MS),
    trackedSince: since,
    partial: Boolean(since && since > start),
    daysLeft: Math.max(0, (end - now) / DAY_MS),
    days,
    lastSampleAt: store.router.last?.at ?? null,
    status: store.status,
  };
}

/**
 * The window's plan form: bill day 1-31, the cycle's limit in bytes, and an optional top-up
 * ({ limitBytes, until }, counted from now; null clears it).
 */
export function updateLineSettings({ cycleStartDay, limitBytes, topUp }, file = LINE_FILE(), now = Date.now()) {
  const day = Number(cycleStartDay), limit = Number(limitBytes);
  if (!Number.isInteger(day) || day < 1 || day > 31) return { ok: false, error: 'The bill day must be a whole number from 1 to 31.' };
  if (!Number.isFinite(limit) || limit < 1e9 || limit > 1e15) return { ok: false, error: 'The limit must be between 1 GB and 1000 TB.' };
  const store = readStore(file);
  let next = null;
  if (topUp) {
    const bytes = Number(topUp.limitBytes), until = Number(topUp.until);
    if (!Number.isFinite(bytes) || bytes < 1e9 || bytes > 1e15) return { ok: false, error: 'The top-up must be between 1 GB and 1000 TB.' };
    if (!Number.isFinite(until) || until <= now) return { ok: false, error: 'The top-up must end after now.' };
    const kept = store.line.topUp && store.line.topUp.until > now ? store.line.topUp.from : now;
    next = { limitBytes: bytes, from: kept, until };
  }
  store.line = { ...store.line, cycleStartDay: day, limitBytes: limit, topUp: next };
  writeStore(store, file);
  return { ok: true, ...lineView(store, now) };
}

const size = (b) => (b >= 1e12 ? `${(b / 1e12).toFixed(2)} TB` : `${Math.round(b / 1e9)} GB`);

function alertsDue(view, sent) {
  const periodKey = `${view.kind}:${dayKey(view.cycle.start)}`;
  const what = view.kind === 'top-up' ? `the ${size(view.limitBytes)} top-up` : size(view.limitBytes);
  return THRESHOLDS.filter((p) => view.pct >= p && !sent.includes(`${periodKey}:${p}`)).map((p) => ({
    key: `${periodKey}:${p}`,
    message: p >= 100
      ? `Error: home line used all of ${what} (${size(view.usedBytes)}); expect a throttle`
      : `Question: home line at ${p}% of ${what} (${size(view.usedBytes)}); slow the big jobs?`,
  }));
}

/**
 * One recorder tick: read the router at most every SAMPLE_EVERY_MS, save, ping each threshold once per cycle.
 * `sample` returns the router's cumulative { rx, tx } bytes or throws.
 */
export async function lineTick({ file = LINE_FILE(), now = Date.now(), sample, notify }) {
  let store = readStore(file);
  const last = store.router.last?.at ?? store.status?.at;
  if (last && now - last < SAMPLE_EVERY_MS) return { skipped: true };
  try {
    const { rx, tx } = await sample();
    store = recordSample(store, { rx, tx, at: now });
    store.status = { ok: true, at: now };
  } catch (err) {
    store.status = { error: err.message, at: now };
    writeStore(store, file);
    return { error: err.message };
  }
  const due = alertsDue(lineView(store, now), store.alerts ?? []);
  for (const a of due) {
    try { notify(a.message); store.alerts = [...(store.alerts ?? []), a.key].slice(-50); } catch { /* retried next tick */ }
  }
  writeStore(store, file);
  return { sampled: true, alerts: due.length };
}
