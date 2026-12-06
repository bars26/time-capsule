// lib/encryption.ts
//
// V3 (current): drand timelock encryption (tlock). The message is encrypted
// to a future drand round; the decryption key does not exist until the drand
// network publishes that round at the unlock time. Nobody can read a capsule
// early: not a stranger, not the recipient, not the sender, not this app.
// Once unlocked, anyone holding the IPFS blob can decrypt it, so the
// "recipient only" rule after unlock is still enforced by the UI alone.
//
// V2 (legacy, read-only): AES-256-GCM with the key stored next to the
// ciphertext. Kept only so capsules created before V3 still open.

import {
  DRAND_QUICKNET_HASH,
  isLegacyPayload,
  isTimelockPayload,
  roundAtUnix,
  unixAtRound,
  type TimelockPayload,
} from "./payload";

/** Thrown when a timelocked capsule is opened before its drand round. */
export class TooEarlyError extends Error {
  constructor(public unlockAt: number) {
    super("too early");
    this.name = "TooEarlyError";
  }
}

// tlock-js is loaded on demand so it stays out of the first page bundle.
async function tlock() {
  const t = await import("tlock-js");
  return { t, client: t.mainnetClient() };
}

/** Encrypt `plaintext` so it can only be decrypted at/after `unlockUnixSeconds`. */
export async function timelockEncryptMessage(
  plaintext: string,
  unlockUnixSeconds: number,
): Promise<TimelockPayload> {
  const { t, client } = await tlock();
  const info = await client.chain().info();
  if (info.hash !== DRAND_QUICKNET_HASH) {
    throw new Error("Unexpected drand network");
  }
  const round = roundAtUnix(unlockUnixSeconds);
  const ciphertext = await t.timelockEncrypt(
    round,
    t.Buffer.from(plaintext, "utf8"),
    client,
  );
  return { v: 3, scheme: "tlock", chain: DRAND_QUICKNET_HASH, round, ciphertext };
}

/** Open a capsule blob of either version. Throws TooEarlyError if locked. */
export async function openPayload(payload: unknown): Promise<string> {
  if (isTimelockPayload(payload)) {
    if (payload.chain !== DRAND_QUICKNET_HASH) {
      throw new Error("Unknown drand network");
    }
    const unlockAt = unixAtRound(payload.round);
    if (Date.now() / 1000 < unlockAt) throw new TooEarlyError(unlockAt);
    const { t, client } = await tlock();
    try {
      const buf = await t.timelockDecrypt(payload.ciphertext, client);
      return buf.toString("utf8");
    } catch (err) {
      // Clock skew: our clock says unlocked but drand hasn't published yet.
      if (err instanceof Error && /too early/i.test(err.message)) {
        throw new TooEarlyError(unlockAt);
      }
      throw err;
    }
  }
  if (isLegacyPayload(payload)) return decryptMessage(payload);
  throw new Error("Unrecognised capsule format");
}

const ALGORITHM = "AES-GCM";
const KEY_LENGTH = 256;

function base64ToBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export type EncryptedPayload = {
  ciphertext: string; // base64
  key: string;        // base64 (raw 256-bit AES key)
  iv: string;         // base64 (96-bit IV for GCM)
};

/**
 * Decrypt a legacy V2 payload (key stored alongside the ciphertext).
 */
export async function decryptMessage(payload: EncryptedPayload): Promise<string> {
  const keyBuffer = base64ToBuffer(payload.key);
  const key = await crypto.subtle.importKey(
    "raw",
    keyBuffer,
    { name: ALGORITHM, length: KEY_LENGTH },
    false,
    ["decrypt"],
  );

  const ivBuffer = base64ToBuffer(payload.iv);
  const ciphertextBuffer = base64ToBuffer(payload.ciphertext);

  const plaintextBuffer = await crypto.subtle.decrypt(
    { name: ALGORITHM, iv: ivBuffer },
    key,
    ciphertextBuffer,
  );

  return new TextDecoder().decode(plaintextBuffer);
}
