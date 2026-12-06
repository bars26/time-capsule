// app/api/ipfs/unpin/route.ts
// Removes a hidden capsule's blob from our Pinata account.
//
// No login needed: the chain is the authorisation. Only the sender can call
// hideCapsule (within 1 hour of creation), so this route unpins a capsule's
// CID only after reading isHidden == true from the contract. Idempotent.
//
// Deleting the Pinata file also deletes its private keyvalues, which hold a
// V4 capsule's inner key. Copies that gateways cached earlier can't be
// recalled, but without the key they can never be decrypted. (V3 capsules
// had no server key; their cached copies open at unlock time.)

import { NextResponse } from "next/server";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { TIME_CAPSULE_ABI, TIME_CAPSULE_ADDRESS } from "../../../../lib/contract";
import { allow, clientIp } from "../../../../lib/rateLimit";

export const runtime = "nodejs";

const client = createPublicClient({
  chain: base,
  transport: http(process.env.BASE_RPC_URL || "https://mainnet.base.org"),
});

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

export async function POST(request: Request) {
  const jwt = process.env.PINATA_JWT;
  if (!jwt) return fail(500, "Unpin is not configured");

  if (!allow(`unpin:${clientIp(request)}`, 20, 10 * 60 * 1000)) {
    return fail(429, "Too many requests, try again later");
  }

  let id: bigint;
  try {
    const body = (await request.json()) as { id?: unknown };
    if (typeof body.id !== "string" && typeof body.id !== "number") throw 0;
    if (!/^\d{1,18}$/.test(String(body.id))) throw 0;
    id = BigInt(body.id);
  } catch {
    return fail(400, "Body must be {\"id\": <capsule id>}");
  }

  let cid: string;
  let isHidden: boolean;
  try {
    const total = await client.readContract({
      address: TIME_CAPSULE_ADDRESS,
      abi: TIME_CAPSULE_ABI,
      functionName: "totalCapsules",
    });
    if (id >= total) return fail(404, "No such capsule");
    const c = await client.readContract({
      address: TIME_CAPSULE_ADDRESS,
      abi: TIME_CAPSULE_ABI,
      functionName: "getCapsule",
      args: [id],
    });
    cid = c[2];
    isHidden = c[5];
  } catch (err) {
    console.error("Chain read failed", err);
    return fail(502, "Could not read the capsule from Base");
  }

  if (!isHidden) return fail(409, "Capsule is not hidden");

  try {
    const list = await fetch(
      `https://api.pinata.cloud/v3/files/public?cid=${encodeURIComponent(cid)}&limit=10`,
      { headers: { Authorization: `Bearer ${jwt}` } },
    );
    if (!list.ok) {
      console.error("Pinata list failed", list.status, await list.text());
      return fail(502, "Could not look up the file");
    }
    const files =
      ((await list.json()) as { data?: { files?: { id: string; cid: string }[] } })
        .data?.files ?? [];

    let removed = 0;
    for (const f of files) {
      if (f.cid !== cid) continue; // only ever the capsule's own CID
      const del = await fetch(
        `https://api.pinata.cloud/v3/files/public/${encodeURIComponent(f.id)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${jwt}` } },
      );
      if (!del.ok && del.status !== 404) {
        console.error("Pinata delete failed", del.status, await del.text());
        return fail(502, "Could not remove the file");
      }
      removed++;
    }
    return NextResponse.json({ removed, alreadyGone: removed === 0 });
  } catch (err) {
    console.error("Unpin error", err);
    return fail(500, "Unpin failed");
  }
}
