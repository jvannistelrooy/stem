import assert from 'node:assert/strict';
import { test } from 'node:test';
import { alertsFor, parseReport } from '../src/report.ts';
import { fixture } from './helpers.ts';

const minimal = { device_id: 'A1B2C3D4E5F6', moisture_pct: 40 };

test('reads the reports of old and current firmware', () => {
  const old = parseReport(fixture('1.0.0'));
  assert.equal(old.board, null);
  assert.equal(old.batteryV, 3.91);
  const current = parseReport(fixture('1.9.1'));
  assert.equal(current.board, 'xiao_c6');
  assert.deepEqual(current.history[0], { ageS: 2700, moisturePct: 33, rawMv: 1752 });
});

test('fills in defaults for a minimal report and lower-cases the device id', () => {
  const r = parseReport(minimal);
  assert.equal(r.deviceId, 'a1b2c3d4e5f6');
  assert.equal(r.readingValid, true);
  assert.equal(r.needsWater, false);
  assert.deepEqual(r.history, []);
});

test('treats null like a missing field', () => {
  assert.equal(parseReport({ ...minimal, rssi: null }).rssi, null);
});

const bad: [string, unknown, RegExp][] = [
  ['an array', [], /JSON object/],
  ['a missing device id', { moisture_pct: 1 }, /device_id/],
  ['a device id that is not a MAC address', { ...minimal, device_id: '../../etc' }, /device_id/],
  ['a missing moisture value', { device_id: 'a1b2c3d4e5f6' }, /moisture_pct/],
  ['moisture above 100 %', { ...minimal, moisture_pct: 101 }, /moisture_pct/],
  ['moisture below 0 %', { ...minimal, moisture_pct: -1 }, /moisture_pct/],
  ['moisture as text', { ...minimal, moisture_pct: '40' }, /moisture_pct/],
  ['a fractional moisture value', { ...minimal, moisture_pct: 40.5 }, /moisture_pct/],
  ['a boolean sent as text', { ...minimal, needs_water: 'yes' }, /needs_water/],
  ['a name that is too long', { ...minimal, name: 'x'.repeat(201) }, /name/],
  ['history that is not a list', { ...minimal, history: {} }, /history/],
  ['a history row with a negative age', { ...minimal, history: [[-5, 40, 1500]] }, /history/],
  ['too many history rows', { ...minimal, history: Array(201).fill([0, 40, 1500]) }, /history/],
];
for (const [what, input, message] of bad) {
  test(`rejects ${what}`, () => {
    assert.throws(() => parseReport(input), message);
  });
}

const off = { needsWater: false, lowBattery: false };
const reading = (needsWater: boolean, lowBattery: boolean, readingValid = true) => ({
  needsWater,
  lowBattery,
  readingValid,
});

test('alerts when a plant starts to need water, not while it still does', () => {
  assert.deepEqual(alertsFor(off, reading(true, false)).alerts, ['needs_water']);
  assert.deepEqual(alertsFor({ ...off, needsWater: true }, reading(true, false)).alerts, []);
});

test('alerts on the very first report of a sensor', () => {
  assert.deepEqual(alertsFor(null, reading(true, true)).alerts, ['needs_water', 'low_battery']);
});

test('an invalid reading neither alerts nor clears the current state', () => {
  assert.deepEqual(alertsFor(off, reading(true, false, false)), { alerts: [], state: off });
  assert.equal(alertsFor({ ...off, needsWater: true }, reading(false, false, false)).state.needsWater, true);
});
