/** Everything about the SQLite database. Times are UTC milliseconds. */
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { type AlertKind, alertsFor, measurements, type Report } from './report.ts';

/** Each entry upgrades the database by one version. Never change an entry that has been released; add one. */
const MIGRATIONS = [
  `
  CREATE TABLE sensors (
    device_id TEXT PRIMARY KEY,
    device_name TEXT,
    display_name TEXT,
    first_seen_ms INTEGER NOT NULL,
    last_seen_ms INTEGER NOT NULL,
    last_payload TEXT NOT NULL,
    needs_water INTEGER NOT NULL,
    low_battery INTEGER NOT NULL,
    offline_notified INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE TABLE readings (
    device_id TEXT NOT NULL REFERENCES sensors ON DELETE CASCADE,
    measured_at_ms INTEGER NOT NULL,
    device_uptime_s INTEGER,
    received_at_ms INTEGER NOT NULL,
    moisture_pct INTEGER NOT NULL CHECK (moisture_pct BETWEEN 0 AND 100),
    raw_mv INTEGER,
    PRIMARY KEY (device_id, measured_at_ms)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE reports (
    id INTEGER PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES sensors ON DELETE CASCADE,
    received_at_ms INTEGER NOT NULL,
    trigger TEXT,
    battery_v REAL,
    battery_pct INTEGER,
    rssi INTEGER,
    charging INTEGER NOT NULL,
    payload TEXT NOT NULL
  ) STRICT;
  CREATE INDEX reports_by_time ON reports (device_id, received_at_ms);
  CREATE TABLE device_tokens (
    token_hash TEXT PRIMARY KEY,
    device_id TEXT REFERENCES sensors ON DELETE CASCADE,
    label TEXT,
    created_at_ms INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX device_tokens_by_device ON device_tokens (device_id);
  CREATE TABLE phones (
    apns_token TEXT PRIMARY KEY,
    sandbox INTEGER NOT NULL,
    registered_at_ms INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  `,
];

/** A token that was never used stops working after this time. */
const UNUSED_TOKEN_MS = 7 * 86_400_000;
/** The sensor's clock runs up to 5 % fast or slow, so a repeated reading can seem to have moved this much. */
const REPEAT_WINDOW_MS = 3_600_000;
const REPEAT_WINDOW_WITHOUT_CLOCK_MS = 30_000;
const MAX_ROWS = 50_000;

export interface SensorRow {
  device_id: string;
  device_name: string | null;
  display_name: string | null;
  first_seen_ms: number;
  last_seen_ms: number;
  last_payload: string;
  needs_water: number;
  low_battery: number;
  offline_notified: number;
}
export interface ReadingRow {
  measured_at_ms: number;
  moisture_pct: number;
  raw_mv: number | null;
}
export interface ReportRow {
  received_at_ms: number;
  trigger: string | null;
  battery_v: number | null;
  battery_pct: number | null;
  rssi: number | null;
  charging: number;
}
export interface Phone {
  apnsToken: string;
  sandbox: boolean;
}

