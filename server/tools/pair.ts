/**
 * Prints the pairing code for the iPhone app:   npm run pair -- https://stem-server.<your name>.workers.dev
 * Uses STEM_APP_KEY from .env, which must be the key that the server was deployed with.
 */
import { renderUnicodeCompact } from 'uqr';

const server = process.argv[2] ?? '';
const key = process.env.STEM_APP_KEY ?? '';
if (!server.startsWith('https://') || !key) {
  console.error('Use: npm run pair -- https://<address of the server>     (with STEM_APP_KEY in .env)');
  process.exit(1);
}
const { origin } = new URL(server);
const check = await fetch(`${origin}/api/v1/info`, { headers: { authorization: `Bearer ${key}` } });
if (!check.ok) {
  console.error(
    `${origin} answered ${check.status}. Is this the right address, and was it deployed with this key?`,
  );
  process.exit(1);
}
const link = `stem://pair?server=${encodeURIComponent(origin)}&key=${encodeURIComponent(key)}`;
console.log(
  `${renderUnicodeCompact(link)}\n\nScan this with the iPhone camera, or open this on the iPhone:\n${link}`,
);
console.log('\nAnyone with this code can see and change your sensors. Keep it to yourself.');
