/** The texts of notifications, and the name a sensor goes by. */
import type { Notification } from './push.ts';
import type { AlertKind, Report } from './report.ts';
import type { SensorRow } from './store.ts';

export function sensorName(s: Pick<SensorRow, 'device_id' | 'device_name' | 'display_name'>): string {
  return s.display_name ?? s.device_name ?? `Stem ${s.device_id.slice(-6).toUpperCase()}`;
}

export function alertMessage(kind: AlertKind, sensor: SensorRow, report: Report): Notification {
  const name = sensorName(sensor);
  const text = {
    needs_water: { title: `${name} needs water`, body: `Soil moisture is ${report.moisturePct} %.` },
    low_battery: { title: `${name}: battery low`, body: 'Charge it over USB-C within a week.' },
  }[kind];
  return { deviceId: sensor.device_id, kind, ...text };
}

export function offlineMessage(sensor: SensorRow, now: number): Notification {
  const hours = Math.round((now - sensor.last_seen_ms) / 3_600_000);
  return {
    deviceId: sensor.device_id,
    kind: 'offline',
    title: `${sensorName(sensor)} is offline`,
    body: `No report for ${hours} h. Battery empty or Wi-Fi out of reach?`,
  };
}