/** Tokens are long and random, so a plain hash is enough to make a stolen database or backup useless for signing in. */
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export class Store {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
    this.#migrate();
  }

  #migrate(): void {
    const version = (this.#db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version > MIGRATIONS.length) {
      throw new Error('This database was made by a newer version of the server. Install that version again.');
    }
    MIGRATIONS.slice(version).forEach((sql, i) => {
      this.#transaction(() => this.#db.exec(`${sql}; PRAGMA user_version = ${version + i + 1}`));
    });
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (e) {
      this.#db.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }

  /** Throws when the database can't be used. */
  ping(): void {
    this.#db.prepare('SELECT 1 FROM sensors LIMIT 1').get();
  }

  // ---------------------------------------------------------------- device tokens

  addDeviceToken(token: string, label: string | null, now: number): void {
    this.#db
      .prepare('INSERT INTO device_tokens (token_hash, label, created_at_ms) VALUES (?, ?, ?)')
      .run(hash(token), label, now);
  }

  /** Undefined: unknown or expired. deviceId is null until the first report with this token. */
  deviceToken(token: string, now: number): { deviceId: string | null } | undefined {
    const row = this.#db
      .prepare(
        'SELECT device_id FROM device_tokens WHERE token_hash = ? AND (device_id IS NOT NULL OR created_at_ms > ?)',
      )
      .get(hash(token), now - UNUSED_TOKEN_MS) as { device_id: string | null } | undefined;
    return row && { deviceId: row.device_id };
  }

  // ---------------------------------------------------------------- reports

  /** Stores a report as one unit and returns what the user should hear about. */
  saveReport(report: Report, payload: unknown, token: string, now: number): AlertKind[] {
    const id = report.deviceId;
    const json = JSON.stringify(payload);
    return this.#transaction(() => {
      const before = this.sensor(id);
      // The sensor counts its reports, so an identical message is the same one delivered twice.
      if (before && report.seq !== null && before.last_payload === json) {
        this.#bindToken(token, id);
        return [];
      }
      const { alerts, state } = alertsFor(
        before ? { needsWater: before.needs_water === 1, lowBattery: before.low_battery === 1 } : null,
        report,
      );
      this.#db
        .prepare(
          `INSERT INTO sensors
             (device_id, device_name, first_seen_ms, last_seen_ms, last_payload, needs_water, low_battery)
           VALUES ($id, $name, $now, $now, $json, $needsWater, $lowBattery)
           ON CONFLICT (device_id) DO UPDATE SET
             device_name = $name, last_seen_ms = $now, last_payload = $json,
             needs_water = $needsWater, low_battery = $lowBattery, offline_notified = 0`,
        )
        .run({
          $id: id,
          $name: report.name,
          $now: now,
          $json: json,
          $needsWater: Number(state.needsWater),
          $lowBattery: Number(state.lowBattery),
        });
      this.#bindToken(token, id);
      this.#db
        .prepare(
          `INSERT INTO reports
             (device_id, received_at_ms, trigger, battery_v, battery_pct, rssi, charging, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          now,
          report.trigger,
          report.batteryV,
          report.batteryPct,
          report.rssi,
          Number(report.charging),
          json,
        );
      this.#saveReadings(report, now);
      return alerts;
    });
  }

  /** The first report ties a token to its sensor and ends the token the sensor had before. */
  #bindToken(token: string, deviceId: string): void {
    const bound = this.#db
      .prepare('UPDATE device_tokens SET device_id = ? WHERE token_hash = ? AND device_id IS NULL')
      .run(deviceId, hash(token));
    if (bound.changes > 0) {
      this.#db
        .prepare('DELETE FROM device_tokens WHERE device_id = ? AND token_hash <> ?')
        .run(deviceId, hash(token));
    }
  }

  /**
   * When the reply to a report gets lost, the sensor sends the same history again. Its clock drifts, but the moment
   * of a measurement on that clock never changes, so that is what identifies a reading.
   */
  #saveReadings(report: Report, now: number): void {
    const known = this.#db.prepare(
      `SELECT 1 FROM readings
       WHERE device_id = $id AND received_at_ms < $now
         AND CASE WHEN device_uptime_s IS NOT NULL AND $uptime IS NOT NULL
           THEN measured_at_ms BETWEEN $at - ${REPEAT_WINDOW_MS} AND $at + ${REPEAT_WINDOW_MS}
             AND device_uptime_s BETWEEN $uptime - 2 AND $uptime + 2
           ELSE measured_at_ms BETWEEN $at - ${REPEAT_WINDOW_WITHOUT_CLOCK_MS} AND $at + ${REPEAT_WINDOW_WITHOUT_CLOCK_MS}
         END
         AND measured_at_ms BETWEEN $at - ${REPEAT_WINDOW_MS} AND $at + ${REPEAT_WINDOW_MS}
       LIMIT 1`,
    );
    const insert = this.#db.prepare('INSERT INTO readings VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
    for (const m of measurements(report)) {
      const at = now - m.ageS * 1000;
      const uptime = report.uptimeS === null ? null : report.uptimeS - m.ageS;
      if (known.get({ $id: report.deviceId, $now: now, $at: at, $uptime: uptime })) continue;
      insert.run(report.deviceId, at, uptime, now, m.moisturePct, m.rawMv);
    }
  }

  // ---------------------------------------------------------------- sensors

  sensors(): SensorRow[] {
    return this.#db
      .prepare('SELECT * FROM sensors ORDER BY COALESCE(display_name, device_name, device_id)')
      .all() as unknown as SensorRow[];
  }

  sensor(deviceId: string): SensorRow | undefined {
    return this.#db.prepare('SELECT * FROM sensors WHERE device_id = ?').get(deviceId) as
      | SensorRow
      | undefined;
  }

  rename(deviceId: string, displayName: string | null): boolean {
    const sql = 'UPDATE sensors SET display_name = ? WHERE device_id = ?';
    return this.#db.prepare(sql).run(displayName, deviceId).changes > 0;
  }

  /** Also deletes its readings, reports and token (foreign keys). */
  deleteSensor(deviceId: string): void {
    this.#db.prepare('DELETE FROM sensors WHERE device_id = ?').run(deviceId);
  }

  /** Oldest first. When there is too much, the newest rows win. */
  history(deviceId: string, since: number): { readings: ReadingRow[]; reports: ReportRow[] } {
    const readings = this.#db
      .prepare(
        `SELECT measured_at_ms, moisture_pct, raw_mv FROM readings
         WHERE device_id = ? AND measured_at_ms >= ? ORDER BY measured_at_ms DESC LIMIT ${MAX_ROWS}`,
      )
      .all(deviceId, since) as unknown as ReadingRow[];
    const reports = this.#db
      .prepare(
        `SELECT received_at_ms, trigger, battery_v, battery_pct, rssi, charging FROM reports
         WHERE device_id = ? AND received_at_ms >= ? ORDER BY received_at_ms DESC LIMIT ${MAX_ROWS}`,
      )
      .all(deviceId, since) as unknown as ReportRow[];
    return { readings: readings.reverse(), reports: reports.reverse() };
  }

  /** Newest first, as sent by the sensor. */
  payloads(deviceId: string, limit: number): { received_at_ms: number; payload: string }[] {
    return this.#db
      .prepare(
        'SELECT received_at_ms, payload FROM reports WHERE device_id = ? ORDER BY received_at_ms DESC, id DESC LIMIT ?',
      )
      .all(deviceId, limit) as { received_at_ms: number; payload: string }[];
  }

  // ---------------------------------------------------------------- phones

  addPhone(apnsToken: string, sandbox: boolean, now: number): void {
    this.#db
      .prepare('INSERT OR REPLACE INTO phones (apns_token, sandbox, registered_at_ms) VALUES (?, ?, ?)')
      .run(apnsToken, Number(sandbox), now);
  }

  deletePhone(apnsToken: string): void {
    this.#db.prepare('DELETE FROM phones WHERE apns_token = ?').run(apnsToken);
  }

  phones(): Phone[] {
    const rows = this.#db.prepare('SELECT apns_token, sandbox FROM phones').all() as {
      apns_token: string;
      sandbox: number;
    }[];
    return rows.map((r) => ({ apnsToken: r.apns_token, sandbox: r.sandbox === 1 }));
  }

  // ---------------------------------------------------------------- upkeep

  /** Sensors not heard since the given time, each returned once until it reports again. */
  takeNewlySilent(since: number): SensorRow[] {
    return this.#db
      .prepare(
        'UPDATE sensors SET offline_notified = 1 WHERE offline_notified = 0 AND last_seen_ms <= ? RETURNING *',
      )
      .all(since) as unknown as SensorRow[];
  }

  deleteOlderThan(cutoff: number, now: number): void {
    this.#transaction(() => {
      this.#db.prepare('DELETE FROM readings WHERE measured_at_ms < ?').run(cutoff);
      this.#db.prepare('DELETE FROM reports WHERE received_at_ms < ?').run(cutoff);
      this.#db
        .prepare('DELETE FROM device_tokens WHERE device_id IS NULL AND created_at_ms <= ?')
        .run(now - UNUSED_TOKEN_MS);
    });
  }

  /** Writes a complete, consistent copy while the server keeps running. */
  backupTo(path: string): void {
    this.#db.prepare('VACUUM INTO ?').run(path);
  }
}
