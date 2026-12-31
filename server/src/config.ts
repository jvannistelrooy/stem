/** The settings, checked when the server starts. See .env.example. */
import { createPrivateKey } from 'node:crypto';
import { isWhole } from './check.ts';

export interface ApnsConfig {
  keyPem: string;
  keyId: string;
  teamId: string;
  topic: string;
}

export interface Config {
  /** The key that every phone of the household uses. */
  appKey: string;
  staleAfterMin: number;
  retentionDays: number;
  rateLimitPerMin: number;
  apns: ApnsConfig | null;
}

export class ConfigError extends Error {}

export function loadConfig(env: Record<string, unknown>): Config {
  const problems: string[] = [];
  const setting = (name: string) => (typeof env[name] === 'string' ? env[name] : '');
  const whole = (name: string, fallback: number, min: number, max: number): number => {
    const n = setting(name) === '' ? fallback : Number(setting(name));
    if (!isWhole(n, min, max)) problems.push(`${name} must be a whole number from ${min} to ${max}`);
    return n;
  };

  const appKey = setting('STEM_APP_KEY');
  if (appKey.length < 24) problems.push('STEM_APP_KEY must be set and have at least 24 characters');

  const config: Config = {
    appKey,
    staleAfterMin: whole('STEM_STALE_MIN', 390, 30, 100_000),
    retentionDays: whole('STEM_RETENTION_DAYS', 400, 1, 3650),
    rateLimitPerMin: whole('STEM_RATE_LIMIT', 120, 10, 100_000),
    apns: loadApns(setting, problems),
  };
  if (problems.length > 0) throw new ConfigError(problems.join('; '));
  return config;
}

function loadApns(setting: (name: string) => string, problems: string[]): ApnsConfig | null {
  const names = ['APNS_KEY', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_TOPIC'];
  const missing = names.filter((n) => !setting(n));
  if (missing.length === names.length) return null;
  if (missing.length > 0) {
    problems.push(`notifications need all APNS settings; missing: ${missing.join(', ')}`);
    return null;
  }
  // In a settings file the key is on one line, with \n written out.
  const keyPem = setting('APNS_KEY').replaceAll('\\n', '\n');
  try {
    createPrivateKey(keyPem);
  } catch {
    problems.push('APNS_KEY is not the text of a .p8 key');
  }
  return {
    keyPem,
    keyId: setting('APNS_KEY_ID'),
    teamId: setting('APNS_TEAM_ID'),
    topic: setting('APNS_TOPIC'),
  };
}
