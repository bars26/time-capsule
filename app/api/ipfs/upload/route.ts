// app/api/ipfs/upload/route.ts
// Pins a capsule blob to Pinata IPFS. PINATA_JWT stays on the server.
//
// Body: { payload, key }. `payload` must be a V4 sealed capsule blob (see
// lib/payload.ts): exact field set, known drand chain, unlock round 4 min to
// ~101 years ahead, armored age ciphertext under 8 KB. `key` is the inner AES
// key; it is stored only in the Pinata file's private keyvalues (not on IPFS)
// and dies with the file when the capsule is hidden and unpinned.
// Requests must come from this site and are rate limited per IP, so the route
// can't be used as free general-purpose pinning.

import { NextResponse } from "next/server";
import { isAesKeyB64, validateTimelockPayload } from "../../../../lib/payload";
import { allow, clientIp } from "../../../../lib/rateLimit";

export const runtime = "nodejs";

const MAX_BODY_BYTES = 12 * 1024;
const UPLOADS_PER_WINDOW = 10;
const WINDOW_MS = 10 * 60 * 1000;

const ALLOWED_HOSTS = new Set([
  "timecapsule-base.vercel.app",
  "basecapsule.vercel.app",
  "time-capsule-nu-tan.vercel.app",
  "localhost:3000",
]);

function fromAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    const host = new URL(origin).host;
    if (ALLOWED_HOSTS.has(host)) return true;
    // Vercel preview deployments of this project.
    return /^time-capsule-[a-z0-9-]+\.vercel\.app$/.test(host);
  } catch {
    return false;
  }
}

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}

export async function POST(request: Request) {
  const jwt = process.env.PINATA_JWT;
  if (!jwt) return fail(500, "Upload is not configured");

  if (!fromAllowedOrigin(request)) return fail(403, "Forbidden origin");

  if (!allow(`upload:${clientIp(request)}`, UPLOADS_PER_WINDOW, WINDOW_MS)) {
    return fail(429, "Too many uploads, try again later");
  }

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) return fail(413, "Payload too large");
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return fail(413, "Payload too large");

  let payload: unknown;
  let key: unknown;
  try {
    const body = JSON.parse(raw) as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw 0;
    if (Object.keys(body).sort().join(",") !== "key,payload") throw 0;
    payload = body.payload;
    key = body.key;
  } catch {
    return fail(400, "Body must be {\"payload\": ..., \"key\": ...}");
  }
  if (!isAesKeyB64(key)) return fail(400, "Invalid key");

  const invalid = validateTimelockPayload(payload, Math.floor(Date.now() / 1000));
  if (invalid) return fail(400, `Invalid capsule: ${invalid}`);

  try {
    const blob = new Blob([JSON.stringify(payload)], {
      type: "application/json",
    });
    const formData = new FormData();
    formData.append("file", blob, `capsule-${Date.now()}.json`);
    formData.append("network", "public");
    // Private metadata: visible to our API key only, never served by IPFS.
    formData.append("keyvalues", JSON.stringify({ tck: key, tcv: "4" }));

    const response = await fetch("https://uploads.pinata.cloud/v3/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${jwt}` },
      body: formData,
    });

    if (!response.ok) {
      console.error("Pinata upload failed", response.status, await response.text());
      return fail(502, "Upload to IPFS failed");
    }

    const result = (await response.json()) as { data?: { cid?: string } };
    const cid = result.data?.cid;
    if (!cid) return fail(502, "Upload to IPFS returned no CID");
    return NextResponse.json({ cid });
  } catch (error: unknown) {
    console.error("Upload error", error);
    return fail(500, "Upload failed");
  }
}
