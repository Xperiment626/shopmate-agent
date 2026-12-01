import { describe, expect, it } from "vitest";
import { executeTool, TOOLS } from "@/lib/tools";
import { businessDaysBetween } from "@/lib/store";

const ctx = { now: new Date("2026-12-01T15:00:00Z") };
const run = (name: string, input: unknown) => executeTool(name, input, ctx) as Record<string, any>;

describe("tool schemas", () => {
  it("every tool has a name, description and object schema", () => {
    for (const t of TOOLS) {
      expect(t.name).toMatch(/^[a-z_]+$/);
      expect(t.description!.length).toBeGreaterThan(20);
      expect(t.input_schema.type).toBe("object");
    }
  });
});

describe("get_order_status", () => {
  it("returns the order when ID and email match, without echoing the email", () => {
    const r = run("get_order_status", { order_id: "sm-1002", email: "David.Kim@example.com " });
    expect(r.order.id).toBe("SM-1002");
    expect(r.order.status).toBe("shipped");
    expect(r.order.email).toBeUndefined();
  });

  it("refuses when the email does not match (no data leak)", () => {
    const r = run("get_order_status", { order_id: "SM-1002", email: "someone@else.com" });
    expect(r.error).toBeDefined();
    expect(r.order).toBeUndefined();
  });

  it("flags shipments older than 10 business days as lost", () => {
    const r = run("get_order_status", { order_id: "SM-1006", email: "peter.brown@example.com" });
    expect(r.flag).toMatch(/lost/i);
  });
});

describe("returns", () => {
  const base = { order_id: "SM-1001", email: "ana.torres@example.com" };

  it("allows a delivered item inside the window", () => {
    expect(run("check_return_eligibility", { ...base, sku: "AUD-100" })).toMatchObject({ eligible: true });
  });

  it("blocks items outside the 30-day window", () => {
    const r = run("check_return_eligibility", { order_id: "SM-1004", email: "john.smith@example.com", sku: "AUD-200" });
    expect(r).toMatchObject({ eligible: false });
    expect(r.reason).toMatch(/window/);
  });

  it("blocks final-sale and personal-care items", () => {
    const e = { order_id: "SM-1005", email: "lucia.vera@example.com" };
    expect(run("check_return_eligibility", { ...e, sku: "HOM-430" }).reason).toMatch(/final-sale/);
    expect(run("check_return_eligibility", { ...e, sku: "ACC-510" }).reason).toMatch(/personal-care/);
  });

  it("blocks undelivered orders", () => {
    const r = run("check_return_eligibility", { order_id: "SM-1003", email: "maria.lopez@example.com", sku: "HOM-410" });
    expect(r.reason).toMatch(/not been delivered/);
  });

  it("guardrail: create_return_request needs explicit confirmation", () => {
    const r = run("create_return_request", { ...base, sku: "AUD-100", reason: "fit", customer_confirmed: false });
    expect(r.error).toMatch(/confirm/);
  });

  it("guardrail: create_return_request re-checks eligibility in code", () => {
    const r = run("create_return_request", {
      order_id: "SM-1005",
      email: "lucia.vera@example.com",
      sku: "HOM-430",
      reason: "changed mind",
      customer_confirmed: true,
    });
    expect(r.error).toMatch(/Not eligible/);
  });

  it("creates an RMA when eligible and confirmed", () => {
    const r = run("create_return_request", { ...base, sku: "AUD-100", reason: "uncomfortable", customer_confirmed: true });
    expect(r.rma).toMatch(/^RMA-\d{5}$/);
  });
});

describe("other tools", () => {
  it("reports stock and restock time", () => {
    const r = run("check_product_availability", { query: "Aria Pro headphones" });
    expect(r.results[0]).toMatchObject({ sku: "AUD-200", inStock: false, restockInDays: 9 });
  });

  it("escalates with a ticket ID", () => {
    expect(run("escalate_to_human", { summary: "Lost package SM-1006", priority: "high" }).ticket).toMatch(/^TCK-/);
  });

  it("returns errors as data instead of throwing", () => {
    expect(run("does_not_exist", {}).error).toMatch(/Unknown tool/);
    expect(run("search_policies", {}).error).toBeDefined();
  });
});

describe("businessDaysBetween", () => {
  it("skips weekends", () => {
    // Fri 2026-11-27 → Mon 2026-11-30 is 1 business day.
    expect(businessDaysBetween("2026-11-27", new Date("2026-11-30T12:00:00Z"))).toBe(1);
  });
});
