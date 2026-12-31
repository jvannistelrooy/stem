import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appAuth, DEVICE, fixture, MINUTE, NOW, setup } from './helpers.ts';

const SENSOR = `/api/v1/sensors/${DEVICE}`;

test('every route except the health check needs the app key', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  await s.report(token, fixture('1.9.1'));
  const routes = [
    ['GET', '/api/v1/info'],
    ['GET', '/api/v1/sensors'],
    ['GET', SENSOR],
    ['GET', `${SENSOR}/history`],
    ['GET', `${SENSOR}/debug`],
    ['PATCH', SENSOR],
    ['DELETE', SENSOR],
    ['POST', '/api/v1/device-tokens'],
    ['GET', `/api/v1/device-tokens/${token}`],
    ['POST', '/api/v1/push'],
    ['DELETE', `/api/v1/push/${'ab'.repeat(32)}`],
    ['PUT', '/api/v1/firmware/xiao_c6/2.0.0'],
    ['DELETE', '/api/v1/firmware/xiao_c6'],
    ['GET', '/api/v1/does-not-exist'],
    ['GET', '/'],
  ] as const;
  for (const [method, url] of routes) {
    for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${token}` }]) {
      const r = await s.app.inject({ method, url, headers });
      assert.equal(r.statusCode, 401, `${method} ${url}`);
    }
  }
  assert.equal((await s.app.inject('/healthz')).statusCode, 200);
  assert.equal((await s.get('/api/v1/sensors')).body.sensors.length, 1);
});

test('lists a sensor exactly as the app expects it', async (t) => {
  const s = await setup(t);
  await s.report(await s.newToken(), fixture('1.9.1'));
  assert.deepEqual((await s.get('/api/v1/sensors')).body, {
    sensors: [
      {
        device_id: DEVICE,
        name: 'Monstera living room',
        device_name: 'Monstera living room',
        first_seen: NOW / 1000,
        last_seen: NOW / 1000,
        online: true,
        moisture_pct: 27,
        reading_valid: true,
        needs_water: true,
        dry_threshold_pct: 30,
        calibrated: true,
        battery_v: 3.91,
        battery_pct: 79,
        low_battery: false,
        charging: false,
        usb_power: false,
        rssi: -63,
        fw: '1.9.1',
        trigger: 'dry',
        last_error: 'ok',
        cal_mode: 'auto',
        cal_learned: true,
        cal_dry_mv: 1576,
        cal_wet_mv: 880,
        in_soil: true,
        raw_mv: 1834,
      },
    ],
    server_time: NOW / 1000,
    stale_after_min: 390,
  });
});

test('shows a sensor as offline once the limit has passed', async (t) => {
  const s = await setup(t);
  await s.report(await s.newToken(), fixture('1.9.1'));
  s.clock.now += 390 * MINUTE - 1;
  assert.equal((await s.get(SENSOR)).body.online, true);
  s.clock.now += 1;
  assert.equal((await s.get(SENSOR)).body.online, false);
});

test('a name from the app wins over the sensor name until it is cleared', async (t) => {
  const s = await setup(t);
  await s.report(await s.newToken(), { device_id: DEVICE, moisture_pct: 40 });
  assert.equal((await s.get(SENSOR)).body.name, 'Stem D4E5F6');
  const rename = (display_name: unknown) =>
    s.app.inject({ method: 'PATCH', url: SENSOR, headers: appAuth, payload: { display_name } });
  assert.equal((await rename('  Monstera ')).json().name, 'Monstera');
  assert.equal((await rename(null)).json().name, 'Stem D4E5F6');
  assert.equal((await rename('x'.repeat(49))).statusCode, 400);
  assert.equal((await rename(5)).statusCode, 400);
});

test('removing a sensor deletes its data and revokes its token', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  await s.report(token, fixture('1.9.1'));
  const r = await s.app.inject({ method: 'DELETE', url: SENSOR, headers: appAuth });
  assert.deepEqual(r.json(), { ok: true });
  assert.deepEqual((await s.get(`${SENSOR}/history`)).status, 404);
  assert.equal((await s.report(token, fixture('1.9.1'))).status, 401);
  await s.report(await s.newToken(), { device_id: DEVICE, moisture_pct: 40 });
  assert.equal((await s.get(`${SENSOR}/history`)).body.readings.length, 1);
});

test('answers 404 for a sensor that does not exist', async (t) => {
  const s = await setup(t);
  for (const path of ['', '/history', '/debug']) {
    assert.equal((await s.get(`/api/v1/sensors/000000000000${path}`)).status, 404);
  }
  const r = await s.app.inject({
    method: 'PATCH',
    url: '/api/v1/sensors/000000000000',
    headers: appAuth,
    payload: { display_name: 'x' },
  });
  assert.equal(r.statusCode, 404);
});

test('history only returns the hours asked for and checks the number', async (t) => {
  const s = await setup(t);
  await s.report(await s.newToken(), {
    ...fixture('1.9.1'),
    history: [
      [7200, 50, 1200],
      [0, 40, 1300],
    ],
  });
  assert.equal((await s.get(`${SENSOR}/history?hours=1`)).body.readings.length, 1);
  assert.equal((await s.get(`${SENSOR}/history?hours=3`)).body.readings.length, 2);
  for (const hours of ['0', '-1', 'abc', '9601']) {
    assert.equal((await s.get(`${SENSOR}/history?hours=${hours}`)).status, 400, hours);
  }
});

test('debug returns the reports as sent, newest first', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  await s.report(token, { ...fixture('1.9.1'), seq: 1, future_field: { a: 1 } });
  s.clock.now += MINUTE;
  await s.report(token, { ...fixture('1.9.1'), seq: 2 });
  const { body } = await s.get(`${SENSOR}/debug?limit=100`);
  assert.deepEqual(body.last_payload, { ...fixture('1.9.1'), seq: 2 });
  assert.deepEqual(
    body.reports.map((r: { t: number; payload: { seq: number } }) => [r.t, r.payload.seq]),
    [
      [NOW / 1000 + 60, 2],
      [NOW / 1000, 1],
    ],
  );
  assert.deepEqual(body.reports[1].payload.future_field, { a: 1 });
  assert.equal((await s.get(`${SENSOR}/debug?limit=1`)).body.reports.length, 1);
});

test('the setup flow: get a token, wait, see the first report arrive', async (t) => {
  const s = await setup(t);
  const created = await s.app.inject({
    method: 'POST',
    url: '/api/v1/device-tokens',
    headers: appAuth,
    payload: { label: 'Monstera' },
  });
  const { token, ingest_url, cert_pem } = created.json();
  assert.deepEqual([ingest_url, cert_pem], ['https://stem.example.com/api/stem', null]);
  const status = `/api/v1/device-tokens/${token}`;
  assert.deepEqual((await s.get(status)).body, { device_id: null, sensor: null });
  await s.report(token, fixture('1.9.1'));
  const { body } = await s.get(status);
  assert.deepEqual([body.device_id, body.sensor.moisture_pct], [DEVICE, 27]);
  assert.equal((await s.get('/api/v1/device-tokens/unknown')).status, 404);
});

test('registers a phone once and removes it', async (t) => {
  const s = await setup(t);
  const apns = 'AB'.repeat(32);
  const add = (payload: object) =>
    s.app.inject({ method: 'POST', url: '/api/v1/push', headers: appAuth, payload });
  assert.deepEqual((await add({ apns_token: apns, sandbox: true })).json(), {
    ok: true,
    push_configured: false,
  });
  await add({ apns_token: apns, sandbox: false });
  assert.deepEqual(s.store.phones(), [{ apnsToken: 'ab'.repeat(32), sandbox: false }]);
  assert.equal((await add({ apns_token: '../x' })).statusCode, 400);
  await s.app.inject({ method: 'DELETE', url: `/api/v1/push/${apns}`, headers: appAuth });
  assert.deepEqual(s.store.phones(), []);
});

test('info tells the app about this server', async (t) => {
  const s = await setup(t);
  const { version, ...rest } = (await s.get('/api/v1/info')).body;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(rest, {
    public_url: 'https://stem.example.com',
    ingest_url: 'https://stem.example.com/api/stem',
    push_configured: false,
    stale_after_min: 390,
  });
});

test('limits requests per caller per minute, also with a wrong key', async (t) => {
  const s = await setup(t, { rateLimitPerMin: 3 });
  const from = async (caller: string) =>
    (await s.app.inject({ url: '/api/v1/sensors', headers: { 'cf-connecting-ip': caller } })).statusCode;
  assert.deepEqual(
    [await from('a'), await from('a'), await from('a'), await from('a')],
    [401, 401, 401, 429],
  );
  assert.equal(await from('b'), 401);
  assert.equal(
    (await s.app.inject({ url: '/healthz', headers: { 'cf-connecting-ip': 'a' } })).statusCode,
    200,
  );
  s.clock.now += MINUTE;
  assert.equal(await from('a'), 401);
});

test('answers 404 for an address that does not exist', async (t) => {
  assert.equal((await (await setup(t)).get('/api/v1/nope')).status, 404);
});

test('the log has the route, but no keys, tokens or names', async (t) => {
  const s = await setup(t);
  const token = await s.newToken();
  await s.report(token, fixture('1.9.1'));
  await s.get(`/api/v1/device-tokens/${token}`);
  const log = s.logged.join('\n');
  assert.match(log, /"route":"\/api\/v1\/device-tokens\/:token"/);
  assert.match(log, new RegExp(`"device_id":"${DEVICE}"`));
  for (const secret of [token, appAuth.authorization.slice(7), 'Monstera'])
    assert.equal(log.includes(secret), false);
});

test('hides the details of an internal error', async (t) => {
  const s = await setup(t);
  s.db.close();
  const r = await s.app.inject({ url: '/api/v1/sensors', headers: appAuth });
  assert.deepEqual([r.statusCode, r.json()], [500, { error: 'internal error' }]);
  assert.equal((await s.app.inject('/healthz')).statusCode, 503);
});
