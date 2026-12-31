/** Starts the server: npm start */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from './app.ts';
import { ConfigError, loadAppKey, loadConfig } from './config.ts';
import { backupIfDue, sweep } from './jobs.ts';
import { ApnsPusher, type Notification } from './push.ts';
import { Store } from './store.ts';
import { ownCertificate } from './tls.ts';

const JOBS_EVERY_MS = 10 * 60_000;

async function main(): Promise<void> {
  process.umask(0o077); // everything we write is private
  const config = loadConfig(process.env);
  const { dataDir } = config;
  mkdirSync(dataDir, { recursive: true });
  const appKey = loadAppKey(dataDir, config.appKey, { create: true });
  const own =
    config.tls === 'own' ? await ownCertificate(dataDir, config.publicHost, { create: true }) : null;
  const store = new Store(join(dataDir, 'server.db'));

  const pusher = config.apns && new ApnsPusher(config.apns, store, { warn: (m) => app.log.warn(m) });
  const sendingNow = new Set<Promise<void>>();
  const notify = (n: Notification) => {
    app.log.info({ device_id: n.deviceId, kind: n.kind, push: pusher !== null }, 'notification');
    const sending = pusher?.send(n).catch((e) => app.log.error(e));
    if (!sending) return;
    sendingNow.add(sending);
    sending.finally(() => sendingNow.delete(sending));
  };

  const app = await createApp({
    store,
    appKey,
    publicUrl: config.publicUrl,
    certPem: own?.cert ?? null,
    dataDir,
    staleAfterMin: config.staleAfterMin,
    behindProxy: config.tls === 'proxy',
    rateLimitPerMin: config.rateLimitPerMin,
    pushConfigured: pusher !== null,
    notify,
    log: true,
    ...(own ? { https: { cert: own.cert, key: own.key } } : {}),
  });

  const startedAt = Date.now();
  const jobs = () => {
    const now = Date.now();
    const { staleAfterMin, retentionDays } = config;
    try {
      sweep({ store, notify, now, startedAt, staleAfterMin, retentionDays });
      const backup = backupIfDue(store, dataDir, config.backupsToKeep, now);
      if (backup) app.log.info({ backup }, 'backup made');
    } catch (e) {
      app.log.error(e); // try again next time
    }
  };

  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    await app.close();
    // Give notifications that are on their way a moment to arrive.
    await Promise.race([Promise.all(sendingNow), sleep(5_000)]);
    store.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  await app.listen({ host: config.host, port: config.port });
  jobs();
  timer = setInterval(jobs, JOBS_EVERY_MS);
  app.log.info({ public_url: config.publicUrl, port: config.port, tls: config.tls }, 'ready');
}

main().catch((e) => {
  console.error(e instanceof ConfigError ? `Configuration problem:\n${e.message}` : e);
  process.exit(1);
});
