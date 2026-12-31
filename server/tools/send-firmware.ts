/**
 * Offers a signed firmware update to the sensors:
 *   npm run firmware -- https://<server> <folder>/xiao_c6-1.9.2.json    (from sign_firmware.py, .bin next to it)
 *   npm run firmware -- https://<server> --withdraw xiao_c6             (stops offering it)
 * Uses STEM_APP_KEY from .env.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { withdraw: { type: 'string' } },
});
const [server, file] = positionals;
const key = process.env.STEM_APP_KEY;
if (!server || !key || !(file || values.withdraw)) {
  console.error('Use: npm run firmware -- https://<server> <file.json> | --withdraw <board>');
  process.exit(1);
}

const headers = { authorization: `Bearer ${key}` };
const address = (...parts: string[]) =>
  new URL(['/api/v1/firmware', ...parts.map(encodeURIComponent)].join('/'), server);
let answer: Response;
if (file && !values.withdraw) {
  const { board, version, sha256, sig } = JSON.parse(readFileSync(file, 'utf8'));
  const url = address(board, version);
  url.search = String(new URLSearchParams({ sha256, sig }));
  const body = new Uint8Array(readFileSync(file.replace(/\.json$/, '.bin')));
  answer = await fetch(url, { method: 'PUT', headers, body });
} else {
  answer = await fetch(address(values.withdraw as string), { method: 'DELETE', headers });
}
console.log(answer.status, await answer.text());
process.exitCode = answer.ok ? 0 : 1;
