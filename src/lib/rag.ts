import { POLICY_DOCS } from "./policies.generated";

/**
 * Small retrieval layer over the store's policy documents.
 *
 * Documents are split into chunks by Markdown heading (each chunk keeps its
 * document title and section heading as context), then ranked with BM25.
 * BM25 needs no embedding API, runs in-process in under a millisecond for a
 * knowledge base this size, and is easy to inspect: the trace shows exactly
 * which chunks were retrieved and why. For a large knowledge base this module
 * is the place to swap in a vector store; the tool contract stays the same.
 */

export interface Chunk {
  id: string;
  source: string; // file name, used for citations
  title: string; // document title (H1)
  section: string; // section heading (H2)
  text: string;
}

export interface SearchHit extends Chunk {
  score: number;
}

const STOPWORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its my no not of on or our the this to was we what when where which who will with you your".split(
    " ",
  ),
);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9$]+/)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t))
    .map(stem);
}

// Light suffix stripping so "returns"/"returned"/"returning" match "return".
function stem(t: string): string {
  for (const suf of ["ing", "ed", "es", "s"]) {
    if (t.length > suf.length + 3 && t.endsWith(suf)) return t.slice(0, -suf.length);
  }
  return t;
}

export function chunkMarkdown(source: string, markdown: string): Chunk[] {
  const lines = markdown.split(/\r?\n/);
  const title = (lines.find((l) => l.startsWith("# ")) ?? `# ${source}`).slice(2).trim();
  const chunks: Chunk[] = [];
  let section = "Overview";
  let buf: string[] = [];
  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) chunks.push({ id: `${source}#${chunks.length + 1}`, source, title, section, text });
    buf = [];
  };
  for (const line of lines) {
    if (line.startsWith("# ")) continue;
    if (line.startsWith("## ")) {
      flush();
      section = line.slice(3).trim();
    } else buf.push(line);
  }
  flush();
  return chunks;
}

export class Bm25Index {
  private docs: { chunk: Chunk; tf: Map<string, number>; len: number }[] = [];
  private df = new Map<string, number>();
  private avgLen = 0;

  constructor(
    chunks: Chunk[],
    private k1 = 1.2,
    private b = 0.75,
  ) {
    for (const chunk of chunks) {
      // Title and section are indexed with the body so headings count as evidence.
      const tokens = tokenize(`${chunk.title} ${chunk.section} ${chunk.section} ${chunk.text}`);
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
      this.docs.push({ chunk, tf, len: tokens.length });
    }
    this.avgLen = this.docs.reduce((s, d) => s + d.len, 0) / Math.max(1, this.docs.length);
  }

  get size() {
    return this.docs.length;
  }

  search(query: string, topK = 3): SearchHit[] {
    const q = [...new Set(tokenize(query))];
    const N = this.docs.length;
    return this.docs
      .map(({ chunk, tf, len }) => {
        let score = 0;
        for (const term of q) {
          const f = tf.get(term);
          if (!f) continue;
          const n = this.df.get(term) ?? 0;
          const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
          score += (idf * f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * len) / this.avgLen));
        }
        return { ...chunk, score: Math.round(score * 1000) / 1000 };
      })
      .filter((h) => h.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}

let cached: Bm25Index | null = null;

export function loadPolicyIndex(docs = POLICY_DOCS): Bm25Index {
  if (cached && docs === POLICY_DOCS) return cached;
  const index = new Bm25Index(docs.flatMap((d) => chunkMarkdown(d.source, d.markdown)));
  if (docs === POLICY_DOCS) cached = index;
  return index;
}
