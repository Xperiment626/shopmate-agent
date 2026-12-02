import type Anthropic from "@anthropic-ai/sdk";
import { systemPrompt } from "./prompt";
import { executeTool, TOOLS } from "./tools";

/**
 * The agent loop: call Claude, run any tools it asks for, feed the results
 * back, repeat until it answers in text or the step budget runs out.
 *
 * The client is injected (anything with `messages.create`) so tests can run
 * the full loop against a scripted fake without network calls or an API key.
 */

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export type TraceStep =
  | { type: "llm"; step: number; ms: number; inputTokens: number; outputTokens: number; stopReason: string | null }
  | { type: "tool"; step: number; name: string; input: unknown; output: unknown; ms: number };

export interface AgentResult {
  reply: string;
  trace: TraceStep[];
  usage: { inputTokens: number; outputTokens: number };
  totalMs: number;
  stoppedBy: "answer" | "max_steps" | "refusal" | "max_tokens";
}

export interface LlmClient {
  messages: {
    create(params: Anthropic.Messages.MessageCreateParamsNonStreaming): Promise<Anthropic.Messages.Message>;
  };
}

export interface RunOptions {
  client: LlmClient;
  history: ChatTurn[];
  model?: string;
  maxSteps?: number;
  now?: Date;
}

// Haiku keeps the public demo cheap; set ANTHROPIC_MODEL to use a larger model.
export const DEFAULT_MODEL = "claude-haiku-5-5";
const MAX_TURNS = 12;
const MAX_CHARS = 1500;

/** Validate and trim untrusted chat history coming from the browser. */
export function sanitizeHistory(raw: unknown): ChatTurn[] {
  if (!Array.isArray(raw)) throw new Error("messages must be an array");
  const turns = raw
    .filter(
      (m): m is ChatTurn =>
        !!m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim() !== "",
    )
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }))
    .slice(-MAX_TURNS);
  // The API requires the conversation to start with a user turn and end with one.
  while (turns.length && turns[0].role !== "user") turns.shift();
  if (!turns.length || turns[turns.length - 1].role !== "user") throw new Error("last message must be from the user");
  return turns;
}

export async function runAgent({
  client,
  history,
  model = DEFAULT_MODEL,
  maxSteps = 5,
  now = new Date(),
}: RunOptions): Promise<AgentResult> {
  const started = Date.now();
  const messages: Anthropic.Messages.MessageParam[] = history.map((t) => ({ role: t.role, content: t.content }));
  const trace: TraceStep[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };

  for (let step = 1; step <= maxSteps; step++) {
    const t0 = Date.now();
    const res = await client.messages.create({
      model,
      max_tokens: 600,
      system: systemPrompt(now),
      tools: TOOLS,
      messages,
    });
    usage.inputTokens += res.usage.input_tokens;
    usage.outputTokens += res.usage.output_tokens;
    trace.push({
      type: "llm",
      step,
      ms: Date.now() - t0,
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
      stopReason: res.stop_reason,
    });

    const text = res.content
      .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();

    if (res.stop_reason !== "tool_use") {
      const stoppedBy = res.stop_reason === "refusal" ? "refusal" : res.stop_reason === "max_tokens" ? "max_tokens" : "answer";
      return {
        reply: text || "Sorry, I couldn't put together an answer. Could you rephrase that?",
        trace,
        usage,
        totalMs: Date.now() - started,
        stoppedBy,
      };
    }

    // Run every tool the model asked for in this turn, then send all results back together.
    messages.push({ role: "assistant", content: res.content });
    const results: Anthropic.Messages.ToolResultBlockParam[] = [];
    for (const block of res.content) {
      if (block.type !== "tool_use") continue;
      const t1 = Date.now();
      const output = executeTool(block.name, block.input, { now });
      trace.push({ type: "tool", step, name: block.name, input: block.input, output, ms: Date.now() - t1 });
      results.push({
        type: "tool_result",
        tool_use_id: block.id,
        content: JSON.stringify(output),
        is_error: typeof output === "object" && output !== null && "error" in output,
      });
    }
    messages.push({ role: "user", content: results });
  }

  return {
    reply: "This is taking more steps than expected, so I've stopped here. A human agent can help you with this.",
    trace,
    usage,
    totalMs: Date.now() - started,
    stoppedBy: "max_steps",
  };
}
