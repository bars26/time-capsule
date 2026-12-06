// lib/encryption.ts
//
// V4 (current): two layers.
//  1. Inner: AES-256-GCM with a fresh random key. The key goes to our server
//     (stored with the Pinata file's private metadata), never to IPFS.
//  2. Outer: drand timelock (tlock) to the round at the unlock time.
// Before unlock nobody can read it (drand round not published yet). After
// unlock the server hands the key only to the capsule's sender or recipient
// (wallet signature), and never for a hidden capsule. Hiding deletes the key,
// so any cached copy of the blob stays unreadable forever.
//
// V3 (Dec 2026, read-only): timelock layer only.
//
// V2 (legacy, read-only): AES-256-GCM with the key stored next to the
// ciphertext. Kept only so capsules created before V3 still open.

import {
  DRAND_QUICKNET_HASH,
  isLegacyPayload,
  isSealedPayload,
  isTimelockPayload,
  roundAtUnix,
  unixAtRound,
  type SealedPayload,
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

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/**
 * Seal `plaintext` for `unlockUnixSeconds`. Returns the public blob for IPFS
 * and the inner AES key (base64) that only the server may keep.
 */
export async function sealMessage(
  plaintext: string,
  unlockUnixSeconds: number,
): Promise<{ payload: SealedPayload; key: string }> {
  const aesKey = await crypto.subtle.generateKey(
    { name: ALGORITHM, length: KEY_LENGTH },
    true,
    ["encrypt"],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const inner = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: ALGORITHM, iv },
      aesKey,
      new TextEncoder().encode(plaintext),
    ),
  );
  const sealed = new Uint8Array(iv.length + inner.length);
  sealed.set(iv, 0);
  sealed.set(inner, iv.length);
  const key = bytesToBase64(
    new Uint8Array(await crypto.subtle.exportKey("raw", aesKey)),
  );

  const { t, client } = await tlock();
  const info = await client.chain().info();
  if (info.hash !== DRAND_QUICKNET_HASH) {
    throw new Error("Unexpected drand network");
  }
  const round = roundAtUnix(unlockUnixSeconds);
  const ciphertext = await t.timelockEncrypt(round, t.Buffer.from(sealed), client);
  return {
    payload: {
      v: 4,
      scheme: "tlock+serverkey",
      chain: DRAND_QUICKNET_HASH,
      round,
      ciphertext,
    },
    key,
  };
}

async function timelockOpen(
  chain: string,
  round: number,
  ciphertext: string,
): Promise<Uint8Array> {
  if (chain !== DRAND_QUICKNET_HASH) throw new Error("Unknown drand network");
  const unlockAt = unixAtRound(round);
  if (Date.now() / 1000 < unlockAt) throw new TooEarlyError(unlockAt);
  const { t, client } = await tlock();
  try {
    return new Uint8Array(await t.timelockDecrypt(ciphertext, client));
  } catch (err) {
    // Clock skew: our clock says unlocked but drand hasn't published yet.
    if (err instanceof Error && /too early/i.test(err.message)) {
      throw new TooEarlyError(unlockAt);
    }
    throw err;
  }
}

/**
 * Open a capsule blob of any version. Throws TooEarlyError if still locked.
 * `getServerKey` is called only for V4 blobs, after the timelock opened.
 */
export async function openPayload(
  payload: unknown,
  getServerKey: () => Promise<string>,
): Promise<string> {
  if (isSealedPayload(payload)) {
    const sealed = await timelockOpen(
      payload.chain,
      payload.round,
      payload.ciphertext,
    );
    const keyB64 = await getServerKey();
    const key = await crypto.subtle.importKey(
      "raw",
      base64ToBuffer(keyB64),
      { name: ALGORITHM, length: KEY_LENGTH },
      false,
      ["decrypt"],
    );
    const plain = await crypto.subtle.decrypt(
      { name: ALGORITHM, iv: sealed.slice(0, 12) },
      key,
      sealed.slice(12),
    );
    return new TextDecoder().decode(plain);
  }
  if (isTimelockPayload(payload)) {
    const bytes = await timelockOpen(
      payload.chain,
      payload.round,
      payload.ciphertext,
    );
    return new TextDecoder().decode(bytes);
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
