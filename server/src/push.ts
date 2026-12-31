/** Notifications to iPhones through Apple's push service (APNs). */
import { createPrivateKey, type KeyObject, sign } from 'node:crypto';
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
  warn: (message: string) => void;
  /** Cloudflare's fetch speaks HTTP/2 with Apple, which accepts nothing else. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Waiting times before each new try. */
  retryDelaysMs?: number[];
}

/** Apple wants a new token at least every 60 minutes and at most every 20. */
const TOKEN_LIFE_MS = 40 * 60_000;

export class ApnsPusher {
  readonly #config: ApnsConfig;
  readonly #key: KeyObject;
  readonly #store: Pick<Store, 'phones' | 'deletePhone'>;
  readonly #options: Required<Options>;
  #token = { value: '', madeAt: 0 };

  constructor(config: ApnsConfig, store: Pick<Store, 'phones' | 'deletePhone'>, options: Options) {
    this.#config = config;
    this.#key = createPrivateKey(config.keyPem);
    this.#store = store;
    this.#options = {
      fetch: (url, init) => fetch(url, init),
      retryDelaysMs: [2_000, 15_000, 60_000],
      ...options,
    };
  }

  /** Never throws: a failed notification must not disturb the server. */
  async send(n: Notification): Promise<void> {
    await Promise.all(this.#store.phones().map((phone) => this.#sendTo(phone, n)));
  }

  async #sendTo(phone: Phone, n: Notification): Promise<void> {
    let problem = '';
    for (const delay of [0, ...this.#options.retryDelaysMs]) {
      if (delay > 0) await sleep(delay);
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
    const host = phone.sandbox ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
    const response = await this.#options.fetch(`https://${host}/3/device/${phone.apnsToken}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${this.#authToken()}`,
        'apns-topic': this.#config.topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        // If a try did arrive after all, the next one replaces it instead of showing twice.
        'apns-collapse-id': `${n.deviceId}-${n.kind}`,
      },
      body: JSON.stringify({
        aps: { alert: { title: n.title, body: n.body }, sound: 'default', 'thread-id': n.deviceId },
        device_id: n.deviceId,
        kind: n.kind,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return { status: response.status, reason: reasonIn(await response.text()) };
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
