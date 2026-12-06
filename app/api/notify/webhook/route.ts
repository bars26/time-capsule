// app/api/notify/webhook/route.ts
// Farcaster / Base App Mini App webhook (manifest `webhookUrl`).
//
// Clients POST a JSON Farcaster Signature when a user adds/removes the app or
// turns notifications on/off. parseWebhookEvent checks the signature and that
// the signing app key is a registered key of that FID (via the Farcaster
// snapchain node, falling back to the on-chain KeyRegistry on Optimism).

import { NextResponse } from "next/server";
import {
  parseWebhookEvent,
  createVerifyAppKeyWithHub,
  type VerifyAppKey,
} from "@farcaster/miniapp-node";
import { createPublicClient, http, parseAbi } from "viem";
import { optimism } from "viem/chains";
import { getKv } from "../../../../lib/kv";
import { removeToken, saveToken } from "../../../../lib/notify";

export const runtime = "nodejs";

const HUB_URL = process.env.FARCASTER_HUB_URL || "https://snap.farcaster.xyz:3381";
const KEY_REGISTRY = "0x00000000Fc1237824fb747aBDE0FF18990E59b7e" as const;
const op = createPublicClient({
  chain: optimism,
  transport: http(process.env.OPTIMISM_RPC_URL || "https://mainnet.optimism.io"),
});
const viaHub = createVerifyAppKeyWithHub(HUB_URL, {
  signal: AbortSignal.timeout(8000),
} as RequestInit);

const verifyAppKey: VerifyAppKey = async (fid, appKey) => {
  try {
    return await viaHub(fid, appKey);
  } catch (err) {
    console.error("hub verify failed, using KeyRegistry", err);
    // keyDataOf(fid, key) -> (state, keyType); state 1 = ADDED, keyType 1 = ed25519.
    const [state, keyType] = await op.readContract({
      address: KEY_REGISTRY,
      abi: parseAbi([
        "function keyDataOf(uint256 fid, bytes key) view returns (uint8 state, uint32 keyType)",
      ]),
      functionName: "keyDataOf",
      args: [BigInt(fid), appKey as `0x${string}`],
    });
    return state === 1 && keyType === 1 ? { valid: true, appFid: 0 } : { valid: false };
  }
};

export async function POST(request: Request) {
  const kv = getKv();
  if (!kv) return NextResponse.json({ error: "Store not configured" }, { status: 503 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  let parsed;
  try {
    parsed = await parseWebhookEvent(body, verifyAppKey);
  } catch (err) {
    const name = (err as Error)?.name ?? "";
    console.error("webhook rejected", name, (err as Error)?.message);
    const status = name.includes("InvalidAppKey") ? 401 : name.includes("Invalid") ? 400 : 500;
    return NextResponse.json({ error: "Invalid event" }, { status });
  }

  const { fid, appFid, event } = parsed;
  switch (event.event) {
    case "miniapp_added":
      if (event.notificationDetails) await saveToken(kv, fid, appFid, event.notificationDetails);
      break;
    case "notifications_enabled":
      await saveToken(kv, fid, appFid, event.notificationDetails);
      break;
    case "notifications_disabled":
    case "miniapp_removed":
      await removeToken(kv, fid, appFid);
      break;
  }
  return NextResponse.json({ ok: true });
}
