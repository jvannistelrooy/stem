/**
 * HTTPS on a home network without a domain name. The server makes one certificate for the address in STEM_PUBLIC_URL.
 * The pairing link carries its fingerprint for the app, and the app gives the certificate to each sensor. Both then
 * trust this certificate and no other.
 */
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { generate } from 'selfsigned';
import { ConfigError } from './config.ts';

export interface OwnCertificate {
  cert: string;
  key: string;
  /** SHA-256 of the certificate, as the app expects it: lower case, no colons. */
  fingerprint: string;
}

const YEAR_MS = 365 * 86_400_000;
const paths = (dataDir: string) => ({
  certFile: join(dataDir, 'tls_cert.pem'),
  keyFile: join(dataDir, 'tls_key.pem'),
});

export async function ownCertificate(
  dataDir: string,
  host: string,
  { create = false } = {},
): Promise<OwnCertificate> {
  const { certFile, keyFile } = paths(dataDir);
  if (!existsSync(certFile) || !existsSync(keyFile)) {
    if (!create) throw new ConfigError(`${certFile} does not exist yet: start the server once first`);
    const pems = await make(host);
    writeFileSync(keyFile, pems.private, { mode: 0o600 });
    writeFileSync(certFile, pems.cert);
  }
  const cert = readFileSync(certFile, 'utf8');
  const x509 = new X509Certificate(cert);
  if (!(isIP(host) ? x509.checkIP(host) : x509.checkHost(host))) {
    throw new ConfigError(
      `${certFile} was made for another address than ${host}. Go back to the old address, or delete tls_cert.pem and ` +
        'tls_key.pem; then pair the app and set up every sensor again.',
    );
  }
  return {
    cert,
    key: readFileSync(keyFile, 'utf8'),
    fingerprint: x509.fingerprint256.replaceAll(':', '').toLowerCase(),
  };
}

function make(host: string) {
  const start = Date.now() - 86_400_000;
  return generate([{ name: 'commonName', value: 'Stem server' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate: new Date(start),
    notAfterDate: new Date(start + 20 * YEAR_MS),
    extensions: [
      { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
      { name: 'subjectAltName', altNames: [isIP(host) ? { type: 7, ip: host } : { type: 2, value: host }] },
    ],
  });
}
