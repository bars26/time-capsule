// lib/kv.ts
// Tiny key-value layer for notification state.
//
// Production: Upstash Redis (Vercel Marketplace integration), configured by
// KV_REST_API_URL / KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL / _TOKEN).
// Local dev without those vars: an in-memory stand-in, so the routes can be
// exercised end to end. In production a missing store is an error, never a
// silent in-memory fallback.

import { Redis } from "@upstash/redis";

export type Kv = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts?: { nx?: boolean; ex?: number }): Promise<boolean>;
  del(key: string): Promise<void>;
  hset(key: string, field: string, value: string): Promise<void>;
  hgetall(key: string): Promise<Record<string, string>>;
  hdel(key: string, field: string): Promise<void>;
  sadd(key: string, member: string): Promise<void>;
  srem(key: string, member: string): Promise<void>;
  smembers(key: string): Promise<string[]>;
  zadd(key: string, score: number, member: string): Promise<void>;
  zrangeByScore(key: string, max: number, limit: number): Promise<string[]>;
  zrem(key: string, member: string): Promise<void>;
};

function redisKv(url: string, token: string): Kv {
  const r = new Redis({ url, token, automaticDeserialization: false });
  return {
    async get(k) {
      return (await r.get<string>(k)) ?? null;
    },
    async set(k, v, o) {
      const res = o?.nx
        ? o.ex
          ? await r.set(k, v, { nx: true, ex: o.ex })
          : await r.set(k, v, { nx: true })
        : o?.ex
          ? await r.set(k, v, { ex: o.ex })
          : await r.set(k, v);
      return res === "OK";
    },
    async del(k) {
      await r.del(k);
    },
    async hset(k, f, v) {
      await r.hset(k, { [f]: v });
    },
    async hgetall(k) {
      return ((await r.hgetall<Record<string, string>>(k)) ?? {}) as Record<string, string>;
    },
    async hdel(k, f) {
      await r.hdel(k, f);
    },
    async sadd(k, m) {
      await r.sadd(k, m);
    },
    async srem(k, m) {
      await r.srem(k, m);
    },
    async smembers(k) {
      return (await r.smembers(k)).map(String);
    },
    async zadd(k, s, m) {
      await r.zadd(k, { score: s, member: m });
    },
    async zrangeByScore(k, max, limit) {
      const res = await r.zrange<string[]>(k, 0, max, {
        byScore: true,
        offset: 0,
        count: limit,
      });
      return res.map(String);
    },
    async zrem(k, m) {
      await r.zrem(k, m);
    },
  };
}

function memoryKv(): Kv {
  const strings = new Map<string, { v: string; exp?: number }>();
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const zsets = new Map<string, Map<string, number>>();
  const live = (k: string) => {
    const e = strings.get(k);
    if (e?.exp && e.exp < Date.now()) strings.delete(k);
    return strings.get(k);
  };
  const of = <T>(m: Map<string, T>, k: string, make: () => T) => {
    if (!m.has(k)) m.set(k, make());
    return m.get(k)!;
  };
  return {
    async get(k) {
      return live(k)?.v ?? null;
    },
    async set(k, v, o) {
      if (o?.nx && live(k)) return false;
      strings.set(k, { v, exp: o?.ex ? Date.now() + o.ex * 1000 : undefined });
      return true;
    },
    async del(k) {
      strings.delete(k);
      hashes.delete(k);
      sets.delete(k);
      zsets.delete(k);
    },
    async hset(k, f, v) {
      of(hashes, k, () => new Map()).set(f, v);
    },
    async hgetall(k) {
      return Object.fromEntries(hashes.get(k) ?? []);
    },
    async hdel(k, f) {
      hashes.get(k)?.delete(f);
    },
    async sadd(k, m) {
      of(sets, k, () => new Set()).add(m);
    },
    async srem(k, m) {
      sets.get(k)?.delete(m);
    },
    async smembers(k) {
      return [...(sets.get(k) ?? [])];
    },
    async zadd(k, s, m) {
      of(zsets, k, () => new Map()).set(m, s);
    },
    async zrangeByScore(k, max, limit) {
      return [...(zsets.get(k) ?? [])]
        .filter(([, s]) => s <= max)
        .sort((a, b) => a[1] - b[1])
        .slice(0, limit)
        .map(([m]) => m);
    },
    async zrem(k, m) {
      zsets.get(k)?.delete(m);
    },
  };
}

let cached: Kv | null = null;

/** Returns the store, or null when it isn't configured in production. */
export function getKv(): Kv | null {
  if (cached) return cached;
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token =
    process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) cached = redisKv(url, token);
  else if (process.env.NODE_ENV !== "production" || process.env.TC_MEMORY_KV === "1")
    cached = memoryKv();
  return cached;
}
