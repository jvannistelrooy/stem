/** Work that runs every few minutes: offline alerts, deleting old data and backups. */
import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { offlineMessage } from './messages.ts';
import type { Notification } from './push.ts';
import type { Store } from './store.ts';

const DAY_MS = 86_400_000;

export function sweep(o: {
  store: Store;
  notify: (n: Notification) => void;
  now: number;
  startedAt: number;
  staleAfterMin: number;
  retentionDays: number;
}): void {
  const silentSince = o.now - o.staleAfterMin * 60_000;
  // After downtime of the server itself, first give every sensor the time to report again.
  if (o.startedAt <= silentSince) {
    for (const s of o.store.takeNewlySilent(silentSince)) o.notify(offlineMessage(s, o.now));
  }
  o.store.deleteOlderThan(o.now - o.retentionDays * DAY_MS, o.now);
}

/** One backup per day in <data>/backups. Returns the new file, or null when there was nothing to do. */
export function backupIfDue(store: Store, dataDir: string, keep: number, now: number): string | null {
  if (keep === 0) return null;
  const dir = join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = `server-${new Date(now).toISOString().slice(0, 10)}.db`;
  const existing = readdirSync(dir).filter((f) => /^server-\d{4}-\d\d-\d\d\.db$/.test(f));
  if (existing.includes(name)) return null;

  const unfinished = join(dir, 'unfinished.tmp');
  rmSync(unfinished, { force: true });
  store.backupTo(unfinished);
  renameSync(unfinished, join(dir, name));
  for (const old of [...existing, name].sort().slice(0, -keep)) rmSync(join(dir, old));
  return join(dir, name);
}
