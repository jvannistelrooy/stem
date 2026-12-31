/** The report a sensor sends, and the rules about it. No network or database in here. */
import { flag, InvalidInput, isWhole, number, object, text, whole } from './check.ts';

/** The firmware keeps at most 96 (24 h at 15 min). */
const MAX_HISTORY = 200;
const MAX_AGE_S = 400 * 86_400;
const UINT16 = 65_535;
const UINT32 = 4_294_967_295;

export interface HistoryRow {
  ageS: number;
  moisturePct: number;
  rawMv: number | null;
}

export interface Report {
  deviceId: string;
  name: string | null;
  fw: string | null;
  board: string | null;
  seq: number | null;
  trigger: string | null;
  lastError: string | null;
  moisturePct: number;
  rawMv: number | null;
  readingValid: boolean;
  needsWater: boolean;
  dryThresholdPct: number | null;
  calibrated: boolean | null;
  calMode: string | null;
  calLearned: boolean | null;
  calDryMv: number | null;
  calWetMv: number | null;
  inSoil: boolean | null;
  batteryV: number | null;
  batteryPct: number | null;
  lowBattery: boolean;
  charging: boolean;
  usbPower: boolean;
  rssi: number | null;
  /** The sensor's own clock: seconds since power-on. It has no idea of the date. */
  uptimeS: number | null;
  history: HistoryRow[];
}

/**
 * Old firmware stays in the field, so only the two fields that every version sends are required. Unknown fields are
 * ignored here; the app's debug screen gets the message as it was sent.
 */
export function parseReport(input: unknown): Report {
  const f = object(input, 'report');
  const deviceId = f.device_id;
  if (typeof deviceId !== 'string' || !/^[0-9a-f]{12}$/i.test(deviceId)) {
    throw new InvalidInput('device_id must be 12 hexadecimal characters');
  }
  const moisturePct = whole(f, 'moisture_pct', 0, 100);
  if (moisturePct === null) throw new InvalidInput('moisture_pct is missing');
  return {
    deviceId: deviceId.toLowerCase(),
    name: text(f, 'name', 200)?.trim() || null,
    fw: text(f, 'fw', 32),
    board: text(f, 'board', 32),
    seq: whole(f, 'seq', 0, UINT32),
    trigger: text(f, 'trigger', 32),
    lastError: text(f, 'last_error', 32),
    moisturePct,
    rawMv: whole(f, 'raw_mv', 0, UINT16),
    readingValid: flag(f, 'reading_valid') ?? true,
    needsWater: flag(f, 'needs_water') ?? false,
    dryThresholdPct: whole(f, 'dry_threshold_pct', 0, 100),
    calibrated: flag(f, 'calibrated'),
    calMode: text(f, 'cal_mode', 16),
    calLearned: flag(f, 'cal_learned'),
    calDryMv: whole(f, 'cal_dry_mv', 0, UINT16),
    calWetMv: whole(f, 'cal_wet_mv', 0, UINT16),
    inSoil: flag(f, 'in_soil'),
    batteryV: number(f, 'battery_v', 0, 10),
    batteryPct: whole(f, 'battery_pct', 0, 100),
    lowBattery: flag(f, 'low_battery') ?? false,
    charging: flag(f, 'charging') ?? false,
    usbPower: flag(f, 'usb_power') ?? false,
    rssi: whole(f, 'rssi', -200, 100),
    uptimeS: whole(f, 'uptime_s', 0, UINT32),
    history: parseHistory(f.history ?? []),
  };
}

function parseHistory(value: unknown): HistoryRow[] {
  if (!Array.isArray(value) || value.length > MAX_HISTORY) {
    throw new InvalidInput(`history must be a list of at most ${MAX_HISTORY} rows`);
  }
  return value.map((row, i) => {
    const [ageS, moisturePct, rawMv = null] = Array.isArray(row) ? row : [];
    if (
      !isWhole(ageS, 0, MAX_AGE_S) ||
      !isWhole(moisturePct, 0, 100) ||
      !(rawMv === null || isWhole(rawMv, 0, UINT16))
    ) {
      throw new InvalidInput(`history row ${i + 1} must be [age in seconds, moisture %, raw mV]`);
    }
    return { ageS, moisturePct, rawMv };
  });
}

/** The measurements in a report. Without history that is just the current one. */
export function measurements(r: Report): HistoryRow[] {
  if (r.history.length > 0) return r.history;
  return r.readingValid ? [{ ageS: 0, moisturePct: r.moisturePct, rawMv: r.rawMv }] : [];
}

export interface AlertState {
  needsWater: boolean;
  lowBattery: boolean;
}
export type AlertKind = 'needs_water' | 'low_battery';

/** Alerts when something starts, not while it lasts. An invalid reading says nothing about the soil. */
export function alertsFor(
  previous: AlertState | null,
  report: Pick<Report, 'needsWater' | 'lowBattery' | 'readingValid'>,
): { alerts: AlertKind[]; state: AlertState } {
  const before = previous ?? { needsWater: false, lowBattery: false };
  const state = {
    needsWater: report.readingValid ? report.needsWater : before.needsWater,
    lowBattery: report.lowBattery,
  };
  const alerts: AlertKind[] = [];
  if (state.needsWater && !before.needsWater) alerts.push('needs_water');
  if (state.lowBattery && !before.lowBattery) alerts.push('low_battery');
  return { alerts, state };
}
