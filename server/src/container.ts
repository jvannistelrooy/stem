/**
 * Start of the Docker image. Hosting platforms often mount the data volume as root, where an ordinary user can't
 * write. So this starts as root, hands the volume to the user "node", and gives up root before the server loads.
 */
import { chownSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const NODE_USER = 1000;

if (process.getuid?.() === 0) {
  const dataDir = process.env.STEM_DATA_DIR || '/data';
  mkdirSync(dataDir, { recursive: true });
  if (statSync(dataDir).uid !== NODE_USER) {
    for (const path of ['.', ...(readdirSync(dataDir, { recursive: true }) as string[])]) {
      chownSync(join(dataDir, path), NODE_USER, NODE_USER);
    }
  }
  process.setgroups?.([]);
  process.setgid?.(NODE_USER);
  process.setuid?.(NODE_USER);
}
await import('./main.ts');
