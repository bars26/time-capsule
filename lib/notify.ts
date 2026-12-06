// lib/notify.ts  (server only)
// Farcaster / Base App Mini App notifications.
//
// Storage (see lib/kv.ts), all keys prefixed "tc:":
//   tok:<fid>        hash  appFid -> {"url","token"}   (from the signed webhook)
//   fids:<address>   set   FIDs that proved they own this address (link route)
//   addrs:<fid>      set   reverse of the above
//   lang:<fid>       "tr" | "en"
//   unlock           zset  capsule id scored by unlockTime (pending "opened")
//   sent:<kind>:<id> marker so each notification goes out at most once
//   scan:next        next capsule id the cron crawler should look at

import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { TIME_CAPSULE_ABI, TIME_CAPSULE_ADDRESS } from "./contract";
import type { Kv } from "./kv";

export const SITE_URL = "https://timecapsule-base.vercel.app";

export const chain = createPublicClient({
  chain: base,
  transport: http(process.env.BASE_RPC_URL || "https://mainnet.base.org"),
});

export type Capsule = {
  id: bigint;
  sender: string;
  recipient: string;
  unlockTime: number;
  createdAt: number;
  isHidden: boolean;
  title: string;
  coverEmoji: string;
};

export async function readCapsule(id: bigint): Promise<Capsule> {
  const c = await chain.readContract({
    address: TIME_CAPSULE_ADDRESS,
    abi: TIME_CAPSULE_ABI,
    functionName: "getCapsule",
    args: [id],
  });
  return {
    id,
    sender: c[0],
    recipient: c[1],
    unlockTime: Number(c[3]),
    createdAt: Number(c[4]),
    isHidden: c[5],
    title: c[6],
    coverEmoji: c[7],
  };
}

export async function totalCapsules(): Promise<bigint> {
  return chain.readContract({
    address: TIME_CAPSULE_ADDRESS,
    abi: TIME_CAPSULE_ABI,
    functionName: "totalCapsules",
  });
}

// ---------- token storage ----------

export type NotificationDetails = { url: string; token: string };

export async function saveToken(kv: Kv, fid: number, appFid: number, d: NotificationDetails) {
  await kv.hset(`tc:tok:${fid}`, String(appFid), JSON.stringify(d));
}

export async function removeToken(kv: Kv, fid: number, appFid: number) {
  await kv.hdel(`tc:tok:${fid}`, String(appFid));
}

export async function linkAddress(kv: Kv, fid: number, address: string, lang: string) {
  const a = address.toLowerCase();
  await kv.sadd(`tc:fids:${a}`, String(fid));
  await kv.sadd(`tc:addrs:${fid}`, a);
  await kv.set(`tc:lang:${fid}`, lang === "en" ? "en" : "tr");
}

export async function hasToken(kv: Kv, fid: number): Promise<boolean> {
  return Object.keys(await kv.hgetall(`tc:tok:${fid}`)).length > 0;
}

// ---------- messages ----------

type Kind = "recv" | "open";

