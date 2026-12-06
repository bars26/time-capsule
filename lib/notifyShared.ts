// lib/notifyShared.ts
// Pure helpers shared by the browser and the notification API routes.

/** Text a wallet signs to link its address to a Farcaster account (FID). */
export function buildLinkMessage(
  fid: number,
  address: string,
  issuedAt: string,
): string {
  return (
    `Time Capsule notifications\n` +
    `Link FID ${fid} to ${address.toLowerCase()}\n` +
    `Issued at: ${issuedAt}`
  );
}
