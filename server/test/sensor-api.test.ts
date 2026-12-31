import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { appAuth, DEVICE, fixture, MINUTE, NOW, setup } from './helpers.ts';

const HISTORY = `/api/v1/sensors/${DEVICE}/history?hours=168`;

test('rejects a report without a token or with an unknown token', async (t) => {
  const s = await setup(t);
  assert.equal((await s.report('', fixture('1.9.1'))).status, 401);
  assert.equal((await s.report('unknown', fixture('1.9.1'))).status, 401);
  assert.deepEqual((await s.get('/api/v1/sensors')).body.sensors, []);
});

test('the app key is not accepted as a sensor token', async (t) => {
  const s = await setup(t);
  const r = await s.app.inject({
    method: 'POST',
    url: '/api/stem',
    headers: appAuth,
    payload: fixture('1.9.1'),
  });
  assert.equal(r.statusCode, 401);
});

test('accepts the token as Bearer too', async (t) => {
  const s = await setup(t);
  const headers = { authorization: `Bearer ${await s.newToken()}` };
  const r = await s.app.inject({ method: 'POST', url: '/api/stem', headers, payload: fixture('1.9.1') });
  assert.equal(r.statusCode, 200);
});

for (const version of ['1.0.0', '1.9.1'] as const) {
  test(`stores a firmware ${version} report with its history`, async (t) => {
    const s = await setup(t);
    const r = await s.report(await s.newToken(), fixture(version));
    assert.deepEqual([r.status, r.body], [200, { ok: true }]);
    assert.equal(r.headers['content-length'], '11'); // the firmware needs the length to read the reply
    const { body } = await s.get(HISTORY);
    assert.deepEqual(body.readings, [
      { t: NOW / 1000 - 2700, moisture_pct: 33, raw_mv: 1752 },
      { t: NOW / 1000 - 1800, moisture_pct: 31, raw_mv: 1779 },
      { t: NOW / 1000 - 900, moisture_pct: 29, raw_mv: 1805 },
      { t: NOW / 1000, moisture_pct: 27, raw_mv: 1834 },
    ]);
    assert.deepEqual(body.reports, [
      { t: NOW / 1000, trigger: 'dry', battery_v: 3.91, battery_pct: 79, rssi: -63, charging: false },
    ]);
  });
}

test('stores the current value when a report has no history, unless it is invalid', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  await s.report(token, { device_id: DEVICE, moisture_pct: 40, raw_mv: 1500, reading_valid: false });
  assert.deepEqual((await s.get(HISTORY)).body.readings, []);
  await s.report(token, { device_id: DEVICE, moisture_pct: 40, raw_mv: 1500 });
  assert.equal((await s.get(HISTORY)).body.readings.length, 1);
});

test('refuses a token that belongs to another sensor', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  await s.report(token, fixture('1.9.1'));
  const r = await s.report(token, { ...fixture('1.9.1'), device_id: 'ffffffffffff' });
  assert.equal(r.status, 403);
  assert.equal((await s.get('/api/v1/sensors')).body.sensors.length, 1);
});

test('a new token for a sensor replaces its old one', async (t) => {
  const s = await setup(t);
  const [first, second] = [await s.newToken(), await s.newToken()];
  await s.report(first, { ...fixture('1.9.1'), seq: 1 });
  await s.report(second, { ...fixture('1.9.1'), seq: 2 });
  assert.equal((await s.report(first, { ...fixture('1.9.1'), seq: 3 })).status, 401);
  assert.equal((await s.report(second, { ...fixture('1.9.1'), seq: 4 })).status, 200);
});

test('an unused token stops working after 7 days', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  s.clock.now += 7 * 24 * 60 * MINUTE + 1;
  assert.equal((await s.report(token, fixture('1.9.1'))).status, 401);
});

test('the same message twice is stored and alerted once', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  await s.report(token, fixture('1.9.1'));
  s.clock.now += 5 * MINUTE;
  assert.equal((await s.report(token, fixture('1.9.1'))).status, 200);
  const { body } = await s.get(HISTORY);
  assert.deepEqual([body.readings.length, body.reports.length, s.sent.length], [4, 1, 1]);
});

test('history that is sent again after a lost reply is stored once, also when the sensor clock drifts', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  await s.report(token, fixture('1.9.1'));
  // 8 h later by the sensor's clock, which runs 5 % slow: 8 h 24 min by ours
  const later = 8 * 3600;
  s.clock.now += later * 1050;
  await s.report(token, {
    ...fixture('1.9.1'),
    seq: 43,
    uptime_s: 931220 + later,
    history: [
      [later + 2700, 33, 1752],
      [later + 1800, 31, 1779],
      [later + 900, 29, 1805],
      [later, 27, 1834],
      [0, 25, 1850],
    ],
  });
  const { body } = await s.get(HISTORY);
  assert.deepEqual(
    body.readings.map((r: { moisture_pct: number }) => r.moisture_pct),
    [33, 31, 29, 27, 25],
  );
});

