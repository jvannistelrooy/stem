/** Work that runs every 10 minutes: offline alerts and deleting old data. */
import { offlineMessage } from './messages.ts';
import type { Notification } from './push.ts';
import type { Store } from './store.ts';

export const SWEEP_EVERY_MS = 10 * 60_000;

export function sweep(o: {
  store: Store;
  notify: (n: Notification) => void;
  now: number;
  staleAfterMin: number;
  retentionDays: number;
}): void {
  const silentSince = o.now - o.staleAfterMin * 60_000;
  // After downtime of the server itself, first give every sensor the time to report again.
  if (o.store.upSince(o.now, 3 * SWEEP_EVERY_MS) <= silentSince) {
    for (const s of o.store.takeNewlySilent(silentSince)) o.notify(offlineMessage(s, o.now));
  }
  o.store.deleteOlderThan(o.now - o.retentionDays * 86_400_000, o.now);
}
