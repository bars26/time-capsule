// app/api/cron/notify/route.ts
// Runs every ~10 minutes (GitHub Actions, see .github/workflows/notify.yml).
// Auth: "Authorization: Bearer <CRON_SECRET>".
//
// 1. Crawl new capsules (at most SCAN_BATCH per run) so capsules whose
//    creator never reached the "created" call are still tracked.
// 2. Send "your capsule is open" for capsules whose unlock time has passed
//    (at most DUE_BATCH per run; the rest wait for the next run).

import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { getKv } from "../../../../lib/kv";
import {
  notifyOnce,
  readCapsule,
  totalCapsules,
  trackUnlock,
} from "../../../../lib/notify";

export const runtime = "nodejs";
export const maxDuration = 60;

const SCAN_BATCH = 50;
const DUE_BATCH = 50;
const RECV_MAX_AGE = 6 * 60 * 60; // don't announce capsules older than 6 h

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const got = Buffer.from(request.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

export async function GET(request: Request) {
  if (!authorized(request)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const kv = getKv();
  if (!kv) return NextResponse.json({ error: "Store not configured" }, { status: 503 });

  const now = Math.floor(Date.now() / 1000);
  const total = await totalCapsules();

  // 1. crawl. First run starts at the current total: no backfill of old capsules.
  const stored = await kv.get("tc:scan:next");
  let next = stored === null ? total : BigInt(stored);
  const end = next + BigInt(SCAN_BATCH) < total ? next + BigInt(SCAN_BATCH) : total;
  let scanned = 0;
  let received = 0;
  for (; next < end; next++) {
    const c = await readCapsule(next);
    await trackUnlock(kv, c);
    const fresh = now - c.createdAt <= RECV_MAX_AGE;
    if (fresh && !c.isHidden && c.sender.toLowerCase() !== c.recipient.toLowerCase()) {
      received += await notifyOnce(kv, "recv", c, c.recipient);
    }
    scanned++;
  }
  await kv.set("tc:scan:next", next.toString());

  // 2. due unlocks.
  const due = await kv.zrangeByScore("tc:unlock", now, DUE_BATCH);
  let opened = 0;
  for (const id of due) {
    const c = await readCapsule(BigInt(id));
    if (!c.isHidden && c.unlockTime <= now) {
      opened += await notifyOnce(kv, "open", c, c.recipient);
    }
    await kv.zrem("tc:unlock", id);
  }

  return NextResponse.json({ total: total.toString(), scanned, received, due: due.length, opened });
}
