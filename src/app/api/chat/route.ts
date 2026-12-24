import Anthropic from "@anthropic-ai/sdk";
import { getCache } from "@vercel/functions";
import { checkBotId } from "botid/server";
import { NextResponse } from "next/server";
import { DEFAULT_MODEL, runAgent, sanitizeHistory } from "@/lib/agent";
import { clientIp, DEMO_LIMITS, RateLimiter } from "@/lib/limits";
import { signState, verifyState } from "@/lib/state";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_BODY_CHARS = 120_000;

// Shared by every instance on Vercel; in local development it is a plain in-memory cache.
const limiter = new RateLimiter(DEMO_LIMITS, {
  get: (key) => getCache({ namespace: "limits" }).get(key),
  set: (key, value, options) => getCache({ namespace: "limits" }).set(key, value, options),
});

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

  // Scripts and bots never reach the model. Always "human" in local development.
  if ((await checkBotId()).isBot) {
    return NextResponse.json({ error: "This demo only answers people using the page. Reload it and try again." }, { status: 403 });
  }

  let history;
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY_CHARS) {
      return NextResponse.json({ error: "This conversation is too long for the demo. Reload the page to start again." }, { status: 413 });
    }
    const body = JSON.parse(raw);
    history = sanitizeHistory(body?.messages, verifyState);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Invalid request" }, { status: 400 });
  }

  // Count only valid requests, right before spending tokens.
  const limit = await limiter.check(clientIp(req));
  if (!limit.ok) {
    return NextResponse.json(
      { error: limit.reason },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSec) } },
    );
  }

  try {
    const result = await runAgent({
      client: new Anthropic({ maxRetries: 1, timeout: 25_000 }),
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
