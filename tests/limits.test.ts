import { describe, expect, it, vi } from "vitest";
import { type CountStore, limitFrom, RateLimiter } from "@/lib/limits";

const cfg = { perIpRequests: 3, perIpWindowMs: 60_000, perIpDaily: 4, dailyRequests: 6 };
const t0 = Date.parse("2026-12-01T12:00:00Z");

function sharedStore(): CountStore {
  const data = new Map<string, number>();
  return { get: async (k) => data.get(k) ?? null, set: async (k, v) => void data.set(k, v) };
}

describe("RateLimiter", () => {
  it("blocks an IP after its per-window quota and frees it after the window", async () => {
    const rl = new RateLimiter(cfg);
    for (let i = 0; i < 3; i++) expect((await rl.check("1.1.1.1", t0 + i)).ok).toBe(true);
    const blocked = await rl.check("1.1.1.1", t0 + 10);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect((await rl.check("2.2.2.2", t0 + 10)).ok).toBe(true); // other IPs unaffected
    expect((await rl.check("1.1.1.1", t0 + 61_000)).ok).toBe(true);
  });

  it("caps one IP per day even if it waits between windows", async () => {
    const rl = new RateLimiter(cfg);
    for (let i = 0; i < 4; i++) expect((await rl.check("1.1.1.1", t0 + i * 61_000)).ok).toBe(true);
    expect((await rl.check("1.1.1.1", t0 + 5 * 61_000)).ok).toBe(false);
  });

  it("enforces the daily cap across all IPs and resets the next day", async () => {
    const rl = new RateLimiter(cfg);
    for (let i = 0; i < 6; i++) expect((await rl.check(`10.0.0.${i}`, t0)).ok).toBe(true);
    expect((await rl.check("10.0.0.99", t0)).ok).toBe(false);
    expect((await rl.check("10.0.0.99", t0 + 86_400_000)).ok).toBe(true);
  });

  it("shares the counts between server instances", async () => {
    const store = sharedStore();
    for (let i = 0; i < 6; i++) expect((await new RateLimiter(cfg, store).check(`10.0.0.${i}`, t0)).ok).toBe(true);
    expect((await new RateLimiter(cfg, store).check("10.0.0.99", t0)).ok).toBe(false);
  });

  it("does not let simultaneous requests slip past", async () => {
    const rl = new RateLimiter(cfg, sharedStore());
    const results = await Promise.all(Array.from({ length: 20 }, () => rl.check("1.1.1.1", t0)));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
  });

  it("keeps limiting from memory when the shared store fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = async () => Promise.reject(new Error("down"));
    const rl = new RateLimiter(cfg, { get: down, set: down });
    for (let i = 0; i < 3; i++) expect((await rl.check("1.1.1.1", t0)).ok).toBe(true);
    expect((await rl.check("1.1.1.1", t0)).ok).toBe(false);
    log.mockRestore();
  });

  it("treats one IPv6 network as one visitor", async () => {
    const rl = new RateLimiter(cfg);
    for (let i = 1; i <= 3; i++) expect((await rl.check(`2001:db8:0:1::${i}`, t0)).ok).toBe(true);
    expect((await rl.check("2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd", t0)).ok).toBe(false);
    expect((await rl.check("2001:db8:0:2::1", t0)).ok).toBe(true);
  });
});

describe("limitFrom", () => {
  it("falls back when the setting is missing or not a number", () => {
    expect(limitFrom("10", 40)).toBe(10);
    expect(limitFrom("0", 40)).toBe(0);
    for (const bad of [undefined, "", " ", "many", "-1", "Infinity"]) expect(limitFrom(bad, 40)).toBe(40);
  });
});
