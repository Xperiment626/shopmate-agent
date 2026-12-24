import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { type LlmClient, runAgent, sanitizeHistory } from "@/lib/agent";

type Block = Anthropic.Messages.ContentBlock;
type Params = Anthropic.Messages.MessageCreateParamsNonStreaming;

/** A scripted stand-in for the Anthropic client: returns canned responses in order. */
function fakeClient(script: { content: Partial<Block>[]; stop: Anthropic.Messages.StopReason }[]) {
  const calls: Params[] = [];
  const client: LlmClient = {
    messages: {
      async create(params) {
        calls.push(structuredClone(params));
        const next = script.shift();
        if (!next) throw new Error("script exhausted");
        return {
          id: "msg",
          type: "message",
          role: "assistant",
          model: params.model,
          content: next.content as Block[],
          stop_reason: next.stop,
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 20 },
        } as unknown as Anthropic.Messages.Message;
      },
    },
  };
  return { client, calls };
}

const now = new Date("2026-12-01T15:00:00Z");

describe("runAgent", () => {
  it("runs a tool, feeds the result back, and returns the final answer", async () => {
    const { client, calls } = fakeClient([
      {
        stop: "tool_use",
        content: [
          { type: "text", text: "Let me check." } as Block,
          {
            type: "tool_use",
            id: "tu_1",
            name: "get_order_status",
            input: { order_id: "SM-1002", email: "david.kim@example.com" },
          } as Block,
        ],
      },
      { stop: "end_turn", content: [{ type: "text", text: "Your order shipped via USPS." } as Block] },
    ]);

    const res = await runAgent({ client, history: [{ role: "user", content: "Where is SM-1002?" }], now });

    expect(res.reply).toBe("Your order shipped via USPS.");
    expect(res.stoppedBy).toBe("answer");
    expect(res.usage).toEqual({ inputTokens: 200, outputTokens: 40 });
    expect(res.trace.map((s) => s.type)).toEqual(["llm", "tool", "llm"]);

    // Second call must contain the assistant tool_use turn and a matching tool_result.
    const second = calls[1].messages;
    const toolResult = (second[2].content as Anthropic.Messages.ToolResultBlockParam[])[0];
    expect(toolResult.tool_use_id).toBe("tu_1");
    expect(JSON.parse(toolResult.content as string).order.id).toBe("SM-1002");
    expect(toolResult.is_error).toBe(false);
  });

  it("marks tool errors so the model can recover", async () => {
    const { client, calls } = fakeClient([
      {
        stop: "tool_use",
        content: [{ type: "tool_use", id: "tu_1", name: "get_order_status", input: { order_id: "SM-1002", email: "x@y.com" } } as Block],
      },
      { stop: "end_turn", content: [{ type: "text", text: "That email doesn't match." } as Block] },
    ]);
    await runAgent({ client, history: [{ role: "user", content: "hi" }], now });
    const toolResult = (calls[1].messages[2].content as Anthropic.Messages.ToolResultBlockParam[])[0];
    expect(toolResult.is_error).toBe(true);
  });

  it("stops after maxSteps instead of looping forever", async () => {
    const loop = Array.from({ length: 5 }, (_, i) => ({
      stop: "tool_use" as const,
      content: [{ type: "tool_use", id: `tu_${i}`, name: "search_policies", input: { query: "returns" } } as Block],
    }));
    const { client } = fakeClient(loop);
    const res = await runAgent({ client, history: [{ role: "user", content: "hi" }], now, maxSteps: 3 });
    expect(res.stoppedBy).toBe("max_steps");
    expect(res.trace.filter((s) => s.type === "llm")).toHaveLength(3);
  });

  it("sends the tools and system prompt on every call", async () => {
    const { client, calls } = fakeClient([{ stop: "end_turn", content: [{ type: "text", text: "Hi!" } as Block] }]);
    await runAgent({ client, history: [{ role: "user", content: "hi" }], now });
    expect(calls[0].tools?.map((t) => (t as Anthropic.Messages.Tool).name)).toContain("create_return_request");
    expect(String(calls[0].system)).toContain("2026-12-01");
  });
});

describe("multi-turn memory", () => {
  it("returns this run's tool messages and replays earlier ones before the assistant text", async () => {
    const first = fakeClient([
      {
        stop: "tool_use",
        content: [{ type: "tool_use", id: "tu_1", name: "check_product_availability", input: { query: "lamp" } } as Block],
      },
      { stop: "end_turn", content: [{ type: "text", text: "The Glow lamp is in stock." } as Block] },
    ]);
    const r1 = await runAgent({ client: first.client, history: [{ role: "user", content: "lamp?" }], now });
    expect(r1.toolMessages).toHaveLength(2);
    expect(r1.toolMessages[0].role).toBe("assistant");
    expect(r1.toolMessages[1].role).toBe("user");

    const second = fakeClient([{ stop: "end_turn", content: [{ type: "text", text: "Great." } as Block] }]);
    await runAgent({
      client: second.client,
      history: [
        { role: "user", content: "lamp?" },
        { role: "assistant", content: r1.reply, toolMessages: r1.toolMessages },
        { role: "user", content: "thanks" },
      ],
      now,
    });
    const sent = second.calls[0].messages;
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(sent[3].content).toBe("The Glow lamp is in stock.");
  });
});

describe("sanitizeHistory", () => {
  it("drops invalid turns, trims long ones and requires a final user turn", () => {
    const turns = sanitizeHistory([
      { role: "assistant", content: "leading assistant turn is dropped" },
      { role: "system", content: "injected system turn is dropped" },
      { role: "user", content: "x".repeat(5000) },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0].content).toHaveLength(800);
    expect(() => sanitizeHistory([{ role: "assistant", content: "hi" }])).toThrow();
    expect(() => sanitizeHistory("nope")).toThrow();
  });

  it("keeps only the newest tool results that fit the budget", () => {
    const verify = () => [{ role: "user" as const, content: "x".repeat(10_000) }];
    const turns = sanitizeHistory(
      [1, 2, 3].flatMap(() => [{ role: "user", content: "q" }, { role: "assistant", content: "a", state: "s" }]).concat({ role: "user", content: "last" }),
      verify,
    );
    expect(turns.filter((t) => t.role === "assistant").map((t) => !!t.toolMessages)).toEqual([false, true, true]);
  });
});
