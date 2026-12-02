import Anthropic from "@anthropic-ai/sdk";
import { NextResponse } from "next/server";
import { DEFAULT_MODEL, runAgent, sanitizeHistory } from "@/lib/agent";
import { clientIp, DEMO_LIMITS, RateLimiter } from "@/lib/limits";
import { signState, verifyState } from "@/lib/state";

export const runtime = "nodejs";
export const maxDuration = 60;

const limiter = new RateLimiter(DEMO_LIMITS);

export async function POST(req: Request) {
  if (process.env.CHAT_DISABLED === "true") {
    return NextResponse.json({ error: "The demo chat is paused right now." }, { status: 503 });
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json(
      { error: "ANTHROPIC_API_KEY is not set. Copy .env.example to .env.local and add your key." },
      { status: 500 },
    );
  }

  let history;
  try {
    const body = await req.json();
    history = sanitizeHistory(body?.messages, verifyState);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Invalid request" }, { status: 400 });
  }

  // Count only valid requests, right before spending tokens.
  const limit = limiter.check(clientIp(req));
  if (!limit.ok) {
    return NextResponse.json(
      { error: limit.reason },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }

  try {
    const result = await runAgent({
      client: new Anthropic(),
      history,
      model: process.env.ANTHROPIC_MODEL || DEFAULT_MODEL,
    });
    console.log(
      JSON.stringify({
        event: "agent_run",
        stoppedBy: result.stoppedBy,
        tools: result.trace.filter((s) => s.type === "tool").map((s) => (s.type === "tool" ? s.name : "")),
        ...result.usage,
        totalMs: result.totalMs,
      }),
    );
    const { toolMessages, ...publicResult } = result;
    return NextResponse.json({ ...publicResult, state: signState(toolMessages) });
  } catch (err) {
    const status = err instanceof Anthropic.APIError && err.status ? err.status : 500;
    console.error("agent_error", err);
    return NextResponse.json(
      { error: status === 429 ? "Too many requests, try again in a moment." : "The assistant is unavailable right now." },
      { status },
    );
  }
}
