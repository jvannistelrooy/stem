/** The main flow over a real connection, in workerd: the program that Cloudflare runs Workers with. */
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SimulatedSensor } from '../tools/simulate-sensor.ts';
import { APP_KEY, appAuth } from './helpers.ts';

const WRANGLER = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));

/** The few fields of the answers that these tests look at. */
interface Answer {
  token: string;
  ingest_url: string;
  name: string;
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

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}

/** One server with its own data, that can be stopped and started again. */
async function setup(t: TestContext, settings: string) {
  const dir = mkdtempSync(join(tmpdir(), 'stem-test-'));
  const port = await freePort();
  let child: ChildProcess;
  let log = '';
  writeFileSync(join(dir, '.env'), settings);

  const start = async () => {
    const args = [WRANGLER, 'dev', '--local', '--test-scheduled', '--show-interactive-dev-session=false'];
    args.push('--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(await freePort()));
    args.push('--persist-to', join(dir, 'state'), '--env-file', join(dir, '.env'));
    const env = { PATH: process.env.PATH ?? '', HOME: dir, CI: '1', WRANGLER_SEND_METRICS: 'false' };
    child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const from = log.length;
    await new Promise<void>((resolve, reject) => {
      const onData = (d: Buffer) => {
        log += d;
        if (log.slice(from).includes('Ready on')) resolve();
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.once('exit', (code) => reject(new Error(`stopped with ${code}: ${log}`)));
    });
  };
  t.after(async () => {
    await stop(child);
    rmSync(dir, { recursive: true, force: true });
  });
  await start();

  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    restart: async () => {
      await stop(child);
      await start();
    },
    /** The log arrives a moment after the answer. */
    waitForLog: async (text: RegExp) => {
      while (!text.test(log)) await new Promise((resolve) => setTimeout(resolve, 20));
      return log;
    },
    call: (path: string, init: RequestInit = {}) => fetch(url + path, { headers: appAuth, ...init }),
  };
}

test('the whole flow from setting up a sensor to removing it', { timeout: 60_000 }, async (t) => {
  const s = await setup(t, `STEM_APP_KEY=${APP_KEY}\n`);
  const json = async (path: string, init?: RequestInit) =>
    (await s.call(path, init)).json() as Promise<Answer>;

  // Set up a sensor and let it report half an hour of measurements.
  const { token, ingest_url } = await json('/api/v1/device-tokens', { method: 'POST', body: '{}' });
  assert.equal(ingest_url, `${s.url}/api/stem`);
  const sensor = new SimulatedSensor({ url: ingest_url, token });
  sensor.advance(30 * 60);
  assert.deepEqual(await sensor.report(), { status: 200, body: { ok: true } });
  const path = `/api/v1/sensors/${sensor.deviceId}`;
  assert.equal((await json('/api/v1/sensors')).sensors[0]?.device_id, sensor.deviceId);
  const renamed = await json(path, { method: 'PATCH', body: '{"display_name":"Monstera"}' });
  assert.equal(renamed.name, 'Monstera');

  // Offer an update as large as the server takes.
  const image = randomBytes(2 * 1024 * 1024);
  const sha256 = createHash('sha256').update(image).digest('hex');
  const sig = 'cd'.repeat(64);
  const upload = `/api/v1/firmware/xiao_c6/2.0.0?${new URLSearchParams({ sha256, sig })}`;
  assert.equal((await s.call(upload, { method: 'PUT', body: new Uint8Array(image) })).status, 200);
  sensor.advance(15 * 60);
  const update = { version: '2.0.0', board: 'xiao_c6', size: image.length, sha256, sig };
  assert.deepEqual(await sensor.report(), { status: 200, body: { ok: true, update } });
  const file = await s.call('/api/stem/firmware/xiao_c6/2.0.0', { headers: { 'x-device-token': token } });
  assert.equal(file.headers.get('content-length'), String(image.length)); // the firmware refuses it without
  assert.equal(Buffer.from(await file.arrayBuffer()).equals(image), true);

  // Everything is still there after a restart.
  await s.restart();
  assert.equal((await json(`${path}/history`)).readings.length, 4);
  assert.equal((await json(path)).name, 'Monstera');

  // The work of every 10 minutes, access, and removing the sensor with all its data.
  assert.equal((await s.call('/__scheduled')).status, 200);
  assert.equal((await s.call('/api/v1/sensors', { headers: {} })).status, 401);
  assert.equal((await s.call(path, { method: 'DELETE' })).status, 200);
  assert.equal((await s.call(`${path}/history`)).status, 404);
  assert.equal((await sensor.report()).status, 401);

  const log = await s.waitForLog(/"method":"DELETE"/);
  for (const secret of [token, APP_KEY]) assert.equal(log.includes(secret), false);
});

test('starts with a push key', { timeout: 30_000 }, async (t) => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().replaceAll('\n', '\\n');
  const settings = `STEM_APP_KEY=${APP_KEY}\nAPNS_KEY=${pem}\nAPNS_KEY_ID=A\nAPNS_TEAM_ID=B\nAPNS_TOPIC=c\n`;
  const s = await setup(t, settings);
  const info = (await (await s.call('/api/v1/info')).json()) as { push_configured: boolean };
  assert.equal(info.push_configured, true);
});

test('a wrong setting gives a clear line in the log and tells callers nothing', {
  timeout: 30_000,
}, async (t) => {
  const s = await setup(t, 'STEM_APP_KEY=short\n');
  const answer = await s.call('/healthz');
  assert.deepEqual([answer.status, await answer.json()], [500, { error: 'internal error' }]);
  await s.waitForLog(/STEM_APP_KEY must be set/);
});
