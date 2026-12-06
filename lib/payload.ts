// lib/payload.ts
// Shape + sanity checks for capsule blobs. Pure functions with no crypto
// imports, so both the browser and the upload API route can use them.
//
// V4 (current): two layers. The message is AES-256-GCM encrypted with a
// random key that never goes to IPFS (the server keeps it, see
// /api/capsule-key), and that ciphertext is then drand-timelocked (tlock /
// age, armored). Reading needs both: the drand round (unlock time) and the
// server key (released only to the sender/recipient, never for a hidden
// capsule, deleted when the capsule is hidden).
//
// V3 (Dec 2026, read-only): timelock layer only.

// drand "quicknet": 3-second rounds, the network tlock-js mainnetClient() uses.
export const DRAND_QUICKNET_HASH =
  "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";
export const DRAND_QUICKNET_GENESIS = 1692803367; // unix seconds
export const DRAND_QUICKNET_PERIOD = 3; // seconds

export const AGE_ARMOR_HEADER = "-----BEGIN AGE ENCRYPTED FILE-----";
export const AGE_ARMOR_FOOTER = "-----END AGE ENCRYPTED FILE-----";

// A 1000-character message (2 bytes per Turkish letter at worst) armors to
// well under 4 KB; 8 KB leaves room without letting the route pin big files.
export const MAX_CIPHERTEXT_CHARS = 8 * 1024;

export type TimelockPayload = {
  v: 3;
  scheme: "tlock";
  chain: string; // drand chain hash
  round: number; // drand round that unlocks the message
  ciphertext: string; // armored age file
};

/** V4: tlock( iv(12) || AES-GCM(serverKey, message) ). */
export type SealedPayload = {
  v: 4;
  scheme: "tlock+serverkey";
  chain: string; // drand chain hash
  round: number; // drand round that unlocks the message
  ciphertext: string; // armored age file
};

/** V2 blobs: AES key stored next to the ciphertext (readable by anyone). */
export type LegacyPayload = {
  ciphertext: string;
  key: string;
  iv: string;
};

/** First drand round published at or before `unixSeconds`. */
export function roundAtUnix(unixSeconds: number): number {
  return (
    Math.floor((unixSeconds - DRAND_QUICKNET_GENESIS) / DRAND_QUICKNET_PERIOD) +
    1
  );
}

/** Unix time (seconds) at which drand publishes `round`. */
export function unixAtRound(round: number): number {
  return DRAND_QUICKNET_GENESIS + (round - 1) * DRAND_QUICKNET_PERIOD;
}

export function isTimelockPayload(p: unknown): p is TimelockPayload {
  if (!p || typeof p !== "object") return false;
  const o = p as Record<string, unknown>;
  return o.v === 3 && o.scheme === "tlock";
}

export function isSealedPayload(p: unknown): p is SealedPayload {
  if (!p || typeof p !== "object") return false;
  const o = p as Record<string, unknown>;
  return o.v === 4 && o.scheme === "tlock+serverkey";
}

/** A raw 256-bit AES key, base64 (44 chars with padding). */
export function isAesKeyB64(k: unknown): k is string {
  return typeof k === "string" && /^[A-Za-z0-9+/]{43}=$/.test(k);
}

/**
 * The exact text a sender/recipient signs to get a capsule's server key.
 * Built the same way on client and server; the server checks issuedAt is
 * recent so a leaked signature can't be replayed later.
 */
export function buildOpenMessage(id: string, issuedAt: string): string {
  return `Time Capsule\nOpen capsule #${id}\nIssued at: ${issuedAt}`;
}

export function isLegacyPayload(p: unknown): p is LegacyPayload {
  if (!p || typeof p !== "object") return false;
  const o = p as Record<string, unknown>;
  return (
    typeof o.ciphertext === "string" &&
    typeof o.key === "string" &&
    typeof o.iv === "string"
  );
}

/**
 * Strict check used by the upload route. Returns an error string, or null
 * when the payload is a well-formed V4 sealed blob whose unlock round lies
 * between `minLeadSeconds` and ~101 years from `nowSeconds`.
 */
export function validateTimelockPayload(
  p: unknown,
  nowSeconds: number,
  minLeadSeconds = 4 * 60,
): string | null {
  if (!p || typeof p !== "object" || Array.isArray(p)) return "not an object";
  const o = p as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(",");
  if (keys !== "chain,ciphertext,round,scheme,v") return "unexpected fields";
  if (o.v !== 4 || o.scheme !== "tlock+serverkey")
    return "wrong version or scheme";
  if (o.chain !== DRAND_QUICKNET_HASH) return "unknown drand chain";
  if (typeof o.round !== "number" || !Number.isSafeInteger(o.round))
    return "round must be an integer";
  const unlockAt = unixAtRound(o.round);
  if (unlockAt < nowSeconds + minLeadSeconds) return "unlock round too soon";
  if (unlockAt > nowSeconds + 101 * 365 * 24 * 3600)
    return "unlock round too far";
  if (typeof o.ciphertext !== "string") return "ciphertext must be a string";
  const ct = o.ciphertext.trim();
  if (ct.length > MAX_CIPHERTEXT_CHARS) return "ciphertext too large";
  if (!ct.startsWith(AGE_ARMOR_HEADER) || !ct.endsWith(AGE_ARMOR_FOOTER))
    return "ciphertext is not an armored age file";
  const body = ct
    .slice(AGE_ARMOR_HEADER.length, ct.length - AGE_ARMOR_FOOTER.length)
    .replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return "ciphertext is not base64";
  return null;
}
