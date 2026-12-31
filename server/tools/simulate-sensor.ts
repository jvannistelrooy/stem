/**
 * A pretend Stem sensor, to try the server without hardware. It behaves like firmware 1.9.1: it measures every
 * 15 minutes, sends what it measured since the last successful report, and has no idea of the date.
 *
 *   npm run simulate -- --server http://localhost:8080 --key <app key> [--cert data/tls_cert.pem] [--reports 5]
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { parseArgs } from 'node:util';

interface Reply {
  status: number;
  body: Record<string, unknown>;
}

function post(
  url: string,
  headers: Record<string, string>,
  body: object,
  caPem?: string | null,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const secure = url.startsWith('https:');
    const options = {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      timeout: 6000,
      ...(secure && caPem ? { ca: caPem } : {}),
    };
    const req = (secure ? httpsRequest : httpRequest)(url, options, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => {
        text += d;
      });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text) });
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

export class SimulatedSensor {
  readonly deviceId: string;
  moisturePct = 60;
  batteryV = 4.05;
  readonly #to: { url: string; token: string; caPem?: string | null };
  #uptimeS = 60;
  #seq = 0;
  #measured: { atS: number; pct: number }[] = [];

  constructor(to: { url: string; token: string; caPem?: string | null; deviceId?: string }) {
    this.#to = to;
    this.deviceId = to.deviceId ?? randomBytes(6).toString('hex');
    this.#measure();
  }

  #measure(): void {
    this.#measured.push({ atS: this.#uptimeS, pct: Math.round(this.moisturePct) });
    this.#measured = this.#measured.slice(-96);
  }

  /** Lets time pass for the sensor: one measurement every 15 minutes. */
  advance(durationS: number, dryingPctPerHour = 0.5): void {
    for (let passed = 900; passed <= durationS; passed += 900) {
      this.#uptimeS += 900;
      this.moisturePct = Math.max(0, this.moisturePct - dryingPctPerHour / 4);
      this.#measure();
    }
  }

  async report(): Promise<Reply> {
    const pct = Math.round(this.moisturePct);
    const rawMv = (p: number) => Math.round(1576 - (p / 100) * 696);
    const { url, token, caPem } = this.#to;
    const reply = await post(
      url,
      { authorization: `Bearer ${token}`, 'x-device-token': token, 'user-agent': 'stem/1.9.1' },
      {
        device_id: this.deviceId,
        name: 'Simulated plant',
        fw: '1.9.1',
        board: 'xiao_c6',
        update: 'none',
        seq: ++this.#seq,
        moisture_pct: pct,
        raw_mv: rawMv(pct),
        reading_valid: true,
        needs_water: pct < 30,
        dry_threshold_pct: 30,
        calibrated: true,
        cal_mode: 'auto',
        cal_learned: true,
        cal_dry_mv: 1576,
        cal_wet_mv: 880,
        in_soil: true,
        battery_v: this.batteryV,
        battery_pct: 90,
        low_battery: this.batteryV < 3.6,
        charging: false,
        usb_power: false,
        rssi: -61,
        wake: 'timer',
        trigger: 'interval',
        boot_count: this.#measured.length,
        uptime_s: this.#uptimeS,
        last_error: 'ok',
        history: this.#measured.map((m) => [this.#uptimeS - m.atS, m.pct, rawMv(m.pct)]),
      },
      caPem,
    );
    if (reply.status >= 200 && reply.status < 300) this.#measured = [];
    return reply;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      server: { type: 'string', default: 'http://localhost:8080' },
      key: { type: 'string' },
      cert: { type: 'string' },
      reports: { type: 'string', default: '5' },
    },
  });
  if (!values.key) throw new Error('--key <app key> is missing');
  const caPem = values.cert ? readFileSync(values.cert, 'utf8') : null;
  const headers = { authorization: `Bearer ${values.key}` };
  const created = await post(`${values.server}/api/v1/device-tokens`, headers, { label: 'simulator' }, caPem);
  if (created.status !== 200)
    throw new Error(`the server answered ${created.status}: ${JSON.stringify(created.body)}`);
  const token = String(created.body.token);

  const sensor = new SimulatedSensor({ url: `${values.server}/api/stem`, token, caPem });
  sensor.moisturePct = 36;
  for (let i = 0; i < Number(values.reports); i++) {
    // Two hours of drying per report. Real time doesn't pass, so in the app these readings lie on top of each other.
    if (i > 0) sensor.advance(7200, 1);
    const { status, body } = await sensor.report();
    console.log(
      `${sensor.deviceId} ${Math.round(sensor.moisturePct)} % -> ${status} ${JSON.stringify(body)}`,
    );
  }
}

if (import.meta.main) await main();
