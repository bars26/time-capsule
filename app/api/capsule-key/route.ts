// app/api/capsule-key/route.ts
// Releases a V4 capsule's inner AES key (see lib/encryption.ts).
//
// Body: { id, address, issuedAt, signature } where signature is `address`
// signing buildOpenMessage(id, issuedAt). The key is returned only if:
//   - issuedAt is within 10 minutes of now (no replay of old signatures),
//   - the signature is valid for `address` (EOA, or smart wallet via
//     ERC-1271 / ERC-6492, which viem's verifyMessage handles),
//   - `address` is the capsule's sender or recipient,
//   - the capsule is not hidden and its unlock time has passed.
// The key lives in the Pinata file's private keyvalues; once a hidden capsule
// is unpinned it is gone for good and this returns 410.

import { NextResponse } from "next/server";
import { createPublicClient, http, isAddress, isHex } from "viem";
import { base } from "viem/chains";
import { TIME_CAPSULE_ABI, TIME_CAPSULE_ADDRESS } from "../../../lib/contract";
import { buildOpenMessage, isAesKeyB64 } from "../../../lib/payload";
import { allow, clientIp } from "../../../lib/rateLimit";

export const runtime = "nodejs";

const MAX_SKEW_MS = 10 * 60 * 1000;

const client = createPublicClient({
  chain: base,
  transport: http(process.env.BASE_RPC_URL || "https://mainnet.base.org"),
});

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

export async function POST(request: Request) {
  const jwt = process.env.PINATA_JWT;
  if (!jwt) return fail(500, "Key service is not configured");

  if (!allow(`key:${clientIp(request)}`, 30, 10 * 60 * 1000)) {
    return fail(429, "Too many requests, try again later");
  }

  let id: string, address: `0x${string}`, issuedAt: string, signature: `0x${string}`;
  try {
    const b = (await request.json()) as Record<string, unknown>;
    if (typeof b.id !== "string" || !/^\d{1,18}$/.test(b.id)) throw 0;
    if (typeof b.address !== "string" || !isAddress(b.address)) throw 0;
    if (typeof b.issuedAt !== "string" || b.issuedAt.length > 40) throw 0;
    if (typeof b.signature !== "string" || !isHex(b.signature)) throw 0;
    if (b.signature.length > 20_000) throw 0;
    id = b.id;
    address = b.address as `0x${string}`;
    issuedAt = b.issuedAt;
    signature = b.signature as `0x${string}`;
  } catch {
    return fail(400, "Bad request");
  }

  const issuedMs = Date.parse(issuedAt);
  if (!Number.isFinite(issuedMs) || Math.abs(Date.now() - issuedMs) > MAX_SKEW_MS) {
    return fail(400, "Signature expired, check your device clock and try again");
  }

  let sender: string, recipient: string, cid: string, unlockTime: bigint, isHidden: boolean;
  try {
    const total = await client.readContract({
      address: TIME_CAPSULE_ADDRESS,
      abi: TIME_CAPSULE_ABI,
      functionName: "totalCapsules",
    });
    if (BigInt(id) >= total) return fail(404, "No such capsule");
    const c = await client.readContract({
      address: TIME_CAPSULE_ADDRESS,
      abi: TIME_CAPSULE_ABI,
      functionName: "getCapsule",
      args: [BigInt(id)],
    });
    [sender, recipient, cid, unlockTime, , isHidden] = c;
  } catch (err) {
    console.error("Chain read failed", err);
    return fail(502, "Could not read the capsule from Base");
  }

  const me = address.toLowerCase();
  if (me !== sender.toLowerCase() && me !== recipient.toLowerCase()) {
    return fail(403, "Only the sender or recipient can open this capsule");
  }
  if (isHidden) return fail(410, "This capsule was recalled");
  if (BigInt(Math.floor(Date.now() / 1000)) < unlockTime) {
    return fail(425, "Too early");
  }

  let valid = false;
  try {
    valid = await client.verifyMessage({
      address,
      message: buildOpenMessage(id, issuedAt),
      signature,
    });
  } catch (err) {
    console.error("verifyMessage failed", err);
  }
  if (!valid) return fail(401, "Invalid signature");

  try {
    const list = await fetch(
      `https://api.pinata.cloud/v3/files/public?cid=${encodeURIComponent(cid)}&limit=10`,
      { headers: { Authorization: `Bearer ${jwt}` } },
    );
    if (!list.ok) {
      console.error("Pinata list failed", list.status, await list.text());
      return fail(502, "Could not look up the key");
    }
    const files =
      ((await list.json()) as {
        data?: { files?: { cid: string; keyvalues?: Record<string, string> }[] };
      }).data?.files ?? [];
    const key = files.find((f) => f.cid === cid && isAesKeyB64(f.keyvalues?.tck))
      ?.keyvalues?.tck;
    if (!key) return fail(410, "This capsule's key no longer exists");
    return NextResponse.json(
      { key },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    console.error("Key lookup error", err);
    return fail(500, "Key lookup failed");
  }
}
