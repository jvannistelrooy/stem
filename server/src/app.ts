/** The HTTP side: who may call what, checking input, and the JSON the sensors and the app expect. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import packageJson from '../package.json' with { type: 'json' };
import { flag, InvalidInput, isWhole, object, text } from './check.ts';
import { checkFirmware, isNewer, MAX_IMAGE_BYTES } from './firmware.ts';
import { requestLimit } from './limit.ts';
import { errorText, type Log } from './log.ts';
import { alertMessage, sensorName } from './messages.ts';
import type { Notification } from './push.ts';
import { parseReport } from './report.ts';
import type { SensorRow, Store } from './store.ts';

export interface AppOptions {
  store: Store;
  appKey: string;
  staleAfterMin: number;
  rateLimitPerMin: number;
  pushConfigured: boolean;
  /** Must return at once: a waiting sensor keeps its radio on. */
  notify: (n: Notification) => void;
  log: Log;
  now?: () => number;
}

type AppEnv = {
  Variables: {
    /** Set on sensor routes, after the token was checked. */
    sensorToken: string;
    /** For the log. */
    deviceId: string;
  };
};

/** A full day of history is about 2.5 kB. */
const BODY_LIMIT = 16 * 1024;
const MAX_HOURS = 9600;

const digest = (s: string) => createHash('sha256').update(s).digest();
const bearer = (c: Context) => /^Bearer (.+)$/.exec(c.req.header('authorization') ?? '')?.[1] ?? '';
/** Our own address. Cloudflare only passes on requests for addresses that belong to this Worker. */
const origin = (c: Context) => new URL(c.req.url).origin;
const ingestUrl = (c: Context) => `${origin(c)}/api/stem`;
const seconds = (ms: number) => ms / 1000;
const refuse = (status: 401 | 403 | 404 | 413 | 429, message: string) =>
  new HTTPException(status, { message });

