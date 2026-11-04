import test from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, DEFAULT_ROUTER_KEYCHAIN } from '../src/core/config.js';

test('no router in the config leaves home-line tracking off', () => {
  assert.equal(parseConfig({}).router, null);
});

test('a router is an http(s) origin, with the Keychain item defaulted', () => {
  const c = parseConfig({ router: { host: 'http://router.lan/' } });
  assert.deepEqual(c.router, { host: 'http://router.lan', keychainService: DEFAULT_ROUTER_KEYCHAIN });
  assert.deepEqual(c.errors, []);
});

test('a router address with a path, a scheme other than http, or an odd Keychain name is refused and reported', () => {
  for (const router of [{ host: 'http://router.lan/cgi-bin' }, { host: 'file:///etc/passwd' }, { host: 'router.lan' }, { host: 'http://router.lan', keychainService: 'bad name;rm' }]) {
    const c = parseConfig({ router });
    assert.equal(c.router, null, JSON.stringify(router));
    assert.equal(c.errors.length, 1);
  }
});
