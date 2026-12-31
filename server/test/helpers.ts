import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import type { Notification } from '../src/push.ts';
import { Store } from '../src/store.ts';

export const APP_KEY = 'test-app-key-with-enough-length';
export const DEVICE = 'a1b2c3d4e5f6';
export const NOW = Date.UTC(2026, 11, 31, 12);
export const MINUTE = 60_000;
export const appAuth = { authorization: `Bearer ${APP_KEY}` };

export type Json = Record<string, unknown>;

export function fixture(version: '1.0.0' | '1.9.1'): Json {
  return JSON.parse(readFileSync(new URL(`./fixtures/report-fw-${version}.json`, import.meta.url), 'utf8'));
}

export function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'stem-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The real app with a real database on disk. Only Apple's push service and the clock are replaced. */
export async function setup(t: TestContext, options: { rateLimitPerMin?: number; certPem?: string } = {}) {
  const dataDir = tempDir(t);
  const clock = { now: NOW };
  const sent: Notification[] = [];
  const store = new Store(join(dataDir, 'server.db'));
  const app = await createApp({
    store,
    appKey: APP_KEY,
    publicUrl: 'https://stem.example.com',
    certPem: options.certPem ?? null,
    dataDir,
    staleAfterMin: 390,
    behindProxy: true,
    rateLimitPerMin: options.rateLimitPerMin ?? 10_000,
    pushConfigured: false,
    notify: (n) => void sent.push(n),
    now: () => clock.now,
  });
  t.after(async () => {
    await app.close();
    store.close();
  });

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
  return { app, store, clock, sent, dataDir, get, newToken, report };
}