export function createApp(o: AppOptions): Hono<AppEnv> {
  const { store, log } = o;
  const now = o.now ?? Date.now;
  const appKeyDigest = digest(o.appKey);
  const mayGoOn = requestLimit(o.rateLimitPerMin, now);
  const app = new Hono<AppEnv>();

  // ---------------------------------------------------------------- for every request

  app.use(async (c, next) => {
    const started = Date.now();
    await next();
    if (c.req.path === '/healthz' && c.res.ok) return;
    const deviceId = c.get('deviceId');
    log('info', 'request', {
      method: c.req.method,
      // The route pattern and not the address, because an address can contain a token.
      route: routePath(c, -1),
      status: c.res.status,
      ms: Date.now() - started,
      ...(deviceId ? { device_id: deviceId } : {}),
    });
  });

  app.get('/healthz', (c) => {
    try {
      store.ping();
      return c.json({ ok: true });
    } catch (e) {
      log('error', 'health check failed', { error: errorText(e) });
      return c.json({ ok: false }, 503);
    }
  });

  // Before the access check, so that guessing keys is limited too.
  app.use(async (c, next) => {
    if (!mayGoOn(c.req.header('cf-connecting-ip') ?? ''))
      throw refuse(429, 'too many requests, try again in a minute');
    await next();
  });

  // Everything below here needs a key: sensors have their own part of the address, the rest is for the app.
  app.use(async (c, next) => {
    if (c.req.path === '/api/stem' || c.req.path.startsWith('/api/stem/')) {
      const token = c.req.header('x-device-token') || bearer(c);
      if (!token || !store.deviceToken(token, now())) throw refuse(401, 'unknown device token');
      c.set('sensorToken', token);
    } else if (!timingSafeEqual(digest(bearer(c)), appKeyDigest)) {
      throw refuse(401, 'wrong app key');
    }
    await next();
  });

  const tooLarge = () => {
    throw refuse(413, 'message too large');
  };
  const smallBody = bodyLimit({ maxSize: BODY_LIMIT, onError: tooLarge });
  const firmwareBody = bodyLimit({ maxSize: MAX_IMAGE_BYTES, onError: tooLarge });
  app.use((c, next) => (c.req.path.startsWith('/api/v1/firmware/') ? firmwareBody : smallBody)(c, next));

  app.notFound((c) => c.json({ error: 'not found' }, 404));

  app.onError((error, c) => {
    if (error instanceof InvalidInput || error instanceof HTTPException) {
      const status = error instanceof InvalidInput ? 400 : error.status;
      log('info', 'refused', { status, reason: error.message });
      return c.json({ error: error.message }, status);
    }
    log('error', 'request failed', { error: errorText(error) });
    return c.json({ error: 'internal error' }, 500);
  });

  // ---------------------------------------------------------------- sensors

  app.post('/api/stem', async (c) => {
    const body = await json(c);
    const report = parseReport(body);
    c.set('deviceId', report.deviceId);
    const time = now();
    const token = c.get('sensorToken');
    const owner = store.deviceToken(token, time);
    if (!owner) throw refuse(401, 'unknown device token');
    if (owner.deviceId && owner.deviceId !== report.deviceId) {
      throw refuse(403, 'this token belongs to another sensor');
    }
    const alerts = store.saveReport(report, body, token, time);
    const sensor = store.sensor(report.deviceId);
    for (const kind of alerts) if (sensor) o.notify(alertMessage(kind, sensor, report));

    // Firmware before 1.7.0 doesn't send its board and can't update over the air.
    const newest = report.board ? store.firmware(report.board) : undefined;
    return c.json(newest && isNewer(newest.version, report.fw) ? { ok: true, update: newest } : { ok: true });
  });

  app.get('/api/stem/firmware/:board/:version', (c) => {
    const image = store.firmwareImage(c.req.param('board'), c.req.param('version'));
    if (!image) throw refuse(404, 'no such firmware');
    // The sensor needs to know the length beforehand.
    return c.body(image, 200, {
      'content-type': 'application/octet-stream',
      'content-length': String(image.byteLength),
    });
  });

  // ---------------------------------------------------------------- app: sensors

  const findSensor = (c: Context<AppEnv>): SensorRow => {
    const sensor = store.sensor(c.req.param('id') ?? '');
    if (!sensor) throw refuse(404, 'unknown sensor');
    c.set('deviceId', sensor.device_id);
    return sensor;
  };

  const sensorJson = (s: SensorRow) => {
    const p = parseReport(JSON.parse(s.last_payload));
    return {
      device_id: s.device_id,
      name: sensorName(s),
      device_name: s.device_name,
      first_seen: seconds(s.first_seen_ms),
      last_seen: seconds(s.last_seen_ms),
      online: now() - s.last_seen_ms < o.staleAfterMin * 60_000,
      moisture_pct: p.moisturePct,
      reading_valid: p.readingValid,
      needs_water: s.needs_water === 1,
      dry_threshold_pct: p.dryThresholdPct,
      calibrated: p.calibrated,
      battery_v: p.batteryV,
      battery_pct: p.batteryPct,
      low_battery: s.low_battery === 1,
      charging: p.charging,
      usb_power: p.usbPower,
      rssi: p.rssi,
      fw: p.fw,
      trigger: p.trigger,
      last_error: p.lastError,
      cal_mode: p.calMode,
      cal_learned: p.calLearned,
      cal_dry_mv: p.calDryMv,
      cal_wet_mv: p.calWetMv,
      in_soil: p.inSoil,
      raw_mv: p.rawMv,
    };
  };

  app.get('/api/v1/sensors', (c) =>
    c.json({
      sensors: store.sensors().map(sensorJson),
      server_time: seconds(now()),
      stale_after_min: o.staleAfterMin,
    }),
  );

  app.get('/api/v1/sensors/:id', (c) => c.json(sensorJson(findSensor(c))));

  app.get('/api/v1/sensors/:id/history', (c) => {
    const hours = queryNumber(c, 'hours', 168, MAX_HOURS);
    const { readings, reports } = store.history(findSensor(c).device_id, now() - hours * 3_600_000);
    return c.json({
      readings: readings.map((r) => ({
        t: seconds(r.measured_at_ms),
        moisture_pct: r.moisture_pct,
        raw_mv: r.raw_mv,
      })),
      reports: reports.map(({ received_at_ms, charging, ...r }) => ({
        t: seconds(received_at_ms),
        ...r,
        charging: charging === 1,
      })),
    });
  });

  app.get('/api/v1/sensors/:id/debug', (c) => {
    const limit = queryNumber(c, 'limit', 50, 500);
    const s = findSensor(c);
    return c.json({
      device_id: s.device_id,
      first_seen: seconds(s.first_seen_ms),
      last_seen: seconds(s.last_seen_ms),
      last_payload: JSON.parse(s.last_payload),
      reports: store
        .payloads(s.device_id, limit)
        .map((r) => ({ t: seconds(r.received_at_ms), payload: JSON.parse(r.payload) })),
    });
  });

  app.patch('/api/v1/sensors/:id', async (c) => {
    const name = text(object(await json(c), 'body'), 'display_name', 48);
    store.rename(findSensor(c).device_id, name?.trim() || null);
    return c.json(sensorJson(findSensor(c)));
  });

  app.delete('/api/v1/sensors/:id', (c) => {
    store.deleteSensor(c.req.param('id'));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- app: setting up a sensor

  app.post('/api/v1/device-tokens', async (c) => {
    const label = text(object(await json(c), 'body'), 'label', 48);
    const token = randomBytes(24).toString('base64url');
    store.addDeviceToken(token, label, now());
    // cert_pem is for servers with their own certificate; Cloudflare has a public one.
    return c.json({ token, ingest_url: ingestUrl(c), cert_pem: null });
  });

  /** The app asks this every few seconds during setup, to see the first report arrive. */
  app.get('/api/v1/device-tokens/:token', (c) => {
    const found = store.deviceToken(c.req.param('token'), now());
    if (!found) throw refuse(404, 'unknown token');
    const sensor = found.deviceId ? store.sensor(found.deviceId) : undefined;
    return c.json({ device_id: found.deviceId, sensor: sensor ? sensorJson(sensor) : null });
  });

  // ---------------------------------------------------------------- app: notifications and info

  app.post('/api/v1/push', async (c) => {
    const body = object(await json(c), 'body');
    const token = text(body, 'apns_token', 200);
    if (!token || !/^[0-9a-f]{32,200}$/i.test(token)) throw new InvalidInput('apns_token is not valid');
    store.addPhone(token.toLowerCase(), flag(body, 'sandbox') ?? false, now());
    return c.json({ ok: true, push_configured: o.pushConfigured });
  });

  app.delete('/api/v1/push/:token', (c) => {
    store.deletePhone(c.req.param('token').toLowerCase());
    return c.json({ ok: true });
  });

  app.get('/api/v1/info', (c) =>
    c.json({
      version: packageJson.version,
      public_url: origin(c),
      ingest_url: ingestUrl(c),
      push_configured: o.pushConfigured,
      stale_after_min: o.staleAfterMin,
    }),
  );

  // ---------------------------------------------------------------- your computer: firmware updates

  /** The body is the .bin file. Replaces the version that was offered before. */
  app.put('/api/v1/firmware/:board/:version', async (c) => {
    const image = new Uint8Array(await c.req.arrayBuffer());
    const firmware = checkFirmware({ ...c.req.param(), ...c.req.query() }, image);
    store.putFirmware(firmware, image);
    return c.json({ ok: true, firmware });
  });

  /** Stops offering an update. Sensors that already have it keep it. */
  app.delete('/api/v1/firmware/:board', (c) => {
    store.deleteFirmware(c.req.param('board'));
    return c.json({ ok: true });
  });

  return app;
}

async function json(c: Context): Promise<unknown> {
  const raw = await c.req.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw new InvalidInput('the message is not valid JSON');
  }
}

function queryNumber(c: Context, key: string, fallback: number, max: number): number {
  const raw = c.req.query(key);
  if (raw === undefined) return fallback;
  const n = raw === '' ? Number.NaN : Number(raw);
  if (!isWhole(n, 1, max)) throw new InvalidInput(`${key} must be a whole number from 1 to ${max}`);
  return n;
}
