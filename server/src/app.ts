/** The HTTP side: who may call what, checking input, and the JSON the sensors and the app expect. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import rateLimit from '@fastify/rate-limit';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyRequest,
  LogController,
} from 'fastify';
import packageJson from '../package.json' with { type: 'json' };
import { flag, InvalidInput, isWhole, object, text } from './check.ts';
import { newestFirmware, updateFor } from './firmware.ts';
import { alertMessage, sensorName } from './messages.ts';
import type { Notification } from './push.ts';
import { parseReport } from './report.ts';
import type { SensorRow, Store } from './store.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Who may use this route. Left out means only the app. */
    access?: 'app' | 'sensor' | 'public';
  }
  interface FastifyRequest {
    /** Set on sensor routes, after the token was checked. */
    sensorToken: string;
    /** For the log. */
    deviceId: string | null;
  }
}

export interface AppOptions {
  store: Store;
  appKey: string;
  publicUrl: string;
  /** Our own certificate, which sensors must be told to trust. null: a public certificate. */
  certPem: string | null;
  dataDir: string;
  staleAfterMin: number;
  /** Read the caller's address from the proxy's header. Only used for the request limit. */
  behindProxy: boolean;
  rateLimitPerMin: number;
  pushConfigured: boolean;
  /** Must return at once: a waiting sensor keeps its radio on. */
  notify: (n: Notification) => void;
  now?: () => number;
  log?: boolean;
  https?: { cert: string; key: string };
}

class HttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** A full day of history is about 2.5 kB. */
const BODY_LIMIT = 16 * 1024;
const MAX_HOURS = 9600;
/** Where a proxy on the same machine, in Docker or inside a hosting platform connects from. */
const PRIVATE_ADDRESSES = ['loopback', 'linklocal', 'uniquelocal', '100.64.0.0/10'];

const digest = (s: string) => createHash('sha256').update(s).digest();
const bearer = (r: FastifyRequest) => /^Bearer (.+)$/.exec(r.headers.authorization ?? '')?.[1] ?? '';
const seconds = (ms: number) => ms / 1000;

