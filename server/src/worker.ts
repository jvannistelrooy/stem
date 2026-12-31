/**
 * The Cloudflare side. The Worker receives every request and passes it to one Durable Object: the single place where
 * the data lives (SQLite), so everything happens in order and needs no other database.
 */
import { DurableObject } from 'cloudflare:workers';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { sweep } from './jobs.ts';
import { errorText, consoleLog as log } from './log.ts';
import { ApnsPusher, type Notification } from './push.ts';
import { Store } from './store.ts';

/** The binding from wrangler.jsonc, and the settings from .env.example as text. */
interface Env {
  STEM: DurableObjectNamespace<StemServer>;
  [setting: string]: unknown;
}

export class StemServer extends DurableObject<Env> {
  readonly #server: ReturnType<typeof start>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#server = start(ctx, env);
  }

  override fetch(request: Request): Response | Promise<Response> {
    return this.#server.app.fetch(request);
  }

  sweep(): void {
    this.#server.sweep();
  }
}

function start(ctx: DurableObjectState, env: Env) {
  const config = loadConfig(env);
  const store = new Store(ctx.storage);
  const pusher = config.apns && new ApnsPusher(config.apns, store, { warn: (m) => log('warn', m) });
  const notify = (n: Notification) => {
    log('info', 'notification', { device_id: n.deviceId, kind: n.kind, push: pusher !== null });
    if (pusher) ctx.waitUntil(pusher.send(n)); // after the sensor has its answer
  };
  return {
    app: createApp({ ...config, store, pushConfigured: pusher !== null, notify, log }),
    sweep: () => sweep({ ...config, store, notify, now: Date.now() }),
  };
}

const server = (env: Env) => env.STEM.getByName('main');

export default {
  async fetch(request, env) {
    try {
      return await server(env).fetch(request);
    } catch (e) {
      // Such as a wrong setting. The caller learns nothing, the log says what.
      log('error', 'server unavailable', { error: errorText(e) });
      return Response.json({ error: 'internal error' }, { status: 500 });
    }
  },
  async scheduled(_event, env) {
    await server(env).sweep();
  },
} satisfies ExportedHandler<Env>;
