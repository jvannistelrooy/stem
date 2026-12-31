import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { ApnsPusher, type Notification } from '../src/push.ts';
import { Store } from '../src/store.ts';
import { tempDir } from './helpers.ts';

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
const PHONE = 'ab'.repeat(32);

/** A stand-in for Apple's push service that gives the listed answers one by one. */
async function fakeApple(t: TestContext, answers: [number, string?][]) {
  const requests: { headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer();
  server.on('stream', (stream, headers) => {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      body += d;
    });
    stream.on('end', () => {
      requests.push({ headers, body });
      const [status, reason] = answers.shift() ?? [200];
      stream.respond({ ':status': status });
      stream.end(reason ? JSON.stringify({ reason }) : '');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const store = new Store(join(tempDir(t), 'server.db'));
  t.after(() => store.close());
  store.addPhone(PHONE, false, 0);
  const warnings: string[] = [];
  const pusher = new ApnsPusher(apns, store, {
    origin: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    retryDelaysMs: [1, 1],
    warn: (m) => void warnings.push(m),
  });
  return { requests, store, pusher, warnings, server };
}

test('sends a signed notification that the app understands', async (t) => {
  const f = await fakeApple(t, [[200]]);
  await f.pusher.send(alert);
  assert.equal(f.requests.length, 1);
  const { headers, body } = f.requests[0] as (typeof f.requests)[0];
  assert.equal(headers[':path'], `/3/device/${PHONE}`);
  assert.equal(headers['apns-topic'], 'nl.hardwire.stem');
  assert.deepEqual(JSON.parse(body), {
    aps: {
      alert: { title: 'Monstera needs water', body: 'Dry.' },
      sound: 'default',
      'thread-id': 'a1b2c3d4e5f6',
    },
    device_id: 'a1b2c3d4e5f6',
    kind: 'needs_water',
  });
  const [head, claims, signature] = String(headers.authorization).replace('bearer ', '').split('.') as [
    string,
    string,
    string,
  ];
  const decode = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString());
  assert.deepEqual(decode(head), { alg: 'ES256', kid: 'KEY1234567' });
  assert.equal(decode(claims).iss, 'TEAM123456');
  const key = { key: publicKey, dsaEncoding: 'ieee-p1363' } as const;
  assert.equal(
    verify('sha256', Buffer.from(`${head}.${claims}`), key, Buffer.from(signature, 'base64url')),
    true,
  );
});

test('forgets a phone that Apple no longer knows', async (t) => {
  for (const answer of [
    [410, 'Unregistered'],
    [400, 'BadDeviceToken'],
  ] as [number, string][]) {
    const f = await fakeApple(t, [answer]);
    await f.pusher.send(alert);
    assert.deepEqual([f.store.phones(), f.requests.length], [[], 1]);
  }
});

test('tries again when Apple is busy, and gives up after the last try', async (t) => {
  const ok = await fakeApple(t, [[503], [200]]);
  await ok.pusher.send(alert);
  assert.deepEqual([ok.requests.length, ok.warnings.length], [2, 0]);
  const down = await fakeApple(t, [[503], [503], [503]]);
  await down.pusher.send(alert);
  assert.deepEqual([down.requests.length, down.warnings.length, down.store.phones().length], [3, 1, 1]);
});

test('does not repeat a request that Apple refuses', async (t) => {
  const f = await fakeApple(t, [[403, 'InvalidProviderToken']]);
  await f.pusher.send(alert);
  assert.equal(f.requests.length, 1);
  assert.match(f.warnings[0] ?? '', /InvalidProviderToken/);
});

test('survives an unreachable push service', async (t) => {
  const f = await fakeApple(t, []);
  await new Promise((resolve) => f.server.close(resolve));
  await f.pusher.send(alert);
  assert.deepEqual([f.warnings.length, f.store.phones().length], [1, 1]);
});
