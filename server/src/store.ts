/** Everything about the data we keep. Times are UTC milliseconds. */
import { createHash } from 'node:crypto';
import type { Firmware } from './firmware.ts';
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
  CREATE TABLE firmware (
    board TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    sig TEXT NOT NULL,
    image BLOB NOT NULL
  ) STRICT;
  CREATE TABLE upkeep (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_sweep_ms INTEGER NOT NULL,
    up_since_ms INTEGER NOT NULL
  ) STRICT;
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

/** The part of a Durable Object's storage that we use. */
export type SqlDatabase = {
  sql: Pick<DurableObjectStorage['sql'], 'exec'>;
  transactionSync: DurableObjectStorage['transactionSync'];
};
type Value = string | number | null | Uint8Array;

/** Tokens are long and random, so a plain hash is enough to make a stolen database useless for signing in. */
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

export class Store {
  readonly #db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.#db = db;
    this.#migrate();
  }

  #all<Row>(sql: string, ...values: Value[]): Row[] {
    return this.#db.sql.exec(sql, ...values).toArray() as Row[];
  }

  #migrate(): void {
    // A table, because Durable Objects don't have SQLite's own version number (PRAGMA user_version).
    this.#all('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL) STRICT');
    const version = this.#all<{ version: number }>('SELECT version FROM schema_version')[0]?.version ?? 0;
    if (version > MIGRATIONS.length) {
      throw new Error('This database was made by a newer version of the server. Install that version again.');
    }
    MIGRATIONS.slice(version).forEach((sql, i) => {
      this.#db.transactionSync(() => {
        this.#all(sql);
        this.#all('DELETE FROM schema_version');
        this.#all('INSERT INTO schema_version VALUES (?)', version + i + 1);
      });
    });
  }

  /** Throws when the database can't be used. */
  ping(): void {
    this.#all('SELECT 1 FROM sensors LIMIT 1');
  }

  // ---------------------------------------------------------------- device tokens

  addDeviceToken(token: string, label: string | null, now: number): void {
    const sql = 'INSERT INTO device_tokens (token_hash, label, created_at_ms) VALUES (?, ?, ?)';
    this.#all(sql, hash(token), label, now);
  }

  /** Undefined: unknown or expired. deviceId is null until the first report with this token. */
  deviceToken(token: string, now: number): { deviceId: string | null } | undefined {
    const [row] = this.#all<{ device_id: string | null }>(
      'SELECT device_id FROM device_tokens WHERE token_hash = ? AND (device_id IS NOT NULL OR created_at_ms > ?)',
      hash(token),
      now - UNUSED_TOKEN_MS,
    );
    return row && { deviceId: row.device_id };
  }

  // ---------------------------------------------------------------- reports

  /** Stores a report as one unit and returns what the user should hear about. */
  saveReport(report: Report, payload: unknown, token: string, now: number): AlertKind[] {
    const id = report.deviceId;
    const json = JSON.stringify(payload);
    return this.#db.transactionSync(() => {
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
      this.#all(
        `INSERT INTO sensors
           (device_id, device_name, first_seen_ms, last_seen_ms, last_payload, needs_water, low_battery)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (device_id) DO UPDATE SET
           device_name = excluded.device_name, last_seen_ms = excluded.last_seen_ms,
           last_payload = excluded.last_payload, needs_water = excluded.needs_water,
           low_battery = excluded.low_battery, offline_notified = 0`,
        id,
        report.name,
        now,
        now,
        json,
        Number(state.needsWater),
        Number(state.lowBattery),
      );
      this.#bindToken(token, id);
      this.#all(
        `INSERT INTO reports (device_id, received_at_ms, trigger, battery_v, battery_pct, rssi, charging, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
    const bound = this.#all(
      'UPDATE device_tokens SET device_id = ? WHERE token_hash = ? AND device_id IS NULL RETURNING 1',
      deviceId,
      hash(token),
    );
    if (bound.length > 0) {
      const sql = 'DELETE FROM device_tokens WHERE device_id = ? AND token_hash <> ?';
      this.#all(sql, deviceId, hash(token));
    }
  }

  /**
   * When the reply to a report gets lost, the sensor sends the same history again. Its clock drifts, but the moment
   * of a measurement on that clock never changes, so that is what identifies a reading.
   */
  #saveReadings(report: Report, now: number): void {
    const readings = measurements(report).map((m) => ({
      at: now - m.ageS * 1000,
      uptimeS: report.uptimeS === null ? null : report.uptimeS - m.ageS,
      ...m,
    }));
    const oldest = Math.min(...readings.map((r) => r.at));
    if (readings.length === 0) return;
    const known = this.#all<{ at: number; uptimeS: number | null }>(
      'SELECT measured_at_ms AS at, device_uptime_s AS uptimeS FROM readings WHERE device_id = ? AND measured_at_ms >= ?',
      report.deviceId,
      oldest - REPEAT_WINDOW_MS,
    );
    for (const r of readings) {
      const repeated = known.some((k) =>
        k.uptimeS !== null && r.uptimeS !== null
          ? Math.abs(k.at - r.at) <= REPEAT_WINDOW_MS && Math.abs(k.uptimeS - r.uptimeS) <= 2
          : Math.abs(k.at - r.at) <= REPEAT_WINDOW_WITHOUT_CLOCK_MS,
      );
      if (repeated) continue;
      this.#all(
        'INSERT INTO readings VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
        report.deviceId,
        r.at,
        r.uptimeS,
        now,
        r.moisturePct,
        r.rawMv,
      );
    }
  }

  // ---------------------------------------------------------------- sensors

  sensors(): SensorRow[] {
    return this.#all('SELECT * FROM sensors ORDER BY COALESCE(display_name, device_name, device_id)');
  }

  sensor(deviceId: string): SensorRow | undefined {
    return this.#all<SensorRow>('SELECT * FROM sensors WHERE device_id = ?', deviceId)[0];
  }

  rename(deviceId: string, displayName: string | null): void {
    this.#all('UPDATE sensors SET display_name = ? WHERE device_id = ?', displayName, deviceId);
  }

  /** Also deletes its readings, reports and token (foreign keys). */
  deleteSensor(deviceId: string): void {
    this.#all('DELETE FROM sensors WHERE device_id = ?', deviceId);
  }

  /** Oldest first. When there is too much, the newest rows win. */
  history(deviceId: string, since: number): { readings: ReadingRow[]; reports: ReportRow[] } {
    const readings = this.#all<ReadingRow>(
      `SELECT measured_at_ms, moisture_pct, raw_mv FROM readings
       WHERE device_id = ? AND measured_at_ms >= ? ORDER BY measured_at_ms DESC LIMIT ${MAX_ROWS}`,
      deviceId,
      since,
    );
    const reports = this.#all<ReportRow>(
      `SELECT received_at_ms, trigger, battery_v, battery_pct, rssi, charging FROM reports
       WHERE device_id = ? AND received_at_ms >= ? ORDER BY received_at_ms DESC LIMIT ${MAX_ROWS}`,
      deviceId,
      since,
    );
    return { readings: readings.reverse(), reports: reports.reverse() };
  }

  /** Newest first, as sent by the sensor. */
  payloads(deviceId: string, limit: number): { received_at_ms: number; payload: string }[] {
    return this.#all(
      'SELECT received_at_ms, payload FROM reports WHERE device_id = ? ORDER BY received_at_ms DESC, id DESC LIMIT ?',
      deviceId,
      limit,
    );
  }

  // ---------------------------------------------------------------- phones

  addPhone(apnsToken: string, sandbox: boolean, now: number): void {
    const sql = 'INSERT OR REPLACE INTO phones (apns_token, sandbox, registered_at_ms) VALUES (?, ?, ?)';
    this.#all(sql, apnsToken, Number(sandbox), now);
  }

  deletePhone(apnsToken: string): void {
    this.#all('DELETE FROM phones WHERE apns_token = ?', apnsToken);
  }

  phones(): Phone[] {
    return this.#all<{ apns_token: string; sandbox: number }>('SELECT apns_token, sandbox FROM phones').map(
      (r) => ({ apnsToken: r.apns_token, sandbox: r.sandbox === 1 }),
    );
  }

  // ---------------------------------------------------------------- firmware, one version per board

  putFirmware(f: Firmware, image: Uint8Array): void {
    const sql = 'INSERT OR REPLACE INTO firmware (board, version, sha256, sig, image) VALUES (?, ?, ?, ?, ?)';
    this.#all(sql, f.board, f.version, f.sha256, f.sig, image);
  }

  firmware(board: string): Firmware | undefined {
    const sql = 'SELECT version, board, length(image) AS size, sha256, sig FROM firmware WHERE board = ?';
    return this.#all<Firmware>(sql, board)[0];
  }

  firmwareImage(board: string, version: string): ArrayBuffer | undefined {
    const sql = 'SELECT image FROM firmware WHERE board = ? AND version = ?';
    return this.#all<{ image: ArrayBuffer }>(sql, board, version)[0]?.image;
  }

  deleteFirmware(board: string): void {
    this.#all('DELETE FROM firmware WHERE board = ?', board);
  }

  // ---------------------------------------------------------------- upkeep

  /** Notes that the server is running, and returns since when it has been without a gap longer than maxGapMs. */
  upSince(now: number, maxGapMs: number): number {
    const [row] = this.#all<{ last_sweep_ms: number; up_since_ms: number }>('SELECT * FROM upkeep');
    const upSince = row && now - row.last_sweep_ms <= maxGapMs ? row.up_since_ms : now;
    this.#all('INSERT OR REPLACE INTO upkeep VALUES (1, ?, ?)', now, upSince);
    return upSince;
  }

  /** Sensors not heard since the given time, each returned once until it reports again. */
  takeNewlySilent(since: number): SensorRow[] {
    return this.#all(
      'UPDATE sensors SET offline_notified = 1 WHERE offline_notified = 0 AND last_seen_ms <= ? RETURNING *',
      since,
    );
  }

  deleteOlderThan(cutoff: number, now: number): void {
    this.#db.transactionSync(() => {
      this.#all('DELETE FROM readings WHERE measured_at_ms < ?', cutoff);
      this.#all('DELETE FROM reports WHERE received_at_ms < ?', cutoff);
      const unused = 'DELETE FROM device_tokens WHERE device_id IS NULL AND created_at_ms <= ?';
      this.#all(unused, now - UNUSED_TOKEN_MS);
    });
  }
}
