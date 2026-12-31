import assert from 'node:assert/strict';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadAppKey, loadConfig } from '../src/config.ts';
import { pairingLink } from '../src/pairing.ts';
import { tempDir } from './helpers.ts';

const base = { STEM_PUBLIC_URL: 'https://stem.example.com/' };

test('needs only the public address', () => {
  const c = loadConfig(base);
  assert.deepEqual(
    [c.publicUrl, c.port, c.tls, c.staleAfterMin, c.retentionDays, c.apns],
    ['https://stem.example.com', 8080, 'proxy', 390, 400, null],
  );
});

test('with its own certificate it listens on the port in the address', () => {
  const c = loadConfig({ STEM_PUBLIC_URL: 'https://192.168.1.10:8443', STEM_TLS: 'own' });
  assert.deepEqual([c.port, c.tls], [8443, 'own']);
});

const bad: [string, Record<string, string>, RegExp][] = [
  ['a missing address', {}, /STEM_PUBLIC_URL/],
  ['an unencrypted address', { STEM_PUBLIC_URL: 'http://stem.example.com' }, /https/],
  ['a path in the address', { STEM_PUBLIC_URL: 'https://example.com/stem' }, /path/],
  [
    'an IP address without its own certificate',
    { STEM_PUBLIC_URL: 'https://192.168.1.10:8443' },
    /STEM_TLS=own/,
  ],
  ['an unknown TLS mode', { ...base, STEM_TLS: 'off' }, /STEM_TLS/],
  ['a port that is no number', { ...base, PORT: '80a' }, /PORT/],
  ['a short app key', { ...base, STEM_APP_KEY: 'secret' }, /STEM_APP_KEY/],
  ['half a push configuration', { ...base, APNS_KEY_ID: 'ABC' }, /APNS_TEAM_ID/],
  [
    'a push key file that is missing',
    { ...base, APNS_KEY_ID: 'A', APNS_TEAM_ID: 'B', APNS_TOPIC: 'c', APNS_KEY_PATH: '/nope.p8' },
    /APNS_KEY_PATH/,
  ],
];
for (const [what, env, message] of bad) {
  test(`stops on ${what}`, () => {
    assert.throws(() => loadConfig(env), message);
  });
}

test('names every problem at once, without printing secrets', () => {
  assert.throws(
    () => loadConfig({ PORT: 'x', STEM_APP_KEY: 'hunter2' }),
    (e: Error) => /PORT/.test(e.message) && /STEM_PUBLIC_URL/.test(e.message) && !/hunter2/.test(e.message),
  );
});

test('makes an app key once and keeps it private', (t) => {
  const dir = tempDir(t);
  const key = loadAppKey(dir, null, { create: true });
  assert.equal(key.length >= 32, true);
  assert.equal(loadAppKey(dir, null), key);
  assert.equal(statSync(join(dir, 'app_key')).mode & 0o77, 0);
  assert.equal(loadAppKey(dir, 'from-the-environment-instead'), 'from-the-environment-instead');
  writeFileSync(join(dir, 'app_key'), '');
  assert.throws(() => loadAppKey(dir, null), /app_key/);
});

test('the pairing link has the form the app reads', () => {
  assert.equal(
    pairingLink('https://192.168.1.10:8443', 'k/y', 'ab'),
    'stem://pair?server=https%3A%2F%2F192.168.1.10%3A8443&key=k%2Fy&fp=ab',
  );
  assert.equal(pairingLink('https://a.nl', 'k', null), 'stem://pair?server=https%3A%2F%2Fa.nl&key=k');
});
