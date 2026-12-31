import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SimulatedSensor } from '../tools/simulate-sensor.ts';
import { APP_KEY, appAuth, tempDir } from './helpers.ts';

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));

/** The few fields of the answers that these tests look at. */
interface Body {
  token: string;
  ingest_url: string;
  cert_pem: string;
  sensors: { device_id: string }[];
  readings: unknown[];
}

async function freePort(): Promise<number> {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as { port: number };
  s.close();
  await once(s, 'close');
  return port;
}

async function start(
  t: TestContext,
  env: Record<string, string>,
): Promise<{ child: ChildProcess; log: () => string }> {
  const child = spawn(process.execPath, [MAIN], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let log = '';
  await new Promise<void>((resolve, reject) => {
    const onData = (d: Buffer) => {
      log += d;
      if (log.includes('"ready"')) resolve();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => reject(new Error(`stopped with ${code}: ${log}`)));
  });
  return { child, log: () => log };
}

async function stop(child: ChildProcess): Promise<number | null> {
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  return (await exited)[0];
}

function call(
  url: string,
  ca: string,
  method = 'GET',
  body?: object,
): Promise<{ status: number; body: Body }> {
  return new Promise((resolve, reject) => {
    const headers = { ...appAuth, ...(body ? { 'content-type': 'application/json' } : {}) };
    const req = request(url, { ca, method, headers }, (res) => {
      let text = '';
      res.on('data', (d) => {
        text += d;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

test('a sensor reports over HTTPS, the app reads it back, also after a restart', async (t) => {
  const dataDir = tempDir(t);
  const publicUrl = `https://127.0.0.1:${await freePort()}`;
  const env = { STEM_PUBLIC_URL: publicUrl, STEM_TLS: 'own', STEM_DATA_DIR: dataDir, STEM_APP_KEY: APP_KEY };
  const first = await start(t, env);
  const ca = readFileSync(join(dataDir, 'tls_cert.pem'), 'utf8');

  const { token, ingest_url, cert_pem } = (await call(`${publicUrl}/api/v1/device-tokens`, ca, 'POST', {}))
    .body;
  assert.equal(cert_pem, ca);
  const sensor = new SimulatedSensor({ url: ingest_url, token, caPem: cert_pem });
  sensor.moisturePct = 55;
  sensor.advance(30 * 60);
  assert.deepEqual(await sensor.report(), { status: 200, body: { ok: true } });

  const list = await call(`${publicUrl}/api/v1/sensors`, ca);
  assert.equal(list.body.sensors[0]?.device_id, sensor.deviceId);
  assert.equal(await stop(first.child), 0);
  assert.equal(first.log().includes(token), false);
  assert.equal(first.log().includes(APP_KEY), false);

  await start(t, env);
  const history = await call(`${publicUrl}/api/v1/sensors/${sensor.deviceId}/history`, ca);
  assert.equal(history.body.readings.length, 3);
  assert.equal(readFileSync(join(dataDir, 'tls_cert.pem'), 'utf8'), ca);
});

test('its own certificate has what the sensor checks', async (t) => {
  const dataDir = tempDir(t);
  const port = await freePort();
  const env = { STEM_PUBLIC_URL: `https://127.0.0.1:${port}`, STEM_TLS: 'own', STEM_DATA_DIR: dataDir };
  const { child } = await start(t, env);
  await stop(child);
  const pem = readFileSync(join(dataDir, 'tls_cert.pem'), 'utf8');
  const cert = new X509Certificate(pem);
  assert.equal(cert.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(cert.ca, true);
  assert.equal(cert.verify(cert.publicKey), true);
  assert.equal(pem.length < 2000, true); // CERT_MAX in the firmware

  const moved = { ...env, STEM_PUBLIC_URL: `https://127.0.0.2:${port}` };
  await assert.rejects(start(t, moved), /made for another address/);
});

test('stops with a clear message when the configuration is wrong', async (t) => {
  await assert.rejects(start(t, {}), /stopped with 1: .*STEM_PUBLIC_URL/s);
});
