// app/api/notify/created/route.ts
// Called by the app right after a createCapsule transaction confirms, so the
// recipient hears about it at once instead of at the next cron run. Anyone
// may call it: it only acts on CapsuleCreated events read from the chain, and
// each notification is sent at most once.

import { NextResponse } from "next/server";
import { isHash, parseEventLogs } from "viem";
import { TIME_CAPSULE_ABI, TIME_CAPSULE_ADDRESS } from "../../../../lib/contract";
import { getKv } from "../../../../lib/kv";
import { chain, notifyOnce, readCapsule, trackUnlock } from "../../../../lib/notify";
import { allow, clientIp } from "../../../../lib/rateLimit";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const kv = getKv();
  if (!kv) return NextResponse.json({ error: "Not configured" }, { status: 503 });
  if (!allow(`created:${clientIp(request)}`, 20, 10 * 60 * 1000)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  let txHash: `0x${string}`;
  try {
    const b = (await request.json()) as { txHash?: unknown };
    if (typeof b.txHash !== "string" || !isHash(b.txHash)) throw 0;
    txHash = b.txHash as `0x${string}`;
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }

  let receipt;
  try {
    receipt = await chain.waitForTransactionReceipt({ hash: txHash, timeout: 20_000 });
  } catch {
    return NextResponse.json({ error: "Transaction not found yet" }, { status: 404 });
  }

  const events = parseEventLogs({
    abi: TIME_CAPSULE_ABI,
    eventName: "CapsuleCreated",
    logs: receipt.logs.filter(
      (l) => l.address.toLowerCase() === TIME_CAPSULE_ADDRESS.toLowerCase(),
    ),
  });

  let delivered = 0;
  for (const e of events) {
    const c = await readCapsule(e.args.id);
    await trackUnlock(kv, c);
    if (!c.isHidden && c.sender.toLowerCase() !== c.recipient.toLowerCase()) {
      delivered += await notifyOnce(kv, "recv", c, c.recipient);
    }
  }
  return NextResponse.json({ capsules: events.length, delivered });
}
