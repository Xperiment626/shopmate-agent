/**
 * Cost guardrails for the public demo.
 *
 * - Per-IP sliding window: stops one visitor from hammering the API.
 * - Daily cap: an upper bound on model calls per server instance per day.
 * - Kill switch: set CHAT_DISABLED=true in the environment to turn chat off.
 *
 * Counters live in memory, so they are per serverless instance and reset on
 * cold starts. That is fine as a safety net for a demo; the hard ceiling on
 * spend is the prepaid API credit balance plus the spend limit in the
 * Anthropic Console. A multi-instance production setup would keep these
 * counters in Redis or a database instead.
 */

export interface LimitConfig {
  perIpRequests: number;
  perIpWindowMs: number;
  dailyRequests: number;
}

export const DEMO_LIMITS: LimitConfig = {
  perIpRequests: Number(process.env.RATE_LIMIT_PER_IP ?? 8),
  perIpWindowMs: 10 * 60 * 1000, // 10 minutes
  dailyRequests: Number(process.env.DAILY_REQUEST_CAP ?? 150),
};

export type LimitResult = { ok: true } | { ok: false; reason: string; retryAfterSec: number };

export class RateLimiter {
  private hits = new Map<string, number[]>();
  private day = "";
  private dayCount = 0;

  constructor(private cfg: LimitConfig) {}

  check(ip: string, now = Date.now()): LimitResult {
    const today = new Date(now).toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.dayCount = 0;
    }
    if (this.dayCount >= this.cfg.dailyRequests) {
      const midnight = Date.parse(`${today}T00:00:00Z`) + 86_400_000;
      return {
        ok: false,
        reason: "The demo reached its daily limit. Please come back tomorrow.",
        retryAfterSec: Math.ceil((midnight - now) / 1000),
      };
    }

    const windowStart = now - this.cfg.perIpWindowMs;
    const recent = (this.hits.get(ip) ?? []).filter((t) => t > windowStart);
    if (recent.length >= this.cfg.perIpRequests) {
      this.hits.set(ip, recent);
      return {
        ok: false,
        reason: "You're sending messages too quickly for this demo. Please wait a few minutes.",
        retryAfterSec: Math.ceil((recent[0] + this.cfg.perIpWindowMs - now) / 1000),
      };
    }

    recent.push(now);
    this.hits.set(ip, recent);
    this.dayCount++;
    // Keep the map from growing without bound.
    if (this.hits.size > 5000) {
      for (const [key, times] of this.hits) if (times.every((t) => t <= windowStart)) this.hits.delete(key);
    }
    return { ok: true };
  }
}

export function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  return (fwd?.split(",")[0] || req.headers.get("x-real-ip") || "unknown").trim();
}
