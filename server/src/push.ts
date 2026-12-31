/** Notifications to iPhones through Apple's push service (APNs, HTTP/2 with a signed token). */
import { createPrivateKey, type KeyObject, sign } from 'node:crypto';
import { type ClientHttp2Session, connect } from 'node:http2';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ApnsConfig } from './config.ts';
import type { Phone, Store } from './store.ts';

export interface Notification {
  deviceId: string;
  kind: 'needs_water' | 'low_battery' | 'offline';
  title: string;
  body: string;
}

interface Options {
  origin: (phone: Phone) => string;
  /** Waiting times before each new try. */
  retryDelaysMs: number[];
  warn: (message: string) => void;
}

const TIMEOUT_MS = 10_000;
/** Apple wants a new token at least every 60 minutes and at most every 20. */
const TOKEN_LIFE_MS = 40 * 60_000;

const appleOrigin = (phone: Phone) =>
  phone.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';

export class ApnsPusher {
  readonly #config: ApnsConfig;
  readonly #key: KeyObject;
  readonly #store: Store;
  readonly #options: Options;
  #token = { value: '', madeAt: 0 };

  constructor(config: ApnsConfig, store: Store, options: Partial<Options> & Pick<Options, 'warn'>) {
    this.#config = config;
    this.#key = createPrivateKey(config.keyPem);
    this.#store = store;
    this.#options = { origin: appleOrigin, retryDelaysMs: [2_000, 15_000, 60_000], ...options };
  }

  /** Never throws: a failed notification must not disturb the server. */
  async send(n: Notification): Promise<void> {
    await Promise.all(this.#store.phones().map((phone) => this.#sendTo(phone, n)));
  }

  async #sendTo(phone: Phone, n: Notification): Promise<void> {
    let problem = '';
    for (const delay of [0, ...this.#options.retryDelaysMs]) {
      // unref: waiting for another try doesn't keep a stopping server alive.
      if (delay > 0) await sleep(delay, undefined, { ref: false });
      try {
        const { status, reason } = await this.#post(phone, n);
        if (status === 200) return;
        if (status === 410 || reason === 'BadDeviceToken') {
          this.#store.deletePhone(phone.apnsToken);
          return;
        }
        problem = `${status} ${reason}`;
        if (status !== 429 && status < 500) break;
      } catch (e) {
        problem = e instanceof Error ? e.message : String(e);
      }
    }
    this.#options.warn(`notification "${n.kind}" for ${n.deviceId} was not delivered: ${problem}`);
  }

  async #post(phone: Phone, n: Notification): Promise<{ status: number; reason: string }> {
    let session: ClientHttp2Session | undefined;
    try {
      return await new Promise((resolve, reject) => {
        session = connect(this.#options.origin(phone));
        session.on('error', reject);
        session.setTimeout(TIMEOUT_MS, () => reject(new Error('timeout')));
        const request = session.request({
          ':method': 'POST',
          ':path': `/3/device/${phone.apnsToken}`,
          authorization: `bearer ${this.#authToken()}`,
          'apns-topic': this.#config.topic,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          // If a try did arrive after all, the next one replaces it instead of showing twice.
          'apns-collapse-id': `${n.deviceId}-${n.kind}`,
        });
        let status = 0;
        let text = '';
        request.setEncoding('utf8');
        request.on('response', (h) => {
          status = Number(h[':status']);
        });
        request.on('data', (d: string) => {
          text += d;
        });
        request.on('error', reject);
        request.on('close', () => reject(new Error('connection closed')));
        request.on('end', () => resolve({ status, reason: reasonIn(text) }));
        request.end(
          JSON.stringify({
            aps: { alert: { title: n.title, body: n.body }, sound: 'default', 'thread-id': n.deviceId },
            device_id: n.deviceId,
            kind: n.kind,
          }),
        );
      });
    } finally {
      session?.destroy();
    }
  }

  #authToken(): string {
    if (Date.now() - this.#token.madeAt > TOKEN_LIFE_MS) {
      const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const madeAt = Date.now();
      const content = `${encode({ alg: 'ES256', kid: this.#config.keyId })}.${encode({
        iss: this.#config.teamId,
        iat: Math.floor(madeAt / 1000),
      })}`;
      const signature = sign('sha256', Buffer.from(content), { key: this.#key, dsaEncoding: 'ieee-p1363' });
      this.#token = { value: `${content}.${signature.toString('base64url')}`, madeAt };
    }
    return this.#token.value;
  }
}

function reasonIn(text: string): string {
  try {
    return String(JSON.parse(text).reason ?? '');
  } catch {
    return '';
  }
}
