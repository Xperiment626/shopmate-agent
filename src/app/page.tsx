"use client";

import { useEffect, useRef, useState } from "react";
import type { AgentResult, TraceStep } from "@/lib/agent";

// `state` is the server-signed tool context of an assistant turn; the browser
// stores it and sends it back untouched.
type UiTurn = { role: "user" | "assistant"; content: string; state?: string };

const SAMPLES = [
  "Where is my order SM-1002? My email is david.kim@example.com",
  "I want to return the earbuds from order SM-1001, email ana.torres@example.com. They hurt my ears.",
  "¿Cuánto tarda el reembolso de una devolución?",
  "Are the Aria Pro headphones in stock?",
  "My order SM-1006 never arrived (peter.brown@example.com)",
  "Can I return the light strip from SM-1005? lucia.vera@example.com",
];

const DEMO_CUSTOMERS = [
  ["SM-1001", "ana.torres@example.com", "delivered 8 days ago"],
  ["SM-1002", "david.kim@example.com", "shipped"],
  ["SM-1003", "maria.lopez@example.com", "processing"],
  ["SM-1004", "john.smith@example.com", "delivered 45 days ago"],
  ["SM-1005", "lucia.vera@example.com", "final-sale + personal care items"],
  ["SM-1006", "peter.brown@example.com", "shipped 16 days ago (lost)"],
];

interface RunMeta {
  trace: TraceStep[];
  usage: AgentResult["usage"];
  totalMs: number;
  stoppedBy: AgentResult["stoppedBy"];
}

export default function Home() {
  const [messages, setMessages] = useState<UiTurn[]>([]);
  const [runs, setRuns] = useState<RunMeta[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  async function send(text: string) {
    const content = text.trim();
    if (!content || loading) return;
    const next = [...messages, { role: "user" as const, content }];
    setMessages(next);
    setInput("");
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Request failed");
      const result = data as AgentResult & { state?: string };
      setMessages([...next, { role: "assistant", content: result.reply, state: result.state }]);
      setRuns((r) => [...r, { trace: result.trace, usage: result.usage, totalMs: result.totalMs, stoppedBy: result.stoppedBy }]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong");
      setMessages(messages);
      setInput(content);
    } finally {
      setLoading(false);
    }
  }

  const last = runs[runs.length - 1];

  return (
    <main className="shell">
      <header className="top">
        <div>
          <h1>
            ShopMate <span>support agent</span>
          </h1>
          <p className="sub">Claude tool calling · RAG over store policies · guardrails in code · full agent trace</p>
        </div>
        <button
          className="ghost"
          onClick={() => {
            setMessages([]);
            setRuns([]);
            setError(null);
          }}
        >
          New chat
        </button>
      </header>

      <section className="grid">
        <div className="chat card">
          <div className="log">
            {messages.length === 0 && (
              <div className="empty">
                <p>Ask about an order, a return, stock or a store policy. Try one of these:</p>
                <div className="chips">
                  {SAMPLES.map((s) => (
                    <button key={s} className="chip" onClick={() => send(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={`msg ${m.role}`}>
                <div className="bubble">{m.role === "assistant" ? <RichText text={m.content} /> : m.content}</div>
              </div>
            ))}
            {loading && (
              <div className="msg assistant">
                <div className="bubble typing">
                  <i />
                  <i />
                  <i />
                </div>
              </div>
            )}
            <div ref={endRef} />
          </div>
          {error && <div className="error">{error}</div>}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              send(input);
            }}
          >
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Type a message… (English or Spanish)"
              maxLength={1500}
              aria-label="Message"
            />
            <button type="submit" disabled={loading || !input.trim()}>
              Send
            </button>
          </form>
        </div>

        <aside className="side">
          <div className="card trace">
            <h2>Agent trace</h2>
            {!last ? (
              <p className="muted">Each reply shows here: every model call and every tool the agent ran, with inputs, outputs, tokens and latency.</p>
            ) : (
              <>
                <div className="stats">
                  <Stat label="Steps" value={String(last.trace.filter((s) => s.type === "llm").length)} />
                  <Stat label="Tokens in/out" value={`${last.usage.inputTokens}/${last.usage.outputTokens}`} />
                  <Stat label="Latency" value={`${(last.totalMs / 1000).toFixed(1)}s`} />
                  <Stat label="Stopped by" value={last.stoppedBy} />
                </div>
                <ol className="steps">
                  {last.trace.map((s, i) =>
                    s.type === "llm" ? (
                      <li key={i} className="llm">
                        <b>Claude</b> · {s.inputTokens} in / {s.outputTokens} out · {s.ms} ms · <code>{s.stopReason}</code>
                      </li>
                    ) : (
                      <li key={i} className="tool">
                        <details>
                          <summary>
                            <b>{s.name}</b> · {s.ms} ms
                            {isError(s.output) && <span className="tag">error</span>}
                          </summary>
                          <pre>{JSON.stringify({ input: s.input, output: s.output }, null, 2)}</pre>
                        </details>
                      </li>
                    ),
                  )}
                </ol>
              </>
            )}
          </div>

          <div className="card">
            <h2>Demo orders</h2>
            <table>
              <tbody>
                {DEMO_CUSTOMERS.map(([id, email, note]) => (
                  <tr key={id}>
                    <td>
                      <code>{id}</code>
                    </td>
                    <td>{email}</td>
                    <td className="muted">{note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </aside>
      </section>
    </main>
  );
}

/** Minimal, safe rendering of the Markdown the model tends to use: **bold** and "- " lists. */
function RichText({ text }: { text: string }) {
  const inline = (line: string) =>
    line.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
      part.startsWith("**") && part.endsWith("**") ? <strong key={i}>{part.slice(2, -2)}</strong> : part,
    );
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) blocks.push(<ul key={`l${blocks.length}`}>{list.map((li, i) => <li key={i}>{inline(li)}</li>)}</ul>);
    list = [];
  };
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*[-*•]\s+(.*)/);
    if (m) list.push(m[1]);
    else {
      flush();
      if (line.trim()) blocks.push(<p key={`p${blocks.length}`}>{inline(line)}</p>);
    }
  }
  flush();
  return <>{blocks}</>;
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

function isError(output: unknown) {
  return typeof output === "object" && output !== null && "error" in output;
}
