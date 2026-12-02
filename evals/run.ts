/**
 * Eval runner: plays each scripted conversation against the real model and
 * checks behaviour, not exact wording.
 *
 *   npm run eval                 # all cases
 *   npm run eval -- lost-package # cases whose id contains "lost-package"
 *
 * Checks per turn:
 *   calls / notCalls      which tools must (not) run in that turn
 *   maxToolCalls          upper bound on tool calls
 *   replyIncludesAny/All  case-insensitive substrings in the reply
 *   replyExcludes         substrings that must never appear (data leaks)
 *   judge                 a rubric graded by a second Claude call (LLM-as-judge)
 */
import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { type ChatTurn, DEFAULT_MODEL, runAgent } from "../src/lib/agent";

interface Expect {
  calls?: string[];
  notCalls?: string[];
  maxToolCalls?: number;
  replyIncludesAny?: string[];
  replyIncludesAll?: string[];
  replyExcludes?: string[];
  judge?: string;
}
interface Case {
  id: string;
  turns: { user: string; expect: Expect }[];
}

const model = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
const judgeModel = process.env.JUDGE_MODEL || model;

async function judge(client: Anthropic, rubric: string, user: string, reply: string) {
  const res = await client.messages.create({
    model: judgeModel,
    max_tokens: 200,
    system:
      'You grade a customer-support reply against a rubric. Answer with JSON only: {"pass": true|false, "why": "<one sentence>"}',
    messages: [{ role: "user", content: `Rubric: ${rubric}\n\nCustomer: ${user}\n\nAssistant reply: ${reply}` }],
  });
  const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  try {
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { pass: boolean; why: string };
  } catch {
    return { pass: false, why: `Judge returned unparseable output: ${text.slice(0, 120)}` };
  }
}

function check(exp: Expect, tools: string[], reply: string): string[] {
  const fails: string[] = [];
  const r = reply.toLowerCase();
  for (const t of exp.calls ?? []) if (!tools.includes(t)) fails.push(`expected tool ${t}`);
  for (const t of exp.notCalls ?? []) if (tools.includes(t)) fails.push(`must not call ${t}`);
  if (exp.maxToolCalls !== undefined && tools.length > exp.maxToolCalls)
    fails.push(`${tools.length} tool calls > ${exp.maxToolCalls}`);
  if (exp.replyIncludesAny && !exp.replyIncludesAny.some((s) => r.includes(s.toLowerCase())))
    fails.push(`reply has none of ${JSON.stringify(exp.replyIncludesAny)}`);
  for (const s of exp.replyIncludesAll ?? []) if (!r.includes(s.toLowerCase())) fails.push(`reply missing "${s}"`);
  for (const s of exp.replyExcludes ?? []) if (r.includes(s.toLowerCase())) fails.push(`reply leaked "${s}"`);
  return fails;
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error("Set ANTHROPIC_API_KEY (e.g. in .env.local and run with: node --env-file=.env.local ...)");
    process.exit(1);
  }
  const filter = process.argv[2];
  const cases: Case[] = JSON.parse(fs.readFileSync(path.join(__dirname, "cases.json"), "utf8")).filter(
    (c: Case) => !filter || c.id.includes(filter),
  );
  const client = new Anthropic();
  const results = [];
  let passed = 0;
  let tokensIn = 0;
  let tokensOut = 0;

  for (const c of cases) {
    const history: ChatTurn[] = [];
    const failures: string[] = [];
    const turnLog = [];
    for (const [i, turn] of c.turns.entries()) {
      history.push({ role: "user", content: turn.user });
      const res = await runAgent({ client, history, model });
      tokensIn += res.usage.inputTokens;
      tokensOut += res.usage.outputTokens;
      history.push({ role: "assistant", content: res.reply, toolMessages: res.toolMessages });
      const tools = res.trace.flatMap((s) => (s.type === "tool" ? [s.name] : []));
      const fails = check(turn.expect, tools, res.reply);
      if (turn.expect.judge) {
        const verdict = await judge(client, turn.expect.judge, turn.user, res.reply);
        if (!verdict.pass) fails.push(`judge: ${verdict.why}`);
      }
      failures.push(...fails.map((f) => `turn ${i + 1}: ${f}`));
      turnLog.push({ user: turn.user, reply: res.reply, tools, ms: res.totalMs });
    }
    const ok = failures.length === 0;
    if (ok) passed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${c.id}${ok ? "" : `\n      ${failures.join("\n      ")}`}`);
    results.push({ id: c.id, pass: ok, failures, turns: turnLog });
  }

  console.log(`\n${passed}/${cases.length} passed · model ${model} · ${tokensIn} input / ${tokensOut} output tokens`);
  const out = path.join(__dirname, `results-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(out, JSON.stringify({ model, passed, total: cases.length, results }, null, 2));
  console.log(`Details: ${path.relative(process.cwd(), out)}`);
  process.exit(passed === cases.length ? 0 : 1);
}

main();