export async function createApp(o: AppOptions): Promise<FastifyInstance> {
  const { store } = o;
  const now = o.now ?? Date.now;
  const appKeyDigest = digest(o.appKey);
  const ingestUrl = `${o.publicUrl}/api/stem`;

  const app = Fastify({
    logger: o.log ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: BODY_LIMIT,
    requestTimeout: 30_000,
    trustProxy: o.behindProxy ? PRIVATE_ADDRESSES : false,
    routerOptions: { maxParamLength: 200 },
    ...(o.https ? { https: { ...o.https, minVersion: 'TLSv1.2' } } : {}),
  }) as unknown as FastifyInstance;
  const warn = (message: string) => app.log.warn(message);

  // ---------------------------------------------------------------- for every request

  app.decorateRequest('sensorToken', '');
  app.decorateRequest('deviceId', null);

  // Before the access check, so that guessing keys is limited too.
  await app.register(rateLimit, { global: false });
  const limit = app.rateLimit({ max: o.rateLimitPerMin, timeWindow: 60_000 });
  app.addHook('onRequest', async function (request, reply) {
    if (request.routeOptions.url !== '/healthz') await limit.call(this, request, reply);
  });

  app.addHook('onRequest', async (request) => {
    if (request.is404) return;
    const access = request.routeOptions.config.access ?? 'app';
    if (access === 'app' && !timingSafeEqual(digest(bearer(request)), appKeyDigest)) {
      throw new HttpError(401, 'wrong app key');
    }
    if (access === 'sensor') {
      const header = request.headers['x-device-token'];
      const token = typeof header === 'string' && header ? header : bearer(request);
      if (!token || !store.deviceToken(token, now())) throw new HttpError(401, 'unknown device token');
      request.sensorToken = token;
    }
  });

  // The route pattern and not the address, because an address can contain a token.
  app.addHook('onResponse', async (request, reply) => {
    const route = request.is404 ? 'unknown' : request.routeOptions.url;
    const line = {
      method: request.method,
      route,
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
      ...(request.deviceId ? { device_id: request.deviceId } : {}),
    };
    if (route === '/healthz') request.log.debug(line, 'request');
    else request.log.info(line, 'request');
  });

  app.setNotFoundHandler(async (_request, reply) => reply.code(404).send({ error: 'not found' }));

  app.setErrorHandler<FastifyError | HttpError | InvalidInput>(async (error, request, reply) => {
    const status = error instanceof InvalidInput ? 400 : (error.statusCode ?? 500);
    if (status >= 500) {
      request.log.error(error);
      return reply.code(500).send({ error: 'internal error' });
    }
    request.log.info({ status, reason: error.message }, 'refused');
    return reply.code(status).send({ error: error.message });
  });

  app.get('/healthz', { config: { access: 'public' } }, async (request, reply) => {
    try {
      store.ping();
      return { ok: true };
    } catch (e) {
      request.log.error(e);
      return reply.code(503).send({ ok: false });
    }
  });

  // ---------------------------------------------------------------- sensors

  app.post('/api/stem', { config: { access: 'sensor' } }, async (request) => {
    const report = parseReport(request.body);
    request.deviceId = report.deviceId;
    const time = now();
    const owner = store.deviceToken(request.sensorToken, time);
    if (!owner) throw new HttpError(401, 'unknown device token');
    if (owner.deviceId && owner.deviceId !== report.deviceId) {
      throw new HttpError(403, 'this token belongs to another sensor');
    }
    const alerts = store.saveReport(report, request.body, request.sensorToken, time);
    const sensor = store.sensor(report.deviceId);
    for (const kind of alerts) if (sensor) o.notify(alertMessage(kind, sensor, report));

    // The report is stored, so trouble with an update file must not make the sensor send it again.
    const update = await updateFor(o.dataDir, report, warn).catch((e) => {
      request.log.error(e);
      return null;
    });
    return update ? { ok: true, update } : { ok: true };
  });

  app.get<{ Params: { board: string; version: string } }>(
    '/api/stem/firmware/:board/:version',
    { config: { access: 'sensor' } },
    async (request, reply) => {
      const newest = await newestFirmware(o.dataDir, request.params.board, warn);
      if (newest?.offer.version !== request.params.version) throw new HttpError(404, 'no such firmware');
      return reply.type('application/octet-stream').send(newest.image);
    },
  );

  // ---------------------------------------------------------------- app: sensors

  interface ById {
    Params: { id: string };
    Querystring: Record<string, unknown>;
  }

  const findSensor = (request: FastifyRequest<ById>): SensorRow => {
    const sensor = store.sensor(request.params.id);
    if (!sensor) throw new HttpError(404, 'unknown sensor');
    request.deviceId = sensor.device_id;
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

  app.get('/api/v1/sensors', async () => ({
    sensors: store.sensors().map(sensorJson),
    server_time: seconds(now()),
    stale_after_min: o.staleAfterMin,
  }));

  app.get<ById>('/api/v1/sensors/:id', async (request) => sensorJson(findSensor(request)));

  app.get<ById>('/api/v1/sensors/:id/history', async (request) => {
    const hours = queryNumber(request.query, 'hours', 168, MAX_HOURS);
    const { readings, reports } = store.history(findSensor(request).device_id, now() - hours * 3_600_000);
    return {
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
    };
  });

  app.get<ById>('/api/v1/sensors/:id/debug', async (request) => {
    const limit = queryNumber(request.query, 'limit', 50, 500);
    const s = findSensor(request);
    return {
      device_id: s.device_id,
      first_seen: seconds(s.first_seen_ms),
      last_seen: seconds(s.last_seen_ms),
      last_payload: JSON.parse(s.last_payload),
      reports: store
        .payloads(s.device_id, limit)
        .map((r) => ({ t: seconds(r.received_at_ms), payload: JSON.parse(r.payload) })),
    };
  });

  app.patch<ById>('/api/v1/sensors/:id', async (request) => {
    const name = text(object(request.body, 'body'), 'display_name', 48);
    store.rename(findSensor(request).device_id, name?.trim() || null);
    return sensorJson(findSensor(request));
  });

  app.delete<ById>('/api/v1/sensors/:id', async (request) => {
    store.deleteSensor(request.params.id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- app: setting up a sensor

  app.post('/api/v1/device-tokens', async (request) => {
    const label = text(object(request.body, 'body'), 'label', 48);
    const token = randomBytes(24).toString('base64url');
    store.addDeviceToken(token, label, now());
    return { token, ingest_url: ingestUrl, cert_pem: o.certPem };
  });

  /** The app asks this every few seconds during setup, to see the first report arrive. */
  app.get<{ Params: { token: string } }>('/api/v1/device-tokens/:token', async (request) => {
    const found = store.deviceToken(request.params.token, now());
    if (!found) throw new HttpError(404, 'unknown token');
    const sensor = found.deviceId ? store.sensor(found.deviceId) : undefined;
    return { device_id: found.deviceId, sensor: sensor ? sensorJson(sensor) : null };
  });

  // ---------------------------------------------------------------- app: notifications and info

  app.post('/api/v1/push', async (request) => {
    const body = object(request.body, 'body');
    const token = text(body, 'apns_token', 200);
    if (!token || !/^[0-9a-f]{32,200}$/i.test(token)) throw new InvalidInput('apns_token is not valid');
    store.addPhone(token.toLowerCase(), flag(body, 'sandbox') ?? false, now());
    return { ok: true, push_configured: o.pushConfigured };
  });

  app.delete<{ Params: { token: string } }>('/api/v1/push/:token', async (request) => {
    store.deletePhone(request.params.token.toLowerCase());
    return { ok: true };
  });

  app.get('/api/v1/info', async () => ({
    version: packageJson.version,
    public_url: o.publicUrl,
    ingest_url: ingestUrl,
    push_configured: o.pushConfigured,
    stale_after_min: o.staleAfterMin,
  }));

  return app;
}

function queryNumber(query: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const raw = query[key];
  if (raw === undefined) return fallback;
  const n = typeof raw === 'string' && raw !== '' ? Number(raw) : Number.NaN;
  if (!isWhole(n, 1, max)) throw new InvalidInput(`${key} must be a whole number from 1 to ${max}`);
  return n;
}
