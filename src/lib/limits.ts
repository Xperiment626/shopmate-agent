import { createHash } from "node:crypto";

/**
 * Cost guardrails for the public demo.
 *
 * - Per-IP window and per-IP day: one visitor can't hammer the API.
 * - Daily cap: an upper bound on conversations answered per day, for everybody.
 * - Kill switch: set CHAT_DISABLED=true in the environment to turn chat off.
 *
 * Counts live in memory and in a store shared by every server instance (Vercel's
 * Runtime Cache in production, see the route). The shared store has no atomic
 * increment, so two instances may let a few extra requests through; the hard
 * ceiling on spend is still the prepaid API credit and the spend limit set in
 * the Anthropic Console.
 */

export interface LimitConfig {
  perIpRequests: number;
  perIpWindowMs: number;
  perIpDaily: number;
  dailyRequests: number;
}

/** A typo in the environment must never remove a limit. */
export function limitFrom(value: string | undefined, fallback: number): number {
  const n = Number(value?.trim() || NaN);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export const DEMO_LIMITS: LimitConfig = {
  perIpRequests: limitFrom(process.env.RATE_LIMIT_PER_IP, 6),
  perIpWindowMs: 10 * 60 * 1000, // 10 minutes
  perIpDaily: limitFrom(process.env.RATE_LIMIT_PER_IP_DAY, 15),
  dailyRequests: limitFrom(process.env.DAILY_REQUEST_CAP, 40),
};

export interface CountStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: number, options: { ttl: number }): Promise<void>;
}

export type LimitResult = { ok: true } | { ok: false; reason: string; retryAfterSec: number };

const DAY_MS = 86_400_000;

export class RateLimiter {
  private counts = new Map<string, { n: number; until: number }>();

  constructor(
    private cfg: LimitConfig,
    private store?: CountStore,
  ) {}

  /** Counts the request if it is allowed. Refused requests don't count. */
  async check(ip: string, now = Date.now()): Promise<LimitResult> {
    const who = createHash("sha256").update(network(ip)).digest("base64url").slice(0, 16);
    const windows = [
      { id: "all", ms: DAY_MS, max: this.cfg.dailyRequests, reason: "The demo reached its daily limit. Please come back tomorrow." },
      { id: `day:${who}`, ms: DAY_MS, max: this.cfg.perIpDaily, reason: "You've reached today's limit for this demo. Please come back tomorrow." },
      {
        id: `ip:${who}`,
        ms: this.cfg.perIpWindowMs,
        max: this.cfg.perIpRequests,
        reason: "You're sending messages too quickly for this demo. Please wait a few minutes.",
      },
    ].map((w) => {
      const slot = Math.floor(now / w.ms);
      return { ...w, key: `${w.id}:${slot}`, until: (slot + 1) * w.ms };
    });

    const shared = await Promise.all(windows.map((w) => this.read(w.key)));

    // No awaits from here to the increment: requests in the same instance can't slip past each other.
    const used = windows.map((w, i) => Math.max(this.counts.get(w.key)?.n ?? 0, shared[i]));
    const full = windows.find((w, i) => used[i] >= w.max);
    if (full) return { ok: false, reason: full.reason, retryAfterSec: Math.ceil((full.until - now) / 1000) };

    if (this.counts.size > 5000) for (const [key, c] of this.counts) if (c.until <= now) this.counts.delete(key);
    windows.forEach((w, i) => this.counts.set(w.key, { n: used[i] + 1, until: w.until }));

    await Promise.all(windows.map((w, i) => this.write(w.key, used[i] + 1, Math.ceil((w.until - now) / 1000))));
    return { ok: true };
  }

  private async read(key: string): Promise<number> {
    try {
      const n = Number(await this.store?.get(key));
      return Number.isFinite(n) ? n : 0;
    } catch (err) {
      console.error("limit_store_read", err); // the in-memory count still applies
      return 0;
    }
  }

  private async write(key: string, n: number, ttl: number): Promise<void> {
    try {
      await this.store?.set(key, n, { ttl });
    } catch (err) {
      console.error("limit_store_write", err);
    }
  }
}

/** One home or server with IPv6 owns billions of addresses: count its /64 network as one visitor. */
function network(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

export function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  return (fwd?.split(",")[0] || req.headers.get("x-real-ip") || "unknown").trim();
}
