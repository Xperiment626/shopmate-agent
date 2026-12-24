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
  /**
   * Tool calls and results that led to this assistant reply. Replaying them on
   * the next request lets the model remember what it already verified (e.g. a
   * return's eligibility) instead of only seeing its own text.
   */
  toolMessages?: Anthropic.Messages.MessageParam[];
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
  /** The tool_use / tool_result messages produced in this run (for the next turn). */
  toolMessages: Anthropic.Messages.MessageParam[];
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
const MAX_TURNS = 8;
const MAX_CHARS = 800;
/** Replayed tool results are input tokens too: only the newest ones that fit are kept. */
const MAX_TOOL_CHARS = 24_000;

type StateVerifier = (state: unknown) => Anthropic.Messages.MessageParam[] | null;

/**
 * Validate and trim untrusted chat history coming from the browser.
 * Assistant turns may carry a signed `state` with their tool messages; it is
 * only used if `verifyState` accepts the signature, so a client cannot inject
 * fake tool results.
 */
export function sanitizeHistory(raw: unknown, verifyState?: StateVerifier): ChatTurn[] {
  if (!Array.isArray(raw)) throw new Error("messages must be an array");
  const turns = raw
    .filter(
      (m): m is ChatTurn & { state?: unknown } =>
        !!m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim() !== "",
    )
    .map((m): ChatTurn => {
      const turn: ChatTurn = { role: m.role, content: m.content.slice(0, MAX_CHARS) };
      if (m.role === "assistant" && verifyState && m.state) {
        const toolMessages = verifyState(m.state);
        if (toolMessages?.length) turn.toolMessages = toolMessages;
      }
      return turn;
    })
    .slice(-MAX_TURNS);
  let room = MAX_TOOL_CHARS;
  for (const turn of [...turns].reverse()) {
    if (!turn.toolMessages) continue;
    room -= JSON.stringify(turn.toolMessages).length;
    if (room < 0) delete turn.toolMessages;
  }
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
  const messages: Anthropic.Messages.MessageParam[] = history.flatMap((t) => [
    ...(t.toolMessages ?? []),
    { role: t.role, content: t.content } as Anthropic.Messages.MessageParam,
  ]);
  const firstNew = messages.length;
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
        toolMessages: messages.slice(firstNew),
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
    toolMessages: [],
  };
}
