import { createHmac, timingSafeEqual } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";

/**
 * Signs the tool messages of an assistant turn so the browser can hold them
 * between requests without being able to edit them. Format:
 * base64url(json) + "." + base64url(hmac-sha256).
 */

const MAX_STATE_CHARS = 40_000;

function secret(): string {
  const s = process.env.STATE_SECRET || process.env.ANTHROPIC_API_KEY;
  if (!s) throw new Error("No secret available to sign conversation state");
  return s;
}

const mac = (payload: string) => createHmac("sha256", secret()).update(payload).digest("base64url");

export function signState(messages: Anthropic.Messages.MessageParam[]): string | undefined {
  if (!messages.length) return undefined;
  const payload = Buffer.from(JSON.stringify(messages)).toString("base64url");
  const state = `${payload}.${mac(payload)}`;
  return state.length <= MAX_STATE_CHARS ? state : undefined;
}

export function verifyState(state: unknown): Anthropic.Messages.MessageParam[] | null {
  if (typeof state !== "string" || state.length > MAX_STATE_CHARS) return null;
  const [payload, sig] = state.split(".");
  if (!payload || !sig) return null;
  const expected = Buffer.from(mac(payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
