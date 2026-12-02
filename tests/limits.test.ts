import { describe, expect, it } from "vitest";
import { RateLimiter } from "@/lib/limits";

const cfg = { perIpRequests: 3, perIpWindowMs: 60_000, dailyRequests: 5 };
const t0 = Date.parse("2026-12-01T12:00:00Z");

describe("RateLimiter", () => {
  it("blocks an IP after its per-window quota and frees it after the window", () => {
    const rl = new RateLimiter(cfg);
    for (let i = 0; i < 3; i++) expect(rl.check("1.1.1.1", t0 + i).ok).toBe(true);
    const blocked = rl.check("1.1.1.1", t0 + 10);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect(rl.check("2.2.2.2", t0 + 10).ok).toBe(true); // other IPs unaffected
    expect(rl.check("1.1.1.1", t0 + 61_000).ok).toBe(true);
  });

  it("enforces the daily cap across all IPs and resets the next day", () => {
    const rl = new RateLimiter(cfg);
    for (let i = 0; i < 5; i++) expect(rl.check(`10.0.0.${i}`, t0).ok).toBe(true);
    expect(rl.check("10.0.0.99", t0).ok).toBe(false);
    expect(rl.check("10.0.0.99", t0 + 86_400_000).ok).toBe(true);
  });
});
