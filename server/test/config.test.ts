import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { APP_KEY } from './helpers.ts';

const base = { STEM_APP_KEY: APP_KEY };
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const apns = { APNS_KEY_ID: 'A', APNS_TEAM_ID: 'B', APNS_TOPIC: 'c' };

test('needs only the app key', () => {
  assert.deepEqual(loadConfig(base), {
    appKey: APP_KEY,
    staleAfterMin: 390,
    retentionDays: 400,
    rateLimitPerMin: 120,
    apns: null,
  });
});

test('reads a push key that is on one line', () => {
  const c = loadConfig({ ...base, ...apns, APNS_KEY: pem.replaceAll('\n', '\\n') });
  assert.deepEqual(c.apns, { keyPem: pem, keyId: 'A', teamId: 'B', topic: 'c' });
});

const bad: [string, Record<string, unknown>, RegExp][] = [
  ['a missing app key', {}, /STEM_APP_KEY/],
  ['a short app key', { STEM_APP_KEY: 'secret' }, /STEM_APP_KEY/],
  ['a number that is not one', { ...base, STEM_STALE_MIN: '6h' }, /STEM_STALE_MIN/],
  ['half a push configuration', { ...base, APNS_KEY_ID: 'ABC' }, /APNS_TEAM_ID/],
  ['a push key that is not a key', { ...base, ...apns, APNS_KEY: 'x' }, /APNS_KEY is not/],
];
for (const [what, env, message] of bad) {
  test(`stops on ${what}`, () => {
    assert.throws(() => loadConfig(env), message);
  });
}

test('names every problem at once, without printing secrets', () => {
  assert.throws(
    () => loadConfig({ STEM_RATE_LIMIT: 'x', STEM_APP_KEY: 'hunter2' }),
    (e: Error) =>
      /STEM_RATE_LIMIT/.test(e.message) && /STEM_APP_KEY/.test(e.message) && !/hunter2/.test(e.message),
  );
});
