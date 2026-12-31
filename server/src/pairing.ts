/** The link that connects the iPhone app to this server. It contains the app key: treat it as a password. */
export function pairingLink(publicUrl: string, appKey: string, certFingerprint: string | null): string {
  const link = `stem://pair?server=${encodeURIComponent(publicUrl)}&key=${encodeURIComponent(appKey)}`;
  return certFingerprint ? `${link}&fp=${certFingerprint}` : link;
}
