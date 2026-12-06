// lib/senderCopy.ts
// Timelocked capsules can't be read early, not even by their sender. So the
// sender's own text is kept in this browser's localStorage, keyed by the
// IPFS CID, and shown only to the sender on this device. Never uploaded.

const PREFIX = "tc:sent:";

export function saveSenderCopy(cid: string, plaintext: string): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(PREFIX + cid, plaintext);
  } catch {
    // Private mode / quota: the copy is a convenience, ignore.
  }
}

export function readSenderCopy(cid: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return localStorage.getItem(PREFIX + cid);
  } catch {
    return null;
  }
}

export function deleteSenderCopy(cid: string): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(PREFIX + cid);
  } catch {
    // ignore
  }
}
