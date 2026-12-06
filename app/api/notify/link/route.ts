// app/api/notify/link/route.ts
// Links a wallet address to a Farcaster account so capsules sent to that
// address can notify the account. Both sides are proven:
//   - FID: a Farcaster Quick Auth JWT issued for this domain,
//   - address: a wallet signature over buildLinkMessage (EOA or smart wallet).

import { NextResponse } from "next/server";
import { createClient } from "@farcaster/quick-auth";
import { isAddress, isHex } from "viem";
import { getKv } from "../../../../lib/kv";
import { chain, hasToken, linkAddress } from "../../../../lib/notify";
import { buildLinkMessage } from "../../../../lib/notifyShared";
import { allow, clientIp } from "../../../../lib/rateLimit";

export const runtime = "nodejs";

const quickAuth = createClient();
const DOMAIN = process.env.MINIAPP_DOMAIN || "timecapsule-base.vercel.app";

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

export async function POST(request: Request) {
  const kv = getKv();
  if (!kv) return fail(503, "Notifications are not configured");
  if (!allow(`link:${clientIp(request)}`, 20, 10 * 60 * 1000)) {
    return fail(429, "Too many requests");
  }

  let token: string, address: `0x${string}`, issuedAt: string, signature: `0x${string}`, lang: string;
  try {
    const b = (await request.json()) as Record<string, unknown>;
    if (typeof b.token !== "string" || b.token.length > 4000) throw 0;
    if (typeof b.address !== "string" || !isAddress(b.address)) throw 0;
    if (typeof b.issuedAt !== "string" || b.issuedAt.length > 40) throw 0;
    if (typeof b.signature !== "string" || !isHex(b.signature) || b.signature.length > 20_000) throw 0;
    token = b.token;
    address = b.address as `0x${string}`;
    issuedAt = b.issuedAt;
    signature = b.signature as `0x${string}`;
    lang = b.lang === "en" ? "en" : "tr";
  } catch {
    return fail(400, "Bad request");
  }

  const issuedMs = Date.parse(issuedAt);
  if (!Number.isFinite(issuedMs) || Math.abs(Date.now() - issuedMs) > 10 * 60 * 1000) {
    return fail(400, "Signature expired");
  }

  let fid: number;
  try {
    const payload = await quickAuth.verifyJwt({ token, domain: DOMAIN });
    fid = Number(payload.sub);
    if (!Number.isSafeInteger(fid) || fid <= 0) throw 0;
  } catch {
    return fail(401, "Invalid Farcaster session");
  }

  let valid = false;
  try {
    valid = await chain.verifyMessage({
      address,
      message: buildLinkMessage(fid, address, issuedAt),
      signature,
    });
  } catch (err) {
    console.error("link verifyMessage failed", err);
  }
  if (!valid) return fail(401, "Invalid signature");

  await linkAddress(kv, fid, address, lang);
  return NextResponse.json({ ok: true, fid, notificationsOn: await hasToken(kv, fid) });
}
