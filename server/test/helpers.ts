import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import type { Notification } from '../src/push.ts';
import { type SqlDatabase, Store } from '../src/store.ts';

export const APP_KEY = 'test-app-key-with-enough-length';
export const DEVICE = 'a1b2c3d4e5f6';
export const NOW = Date.UTC(2026, 11, 31, 12);
export const MINUTE = 60_000;
export const appAuth = { authorization: `Bearer ${APP_KEY}` };

export type Json = Record<string, unknown>;

export function fixture(version: '1.0.0' | '1.9.1'): Json {
  return JSON.parse(readFileSync(new URL(`./fixtures/report-fw-${version}.json`, import.meta.url), 'utf8'));
}

/**
 * Node's SQLite in the shape of a Durable Object's storage, so that these tests are quick. cloudflare.test.ts uses
 * the real thing.
 */
function likeDurableObject(db: DatabaseSync): SqlDatabase {
  const exec = (sql: string, ...values: (string | number | null | Uint8Array)[]) => {
    if (values.length === 0 && sql.includes(';')) db.exec(sql);
    const rows = values.length === 0 && sql.includes(';') ? [] : db.prepare(sql).all(...values);
    return { toArray: () => rows };
  };
  return {
    sql: { exec: exec as unknown as SqlDatabase['sql']['exec'] },
    transactionSync: (work) => {
      db.exec('BEGIN');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

interface Request {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  payload?: unknown;
}

const asText = (v: unknown) => (v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v));

/** The real app with a real database. Only Apple's push service and the clock are replaced. */
export async function setup(t: TestContext, options: { rateLimitPerMin?: number } = {}) {
  const clock = { now: NOW };
  const sent: Notification[] = [];
  const logged: string[] = [];
  const db = new DatabaseSync(':memory:');
  const store = new Store(likeDurableObject(db));
  const hono = createApp({
    store,
    appKey: APP_KEY,
    staleAfterMin: 390,
    log: (level, message, fields) => void logged.push(JSON.stringify({ level, message, ...fields })),
    rateLimitPerMin: options.rateLimitPerMin ?? 10_000,
    pushConfigured: false,
    notify: (n) => void sent.push(n),
    now: () => clock.now,
  });
  t.after(() => db.isOpen && db.close());

  /** Sends a request through the real routing, without a network. */
  const inject = async (r: Request | string) => {
    const { method = 'GET', url, headers = {}, payload } = typeof r === 'string' ? { url: r } : r;
    const body = payload instanceof Uint8Array ? new Uint8Array(payload) : asText(payload);
    const response = await hono.request(`https://stem.example.com${url}`, { method, headers, body });
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      statusCode: response.status,
      headers: Object.fromEntries(response.headers),
      body: bytes.toString(),
      json: () => JSON.parse(bytes.toString()),
    };
  };
  const app = { inject };

  const get = async (url: string) => {
    const r = await app.inject({ url, headers: appAuth });
    return { status: r.statusCode, body: r.json() };
  };
  const newToken = async (): Promise<string> => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/device-tokens',
      headers: appAuth,
      payload: {},
    });
    return r.json().token;
  };
  const report = async (token: string, payload: unknown) => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/stem',
      headers: { 'x-device-token': token, 'content-type': 'application/json' },
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
    return { status: r.statusCode, body: r.json(), headers: r.headers };
  };
  return { app, db, store, clock, sent, logged, get, newToken, report };
}
