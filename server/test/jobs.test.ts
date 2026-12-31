import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { backupIfDue, sweep } from '../src/jobs.ts';
import { Store } from '../src/store.ts';
import { DEVICE, fixture, MINUTE, setup } from './helpers.ts';

const DAY = 24 * 60 * MINUTE;

async function withSensor(t: Parameters<typeof setup>[0]) {
  const s = await setup(t);
  await s.report(await s.newToken(), { ...fixture('1.9.1'), needs_water: false });
  const run = (startedAt = 0) =>
    sweep({
      store: s.store,
      notify: (n) => void s.sent.push(n),
      now: s.clock.now,
      startedAt,
      staleAfterMin: 390,
      retentionDays: 400,
    });
  return { ...s, run };
}

test('reports a silent sensor as offline once', async (t) => {
  const s = await withSensor(t);
  s.clock.now += 389 * MINUTE;
  s.run();
  assert.deepEqual(s.sent, []);
  s.clock.now += 31 * MINUTE;
  s.run();
  s.run();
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
  s.clock.now += 400 * MINUTE;
  s.run();
  const token = await s.newToken();
  await s.report(token, { ...fixture('1.9.1'), needs_water: false, seq: 50 });
  s.clock.now += 400 * MINUTE;
  s.run();
  assert.equal(s.sent.length, 2);
});

test('does not call sensors offline because the server itself was down', async (t) => {
  const s = await withSensor(t);
  s.clock.now += DAY;
  s.run(s.clock.now - 10 * MINUTE);
  assert.deepEqual(s.sent, []);
  s.clock.now += 390 * MINUTE;
  s.run(s.clock.now - 400 * MINUTE);
  assert.equal(s.sent.length, 1);
});

test('deletes readings and reports after the retention time, but keeps the sensor', async (t) => {
  const s = await withSensor(t);
  s.clock.now += 401 * DAY;
  s.run();
  assert.deepEqual(s.store.history(DEVICE, 0), { readings: [], reports: [] });
  assert.equal(s.store.sensors().length, 1);
});

test('makes one backup a day, keeps the newest ones, and a backup can be restored', async (t) => {
  const s = await withSensor(t);
  const names: (string | null)[] = [];
  for (let day = 0; day < 4; day++) {
    names.push(backupIfDue(s.store, s.dataDir, 2, s.clock.now));
    assert.equal(backupIfDue(s.store, s.dataDir, 2, s.clock.now), null);
    s.clock.now += DAY;
  }
  const dir = join(s.dataDir, 'backups');
  assert.deepEqual(readdirSync(dir).sort(), ['server-2027-01-02.db', 'server-2027-01-03.db']);
  assert.equal(existsSync(names[3] as string), true);

  const restored = new Store(names[3] as string);
  t.after(() => restored.close());
  assert.deepEqual(restored.sensors(), s.store.sensors());
  assert.deepEqual(restored.history(DEVICE, 0), s.store.history(DEVICE, 0));
});
