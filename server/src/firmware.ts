/**
 * Signed firmware updates. The firmware's sign_firmware.py makes a .bin and a .json; `npm run firmware` sends them
 * here. The sensor checks the signature itself, so this server can't make it install anything else.
 */
import { createHash } from 'node:crypto';
import { type Fields, InvalidInput } from './check.ts';

/** What the reply to a report offers. */
export interface Firmware {
  version: string;
  board: string;
  size: number;
  sha256: string;
  sig: string;
}

/** The sensor's flash has room for a bit less. A row in Cloudflare's database can hold 8 MB. */
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

function versionNumbers(text: string | null): [number, number, number] | null {
  const m = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(text ?? '');
  return m && [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isNewer(version: string, than: string | null): boolean {
  const a = versionNumbers(version);
  const b = versionNumbers(than);
  return a !== null && b !== null && (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
}

/** A damaged file would cost every sensor battery on a download that it has to refuse, so check it once here. */
export function checkFirmware(f: Fields, image: Uint8Array): Firmware {
  const { version, board, sha256, sig } = f;
  const matches = (v: unknown, pattern: RegExp): v is string => typeof v === 'string' && pattern.test(v);
  if (!matches(board, /^[a-z0-9_]{1,32}$/)) throw new InvalidInput('board is not valid');
  if (!matches(version, /^\d{1,5}\.\d{1,5}\.\d{1,5}$/))
    throw new InvalidInput('version must look like 1.10.0');
  if (!matches(sig, /^[0-9a-f]{128}$/)) throw new InvalidInput('sig is not valid');
  if (!matches(sha256, /^[0-9a-f]{64}$/) || createHash('sha256').update(image).digest('hex') !== sha256) {
    throw new InvalidInput('sha256 does not match the file');
  }
  return { version, board, size: image.length, sha256, sig };
}
