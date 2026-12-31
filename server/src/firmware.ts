/**
 * Signed firmware updates. tools/sign_firmware.py of the firmware writes a .bin and a .json per version; both go in
 * <data>/firmware. The sensor checks the signature itself, so this server can't make it install anything else.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isWhole } from './check.ts';

export interface Offer {
  version: string;
  board: string;
  size: number;
  sha256: string;
  sig: string;
}

type Version = [number, number, number];

export function parseVersion(text: unknown): Version | null {
  const m = typeof text === 'string' ? /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(text) : null;
  return m && [Number(m[1]), Number(m[2]), Number(m[3])];
}

function isNewer(a: Version, b: Version): boolean {
  return (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;
}

/** The newest usable update for a board. The board is only compared, never used as a file name. */
export async function newestFirmware(
  dataDir: string,
  board: string,
  warn: (message: string) => void,
): Promise<{ offer: Offer; image: Buffer } | null> {
  const dir = join(dataDir, 'firmware');
  const files = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  let best: { offer: Offer; file: string; version: Version } | null = null;
  for (const file of files.filter((f) => f.endsWith('.json'))) {
    const offer = await readOffer(join(dir, file));
    const version = parseVersion(offer?.version);
    if (!offer || !version) {
      warn(`ignored firmware/${file}: not made by sign_firmware.py`);
    } else if (offer.board === board && (!best || isNewer(version, best.version))) {
      best = { offer, file, version };
    }
  }
  if (!best) return null;
  const image = await readFile(join(dir, best.file.replace(/\.json$/, '.bin'))).catch(() => null);
  // A damaged copy would cost the sensor battery on a download that it has to refuse.
  if (
    image?.length !== best.offer.size ||
    createHash('sha256').update(image).digest('hex') !== best.offer.sha256
  ) {
    warn(`ignored firmware/${best.file}: its .bin file is missing or damaged`);
    return null;
  }
  return { offer: best.offer, image };
}

/** The update to offer to a sensor that runs this version, or null. */
export async function updateFor(
  dataDir: string,
  sensor: { fw: string | null; board: string | null },
  warn: (message: string) => void,
): Promise<Offer | null> {
  const current = parseVersion(sensor.fw);
  if (!current || !sensor.board) return null; // firmware before 1.7.0 can't update over the air
  const newest = await newestFirmware(dataDir, sensor.board, warn);
  const version = parseVersion(newest?.offer.version);
  return newest && version && isNewer(version, current) ? newest.offer : null;
}

async function readOffer(path: string): Promise<Offer | null> {
  try {
    const { version, board, size, sha256, sig } = JSON.parse(await readFile(path, 'utf8'));
    const ok =
      typeof board === 'string' &&
      isWhole(size, 1, 16_000_000) &&
      /^[0-9a-f]{64}$/.test(sha256) &&
      /^[0-9a-f]{128}$/.test(sig);
    return ok ? { version, board, size, sha256, sig } : null;
  } catch {
    return null;
  }
}
