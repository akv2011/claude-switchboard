/**
 * Reads a home router's internet-side byte counters through LuCI's ubus JSON-RPC (OpenWrt-based routers,
 * including many sold by ISPs).
 *
 * Two traits shape it. Some ISP builds refuse a script's login unless the request looks like the browser's form
 * post, so it sends the browser's headers. Many allow one admin session at a time, and a session left open blocks
 * every later login, the owner's included, until it expires; so every reading logs in, reads, and always logs out.
 * The login is a macOS Keychain item (account = username), never a file:
 *   security add-generic-password -a <user> -s claude-switchboard-router -w
 */
import { execFileSync } from 'node:child_process';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const browserHeaders = (host) => ({
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-GB,en;q=0.9',
  'Cache-Control': 'max-age=0',
  'Upgrade-Insecure-Requests': '1',
  Origin: host,
  Referer: `${host}/cgi-bin/luci/`,
});

export function keychainLogin(service) {
  const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });
  const user = out.match(/"acct"<blob>="([^"]*)"/)?.[1] ?? 'admin';
  const password = execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], { encoding: 'utf8', timeout: 10_000 }).trim();
  return { user, password };
}

const timed = (ms) => AbortSignal.timeout(ms);

/** The internet device's cumulative { rx, tx } bytes. Throws Error('router-busy' | 'login-failed' | 'unreachable' | ...). */
export async function readRouterCounters({ host, login, fetchImpl = fetch }) {
  const headers = browserHeaders(host);
  let cookie = '';
  try {
    await fetchImpl(`${host}/cgi-bin/luci/`, { headers, signal: timed(10_000) });
    const res = await fetchImpl(`${host}/cgi-bin/luci/`, {
      method: 'POST', redirect: 'manual', signal: timed(10_000),
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ luci_username: login.user, luci_password: login.password }),
    });
    cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).find((c) => c.startsWith('sysauth')) ?? '';
    if (!cookie) throw new Error(res.status === 404 ? 'router-busy' : 'login-failed');
  } catch (err) {
    if (/router-busy|login-failed/.test(err.message)) throw err;
    throw new Error('unreachable');
  }
  const sid = cookie.split('=')[1];
  const ubus = async (object, method, args = {}) => {
    const r = await fetchImpl(`${host}/ubus/`, {
      method: 'POST', signal: timed(10_000),
      headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'call', params: [sid, object, method, args] }),
    });
    const [code, data] = (await r.json()).result ?? [];
    if (code !== 0) throw new Error(`ubus ${object}.${method} failed (${code})`);
    return data;
  };
  try {
    const { interface: ifaces = [] } = await ubus('network.interface', 'dump');
    const wan = ifaces.find((i) => i.up && i.route?.some((r) => r.target === '0.0.0.0' && r.mask === 0))
      ?? ifaces.find((i) => i.up && /^wan/.test(i.interface));
    const device = wan?.l3_device ?? wan?.device;
    if (!device) throw new Error('no internet interface');
    const stats = (await ubus('luci-rpc', 'getNetworkDevices'))?.[device]?.stats;
    if (!Number.isFinite(stats?.rx_bytes)) throw new Error(`no counters for ${device}`);
    return { rx: stats.rx_bytes, tx: stats.tx_bytes, device };
  } finally {
    await fetchImpl(`${host}/cgi-bin/luci/admin/logout`, { headers: { ...headers, Cookie: cookie }, redirect: 'manual', signal: timed(10_000) }).catch(() => {});
  }
}
