/** Prints the pairing link and QR code for the iPhone app: npm run pair */
import { renderUnicodeCompact } from 'uqr';
import { ConfigError, loadAppKey, loadConfig } from './config.ts';
import { pairingLink } from './pairing.ts';
import { ownCertificate } from './tls.ts';

try {
  const config = loadConfig(process.env);
  const key = loadAppKey(config.dataDir, config.appKey);
  const own = config.tls === 'own' ? await ownCertificate(config.dataDir, config.publicHost) : null;
  const link = pairingLink(config.publicUrl, key, own?.fingerprint ?? null);
  console.log(
    `${renderUnicodeCompact(link)}\n\nScan this with the iPhone camera, or open this link on the iPhone:\n${link}`,
  );
  console.log('\nAnyone with this code can see and change your sensors. Keep it to yourself.');
} catch (e) {
  console.error(e instanceof ConfigError ? e.message : e);
  process.exit(1);
}
