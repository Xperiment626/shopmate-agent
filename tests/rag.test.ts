import { describe, expect, it } from "vitest";
import { Bm25Index, chunkMarkdown, loadPolicyIndex, tokenize } from "@/lib/rag";

describe("tokenize", () => {
  it("lowercases, strips accents and stopwords, and stems", () => {
    expect(tokenize("The Returns are RETURNED quickly")).toEqual(["return", "return", "quickly"]);
    expect(tokenize("Devolución")).toEqual(["devolucion"]);
  });
});

describe("chunkMarkdown", () => {
  it("splits by H2 and keeps title and section", () => {
    const chunks = chunkMarkdown("x.md", "# Doc\n\n## A\nalpha text\n\n## B\nbeta text\n");
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({ title: "Doc", section: "A", text: "alpha text" });
    expect(chunks[1]).toMatchObject({ section: "B", text: "beta text" });
  });
});

describe("policy retrieval", () => {
  const index = loadPolicyIndex();

  it("indexes every policy section", () => {
    expect(index.size).toBeGreaterThan(15);
  });

  it.each([
    ["how long does a refund take", "returns.md", "Refund timing"],
    ["express shipping cost", "shipping.md", "Shipping methods and delivery times"],
    ["warranty accidental damage", "warranty.md", "Not covered"],
    ["pay with klarna installments", "payments.md", "Buy now, pay later"],
    ["package never arrived lost", "shipping.md", "Delayed or lost packages"],
    ["cancel my order", "faq.md", "How do I cancel an order?"],
  ])("'%s' → %s › %s", (query, source, section) => {
    const [top] = index.search(query);
    expect(top).toBeDefined();
    expect(top.source).toBe(source);
    expect(top.section).toBe(section);
  });

  it("returns nothing for unrelated queries", () => {
    expect(index.search("quantum chromodynamics")).toEqual([]);
  });

  it("ranks by BM25 score", () => {
    const small = new Bm25Index([
      { id: "1", source: "a", title: "t", section: "s", text: "apple apple banana" },
      { id: "2", source: "b", title: "t", section: "s", text: "banana cherry" },
    ]);
    expect(small.search("apple")[0].id).toBe("1");
  });
});