test('keeps readings that are one minute apart', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  for (let i = 0; i < 3; i++) {
    await s.report(token, {
      ...fixture('1.9.1'),
      seq: i,
      uptime_s: 1000 + i * 60,
      history: [[0, 50 + i, 1200]],
    });
    s.clock.now += MINUTE;
  }
  assert.equal((await s.get(HISTORY)).body.readings.length, 3);
});

test('stores a full day of readings from one report', async (t) => {
  const s = await setup(t);
  const history = Array.from({ length: 96 }, (_, i) => [900 * (95 - i), 40, 1700]);
  await s.report(await s.newToken(), { ...fixture('1.9.1'), history });
  assert.equal((await s.get(HISTORY)).body.readings.length, 96);
});

test('rejects malformed, invalid and oversized reports and stores nothing', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  assert.equal((await s.report(token, '{"device_id":')).status, 400);
  assert.equal((await s.report(token, '')).status, 400);
  const invalid = await s.report(token, { ...fixture('1.9.1'), moisture_pct: 400 });
  assert.deepEqual(
    [invalid.status, invalid.body],
    [400, { error: 'moisture_pct must be a whole number from 0 to 100' }],
  );
  assert.equal((await s.report(token, { ...fixture('1.9.1'), extra: 'x'.repeat(20_000) })).status, 413);
  assert.deepEqual((await s.get('/api/v1/sensors')).body.sensors, []);
});

test('sends one notification each time a plant starts to need water', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  const dry = fixture('1.9.1');
  await s.report(token, { ...dry, seq: 1 });
  await s.report(token, { ...dry, seq: 2 });
  await s.report(token, { ...dry, seq: 3, needs_water: false, moisture_pct: 70 });
  await s.report(token, { ...dry, seq: 4 });
  const alert = {
    deviceId: DEVICE,
    kind: 'needs_water',
    title: 'Monstera living room needs water',
    body: 'Soil moisture is 27 %.',
  };
  assert.deepEqual(s.sent, [alert, alert]);
});

// ---------------------------------------------------------------- firmware updates

function putFirmware(dataDir: string, board: string, version: string, image: string, meta: object = {}) {
  mkdirSync(join(dataDir, 'firmware'), { recursive: true });
  const offer = {
    version,
    board,
    size: image.length,
    sha256: createHash('sha256').update(image).digest('hex'),
    sig: 'cd'.repeat(64),
  };
  writeFileSync(join(dataDir, 'firmware', `${board}-${version}.bin`), image);
  writeFileSync(join(dataDir, 'firmware', `${board}-${version}.json`), JSON.stringify({ ...offer, ...meta }));
  return offer;
}

test('offers the newest signed firmware for the board and serves it', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  putFirmware(s.dataDir, 'xiao_c6', '1.9.2', 'older');
  const newest = putFirmware(s.dataDir, 'xiao_c6', '1.10.0', 'newer image');
  putFirmware(s.dataDir, 'custom_c3', '2.0.0', 'other board');
  writeFileSync(join(s.dataDir, 'firmware', 'junk.json'), '{');

  assert.deepEqual((await s.report(token, fixture('1.9.1'))).body, { ok: true, update: newest });
  const headers = { 'x-device-token': token };
  const file = await s.app.inject({ url: '/api/stem/firmware/xiao_c6/1.10.0', headers });
  assert.deepEqual([file.statusCode, file.body, file.headers['content-length']], [200, 'newer image', '11']);
  for (const path of ['xiao_c6/1.9.2', 'custom_c3/9.9.9', '..%2f..%2fserver.db/1.10.0']) {
    assert.equal((await s.app.inject({ url: `/api/stem/firmware/${path}`, headers })).statusCode, 404, path);
  }
});

test('offers nothing to sensors that are up to date, another board or too old to update', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  putFirmware(s.dataDir, 'xiao_c6', '1.10.0', 'image');
  const { board: _, ...withoutBoard } = fixture('1.9.1');
  const reports = [{ fw: '1.10.0' }, { fw: '1.11.0' }, { fw: 'bad' }, { board: 'other' }].map((x) => ({
    ...fixture('1.9.1'),
    ...x,
  }));
  for (const [i, r] of [...reports, withoutBoard].entries()) {
    assert.deepEqual((await s.report(token, { ...r, seq: i })).body, { ok: true });
  }
});

test('does not offer a firmware file that is damaged', async (t) => {
  const s = await setup(t);
  putFirmware(s.dataDir, 'xiao_c6', '2.0.0', 'image', { sha256: 'ab'.repeat(32) });
  assert.deepEqual((await s.report(await s.newToken(), fixture('1.9.1'))).body, { ok: true });
});

test('firmware needs the token of a known sensor', async (t) => {
  const s = await setup(t);
  putFirmware(s.dataDir, 'xiao_c6', '2.0.0', 'image');
  const url = '/api/stem/firmware/xiao_c6/2.0.0';
  assert.equal((await s.app.inject({ url })).statusCode, 401);
  assert.equal((await s.app.inject({ url, headers: appAuth })).statusCode, 401);
});