function relative(seconds: number, lang: "tr" | "en"): string {
  const m = Math.max(1, Math.round(seconds / 60));
  if (m < 60) return lang === "tr" ? `${m} dakika sonra` : `in ${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return lang === "tr" ? `${h} saat sonra` : `in ${h} h`;
  const d = Math.round(h / 24);
  if (d < 60) return lang === "tr" ? `${d} gün sonra` : `in ${d} days`;
  const mo = Math.round(d / 30);
  if (mo < 24) return lang === "tr" ? `${mo} ay sonra` : `in ${mo} months`;
  const y = Math.round(d / 365);
  return lang === "tr" ? `${y} yıl sonra` : `in ${y} years`;
}

function clip(s: string, n: number) {
  return [...s].length <= n ? s : [...s].slice(0, n - 1).join("") + "…";
}

export function buildNotification(kind: Kind, c: Capsule, lang: "tr" | "en") {
  const name = c.title.trim()
    ? `"${c.title.trim()}"`
    : lang === "tr"
      ? "Bir kapsül"
      : "A capsule";
  const emoji = c.coverEmoji || (kind === "open" ? "🔓" : "💌");
  const self = c.sender.toLowerCase() === c.recipient.toLowerCase();
  let title: string, body: string;
  if (kind === "recv") {
    title = lang === "tr" ? "Sana bir kapsül geldi 💌" : "You got a time capsule 💌";
    const when = relative(c.unlockTime - Date.now() / 1000, lang);
    body =
      lang === "tr"
        ? `${emoji} ${name} ${when} açılacak. O zamana kadar kimse okuyamaz.`
        : `${emoji} ${name} unlocks ${when}. No one can read it until then.`;
  } else {
    title = lang === "tr" ? "Kapsülün açıldı 🔓" : "Your capsule is open 🔓";
    const hasTitle = c.title.trim().length > 0;
    body = self
      ? lang === "tr"
        ? hasTitle
          ? `${emoji} Geçmişteki sen ${name} yazmıştı. Şimdi okuyabilirsin.`
          : `${emoji} Geçmişteki sen sana bir mesaj bıraktı. Şimdi okuyabilirsin.`
        : hasTitle
          ? `${emoji} Your past self wrote ${name}. You can read it now.`
          : `${emoji} Your past self left you a message. You can read it now.`
      : lang === "tr"
        ? `${emoji} ${name} artık açılabilir. Dokun ve oku.`
        : `${emoji} ${name} can be opened now. Tap to read.`;
  }
  return {
    notificationId: `${kind}-${c.id}`,
    title: clip(title, 32),
    body: clip(body, 128),
    targetUrl: `${SITE_URL}/c/${c.id}`,
  };
}

// ---------- sending ----------

/**
 * Notify every Farcaster account linked to `address`, at most once per
 * (kind, capsule). Returns how many tokens accepted the notification.
 */
export async function notifyOnce(
  kv: Kv,
  kind: Kind,
  c: Capsule,
  address: string,
): Promise<number> {
  const first = await kv.set(`tc:sent:${kind}:${c.id}`, "1", {
    nx: true,
    ex: 60 * 60 * 24 * 60,
  });
  if (!first) return 0;

  const fids = await kv.smembers(`tc:fids:${address.toLowerCase()}`);
  let delivered = 0;
  for (const fid of fids) {
    const lang = (await kv.get(`tc:lang:${fid}`)) === "en" ? "en" : "tr";
    const n = buildNotification(kind, c, lang);
    const entries = Object.entries(await kv.hgetall(`tc:tok:${fid}`));
    for (const [appFid, raw] of entries) {
      let d: NotificationDetails;
      try {
        d = typeof raw === "string" ? JSON.parse(raw) : (raw as NotificationDetails);
      } catch {
        continue;
      }
      try {
        const res = await fetch(d.url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...n, tokens: [d.token] }),
        });
        if (!res.ok) {
          console.error("notify failed", fid, appFid, res.status, await res.text());
          continue;
        }
        const out = (await res.json()) as {
          result?: { successfulTokens?: string[]; invalidTokens?: string[] };
        };
        if (out.result?.invalidTokens?.includes(d.token)) {
          await removeToken(kv, Number(fid), Number(appFid));
        } else if (out.result?.successfulTokens?.includes(d.token)) {
          delivered++;
        }
      } catch (err) {
        console.error("notify error", fid, appFid, err);
      }
    }
  }
  return delivered;
}

/** Remember a capsule so the cron sends "opened" at its unlock time. */
export async function trackUnlock(kv: Kv, c: Capsule) {
  if (!c.isHidden && c.unlockTime > Date.now() / 1000) {
    await kv.zadd("tc:unlock", c.unlockTime, c.id.toString());
  }
}
