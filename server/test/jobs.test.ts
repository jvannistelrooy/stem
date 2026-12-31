import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { sweep } from '../src/jobs.ts';
import { DEVICE, fixture, MINUTE, setup } from './helpers.ts';

const DAY = 24 * 60 * MINUTE;

async function withSensor(t: TestContext) {
  const s = await setup(t);
  const run = () => {
    const notify = (n: (typeof s.sent)[0]) => void s.sent.push(n);
    sweep({ store: s.store, notify, now: s.clock.now, staleAfterMin: 390, retentionDays: 400 });
  };
  /** Time passes while the server runs: it does its work every 10 minutes. */
  const pass = (minutes: number) => {
    for (let i = 0; i < minutes; i += 10) {
      s.clock.now += 10 * MINUTE;
      run();
    }
  };
  run();
  await s.report(await s.newToken(), { ...fixture('1.9.1'), needs_water: false });
  return { ...s, run, pass };
}

test('reports a silent sensor as offline once', async (t) => {
  const s = await withSensor(t);
  s.pass(380);
  assert.deepEqual(s.sent, []);
  s.pass(100);
  assert.deepEqual(s.sent, [
    {
      deviceId: DEVICE,
      kind: 'offline',
      title: 'Monstera living room is offline',
      body: 'No report for 7 h. Battery empty or Wi-Fi out of reach?',
    },
  ]);
});

test('reports a sensor again when it comes back and disappears again', async (t) => {
  const s = await withSensor(t);
  s.pass(400);
  await s.report(await s.newToken(), { ...fixture('1.9.1'), needs_water: false, seq: 50 });
  s.pass(400);
  assert.equal(s.sent.length, 2);
});

test('does not call sensors offline because the server itself was down', async (t) => {
  const s = await withSensor(t);
  s.clock.now += DAY;
  s.run();
  s.pass(380);
  assert.deepEqual(s.sent, []);
  s.pass(10);
  assert.equal(s.sent.length, 1);
});

test('deletes readings and reports after the retention time, but keeps the sensor', async (t) => {
  const s = await withSensor(t);
  s.clock.now += 401 * DAY;
  s.run();
  assert.deepEqual(s.store.history(DEVICE, 0), { readings: [], reports: [] });
  assert.equal(s.store.sensors().length, 1);
});
