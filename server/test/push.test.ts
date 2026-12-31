import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { test } from 'node:test';
import { ApnsPusher, type Notification } from '../src/push.ts';
import type { Phone } from '../src/store.ts';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const apns = {
  keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  keyId: 'KEY1234567',
  teamId: 'TEAM123456',
  topic: 'nl.hardwire.stem',
};
const alert: Notification = {
  deviceId: 'a1b2c3d4e5f6',
  kind: 'needs_water',
  title: 'Monstera needs water',
  body: 'Dry.',
};
const PHONE: Phone = { apnsToken: 'ab'.repeat(32), sandbox: false };

/** Apple's push service gives these answers one by one; 'down' means that it can't be reached. */
function withApple(answers: ([number, string?] | 'down')[], phone = PHONE) {
  let phones = [phone];
  const requests: { url: string; headers: Headers; body: unknown }[] = [];
  const warnings: string[] = [];
  const store = {
    phones: () => phones,
    deletePhone: (token: string) => {
      phones = phones.filter((p) => p.apnsToken !== token);
    },
  };
  const pusher = new ApnsPusher(apns, store, {
    retryDelaysMs: [1, 1],
    warn: (m) => void warnings.push(m),
    fetch: async (url, init) => {
      requests.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
      const answer = answers.shift() ?? [200];
      if (answer === 'down') throw new Error('no connection');
      const [status, reason] = answer;
      return new Response(reason ? JSON.stringify({ reason }) : null, { status });
    },
  });
  return { pusher, requests, warnings, phones: () => phones };
}

test('sends a signed notification that the app understands', async () => {
  const f = withApple([[200]]);
  await f.pusher.send(alert);
  const [request] = f.requests;
  assert.equal(request?.url, `https://api.push.apple.com/3/device/${PHONE.apnsToken}`);
  assert.equal(request?.headers.get('apns-topic'), 'nl.hardwire.stem');
  assert.deepEqual(request?.body, {
    aps: {
      alert: { title: 'Monstera needs water', body: 'Dry.' },
      sound: 'default',
      'thread-id': 'a1b2c3d4e5f6',
    },
    device_id: 'a1b2c3d4e5f6',
    kind: 'needs_water',
  });
  const jwt = request?.headers.get('authorization')?.replace('bearer ', '') ?? '';
  const [head, claims, signature] = jwt.split('.') as [string, string, string];
  const decode = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString());
  assert.deepEqual(decode(head), { alg: 'ES256', kid: 'KEY1234567' });
  assert.equal(decode(claims).iss, 'TEAM123456');
  const key = { key: publicKey, dsaEncoding: 'ieee-p1363' } as const;
  assert.equal(
    verify('sha256', Buffer.from(`${head}.${claims}`), key, Buffer.from(signature, 'base64url')),
    true,
  );
});

test('uses the test service for an app that was built in Xcode', async () => {
  const f = withApple([[200]], { ...PHONE, sandbox: true });
  await f.pusher.send(alert);
  assert.match(f.requests[0]?.url ?? '', /^https:\/\/api\.sandbox\.push\.apple\.com\//);
});

test('forgets a phone that Apple no longer knows', async () => {
  for (const answer of [
    [410, 'Unregistered'],
    [400, 'BadDeviceToken'],
  ] as [number, string][]) {
    const f = withApple([answer]);
    await f.pusher.send(alert);
    assert.deepEqual([f.phones(), f.requests.length], [[], 1]);
  }
});

test('tries again when Apple is busy or unreachable, and gives up after the last try', async () => {
  const ok = withApple([[503], 'down', [200]]);
  await ok.pusher.send(alert);
  assert.deepEqual([ok.requests.length, ok.warnings.length], [3, 0]);
  const down = withApple(['down', 'down', 'down']);
  await down.pusher.send(alert);
  assert.deepEqual([down.requests.length, down.warnings.length, down.phones().length], [3, 1, 1]);
});

test('does not repeat a request that Apple refuses', async () => {
  const f = withApple([[403, 'InvalidProviderToken']]);
  await f.pusher.send(alert);
  assert.equal(f.requests.length, 1);
  assert.match(f.warnings[0] ?? '', /InvalidProviderToken/);
});
