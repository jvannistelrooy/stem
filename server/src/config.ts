/** Settings from environment variables, checked once at startup. See .env.example. */
import { createPrivateKey, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';

export interface ApnsConfig {
  keyPem: string;
  keyId: string;
  teamId: string;
  topic: string;
}

export interface Config {
  /** Address that sensors and phones use, without a slash at the end. */
  publicUrl: string;
  /** Host name or IP address in publicUrl. */
  publicHost: string;
  host: string;
  port: number;
  /** proxy: something in front of this server handles HTTPS. own: the server does, with its own certificate. */
  tls: 'proxy' | 'own';
  dataDir: string;
  appKey: string | null;
  staleAfterMin: number;
  retentionDays: number;
  backupsToKeep: number;
  rateLimitPerMin: number;
  apns: ApnsConfig | null;
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];
  const whole = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name] || String(fallback);
    const n = Number(raw);
    if (/^\d+$/.test(raw) && n >= min && n <= max) return n;
    problems.push(`${name} must be a whole number from ${min} to ${max}`);
    return fallback;
  };

  const tls = env.STEM_TLS || 'proxy';
  if (tls !== 'proxy' && tls !== 'own') problems.push('STEM_TLS must be "proxy" or "own"');

  const url = URL.canParse(env.STEM_PUBLIC_URL ?? '') ? new URL(env.STEM_PUBLIC_URL as string) : null;
  const publicHost = url?.hostname.replace(/^\[|\]$/g, '') ?? '';
  if (url?.protocol !== 'https:') {
    problems.push(
      'STEM_PUBLIC_URL must be the https:// address that sensors and phones use, such as https://stem.example.com',
    );
  } else if (url.pathname !== '/' || url.search || url.hash || url.username) {
    problems.push('STEM_PUBLIC_URL must not have a path or anything else after the host name');
  } else if (tls === 'proxy' && isIP(publicHost)) {
    problems.push(
      'STEM_PUBLIC_URL is an IP address, for which no public certificate exists: use a domain name or set STEM_TLS=own',
    );
  }

  const appKey = env.STEM_APP_KEY || null;
  if (appKey && appKey.length < 24) problems.push('STEM_APP_KEY must have at least 24 characters');

  const config: Config = {
    publicUrl: url?.origin ?? '',
    publicHost,
    host: env.STEM_HOST || '0.0.0.0',
    port: whole('PORT', tls === 'own' ? Number(url?.port || 443) : 8080, 1, 65_535),
    tls: tls === 'own' ? 'own' : 'proxy',
    dataDir: env.STEM_DATA_DIR || './data',
    appKey,
    staleAfterMin: whole('STEM_STALE_MIN', 390, 1, 100_000),
    retentionDays: whole('STEM_RETENTION_DAYS', 400, 1, 3650),
    backupsToKeep: whole('STEM_BACKUPS', 7, 0, 365),
    rateLimitPerMin: whole('STEM_RATE_LIMIT', 120, 10, 100_000),
    apns: loadApns(env, problems),
  };
  if (problems.length > 0) throw new ConfigError(problems.join('\n'));
  return config;
}

function loadApns(env: NodeJS.ProcessEnv, problems: string[]): ApnsConfig | null {
  const names = ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_TOPIC'] as const;
  const { APNS_KEY: inline, APNS_KEY_PATH: path } = env;
  if (!inline && !path && names.every((n) => !env[n])) return null;
  const missing = names.filter((n) => !env[n]) as string[];
  if (!inline && !path) missing.push('APNS_KEY or APNS_KEY_PATH');
  if (missing.length > 0) {
    problems.push(`Notifications need all APNS settings; missing: ${missing.join(', ')}`);
    return null;
  }
  try {
    // Many hosting panels only take one line, so \n may be written out.
    const keyPem = inline ? inline.replaceAll('\\n', '\n') : readFileSync(path as string, 'utf8');
    createPrivateKey(keyPem);
    return {
      keyPem,
      keyId: env.APNS_KEY_ID as string,
      teamId: env.APNS_TEAM_ID as string,
      topic: env.APNS_TOPIC as string,
    };
  } catch {
    problems.push(`${inline ? 'APNS_KEY' : 'APNS_KEY_PATH'} is not a readable .p8 key`);
    return null;
  }
}

/** The key that every phone of the household uses. Made at the first start unless STEM_APP_KEY is set. */
export function loadAppKey(dataDir: string, fromEnv: string | null, { create = false } = {}): string {
  if (fromEnv) return fromEnv;
  const file = join(dataDir, 'app_key');
  if (!existsSync(file)) {
    if (!create) throw new ConfigError(`${file} does not exist yet: start the server once first`);
    writeFileSync(file, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
  }
  const key = readFileSync(file, 'utf8').trim();
  if (key.length < 24)
    throw new ConfigError(`${file} is damaged: delete it to get a new key, then pair again`);
  return key;
}
