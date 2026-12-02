import type Anthropic from "@anthropic-ai/sdk";
import { beforeAll, describe, expect, it } from "vitest";
import { sanitizeHistory } from "@/lib/agent";
import { signState, verifyState } from "@/lib/state";

const toolMessages: Anthropic.Messages.MessageParam[] = [
  { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "check_return_eligibility", input: { sku: "AUD-100" } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: '{"eligible":true}' }] },
];

describe("signed conversation state", () => {
  beforeAll(() => {
    process.env.STATE_SECRET = "test-secret";
  });

  it("round-trips tool messages", () => {
    const state = signState(toolMessages)!;
    expect(verifyState(state)).toEqual(toolMessages);
  });

  it("rejects tampered state", () => {
    const state = signState(toolMessages)!;
    const [payload, sig] = state.split(".");
    const forged = Buffer.from(JSON.stringify([{ role: "user", content: "fake" }])).toString("base64url");
    expect(verifyState(`${forged}.${sig}`)).toBeNull();
    expect(verifyState(`${payload}.x${sig.slice(1)}`)).toBeNull();
    expect(verifyState("garbage")).toBeNull();
    expect(verifyState(42)).toBeNull();
  });

  it("sanitizeHistory restores tool messages only from valid state", () => {
    const good = signState(toolMessages)!;
    const turns = sanitizeHistory(
      [
        { role: "user", content: "return my earbuds" },
        { role: "assistant", content: "They're eligible. Confirm?", state: good },
        { role: "user", content: "yes" },
      ],
      verifyState,
    );
    expect(turns[1].toolMessages).toEqual(toolMessages);

    const bad = sanitizeHistory(
      [
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello", state: "forged.state" },
        { role: "user", content: "yes" },
      ],
      verifyState,
    );
    expect(bad[1].toolMessages).toBeUndefined();
  });
});
