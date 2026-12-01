import type Anthropic from "@anthropic-ai/sdk";
import { loadPolicyIndex } from "./rag";
import {
  businessDaysBetween,
  checkReturnEligibility,
  createReturn,
  createTicket,
  findOrder,
  LOST_AFTER_BUSINESS_DAYS,
  searchProducts,
} from "./store";

/**
 * Tool contracts the model sees (JSON Schema) plus the server-side executors.
 * Every executor validates its own input and returns a JSON-serialisable
 * object; errors are returned as data (`{ error }`) so the model can recover,
 * instead of throwing and ending the conversation.
 */

export const TOOLS: Anthropic.Messages.Tool[] = [
  {
    name: "search_policies",
    description:
      "Search ShopMate's policy documents (shipping, returns, refunds, warranty, payments, FAQ). Use it before answering any policy question and quote only what it returns. Write the query in English, even if the customer writes in another language.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Short English search query, e.g. 'refund timing'" } },
      required: ["query"],
    },
  },
  {
    name: "get_order_status",
    description:
      "Look up an order. Requires BOTH the order ID and the email used on the order; returns nothing if they do not match. Never guess either value: ask the customer.",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "Order ID, e.g. SM-1001" },
        email: { type: "string", description: "Email address used for the order" },
      },
      required: ["order_id", "email"],
    },
  },
  {
    name: "check_product_availability",
    description: "Check price and stock for products by name, category or SKU.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "Product name, category or SKU" } },
      required: ["query"],
    },
  },
  {
    name: "check_return_eligibility",
    description:
      "Check whether one item of an order can be returned (delivered, within the window, not final sale or personal care). Call it before offering a return.",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        email: { type: "string" },
        sku: { type: "string", description: "SKU of the item to return, from get_order_status" },
      },
      required: ["order_id", "email", "sku"],
    },
  },
  {
    name: "create_return_request",
    description:
      "Create a return (RMA) and email a prepaid label. Only call this after check_return_eligibility says the item is eligible AND the customer has explicitly confirmed, in their own words, that they want to return that item. Set customer_confirmed to true only in that case.",
    input_schema: {
      type: "object",
      properties: {
        order_id: { type: "string" },
        email: { type: "string" },
        sku: { type: "string" },
        reason: { type: "string", description: "Customer's reason for the return" },
        customer_confirmed: {
          type: "boolean",
          description: "True only if the customer explicitly confirmed this return in the conversation",
        },
      },
      required: ["order_id", "email", "sku", "reason", "customer_confirmed"],
    },
  },
  {
    name: "escalate_to_human",
    description:
      "Hand the conversation to a human agent. Use it for lost packages, warranty claims, price adjustments, damaged items, angry customers, or anything the other tools cannot resolve.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "One-paragraph summary for the human agent, including order ID if known" },
        priority: { type: "string", enum: ["low", "normal", "high"] },
      },
      required: ["summary", "priority"],
    },
  },
];

export interface ToolContext {
  now: Date;
}

type Input = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

const executors: Record<string, (input: Input, ctx: ToolContext) => unknown> = {
  search_policies(input) {
    const query = str(input.query);
    if (!query) return { error: "query is required" };
    const hits = loadPolicyIndex().search(query, 3);
    if (hits.length === 0) return { results: [], note: "No matching policy found. Do not invent one." };
    return {
      results: hits.map((h) => ({ source: `${h.title} › ${h.section}`, score: h.score, text: h.text })),
    };
  },

  get_order_status(input, { now }) {
    const order = findOrder(str(input.order_id), str(input.email), now);
    if (!order) return { error: "No order matches that order ID and email. Ask the customer to double-check both." };
    const { email: _email, ...safe } = order; // don't echo the email back into the transcript
    let possiblyLost = false;
    if (order.status === "shipped" && order.shippedAt) {
      possiblyLost = businessDaysBetween(order.shippedAt, now) > LOST_AFTER_BUSINESS_DAYS;
    }
    return { order: safe, ...(possiblyLost ? { flag: "Shipped over 10 business days ago: treat as lost and escalate." } : {}) };
  },

  check_product_availability(input) {
    const matches = searchProducts(str(input.query)).slice(0, 5);
    if (matches.length === 0) return { results: [], note: "No products match." };
    return {
      results: matches.map((p) => ({
        sku: p.sku,
        name: p.name,
        price: p.price,
        inStock: p.stock > 0,
        stock: p.stock,
        ...(p.stock === 0 && p.restockInDays ? { restockInDays: p.restockInDays } : {}),
        ...(p.finalSale ? { finalSale: true } : {}),
      })),
    };
  },

  check_return_eligibility(input, { now }) {
    const order = findOrder(str(input.order_id), str(input.email), now);
    if (!order) return { error: "No order matches that order ID and email." };
    return checkReturnEligibility(order, str(input.sku), now);
  },

  create_return_request(input, { now }) {
    // Guardrails are enforced here, in code, not only in the prompt.
    if (input.customer_confirmed !== true)
      return { error: "Customer has not confirmed. Summarise the return and ask them to confirm first." };
    const order = findOrder(str(input.order_id), str(input.email), now);
    if (!order) return { error: "No order matches that order ID and email." };
    const check = checkReturnEligibility(order, str(input.sku), now);
    if (!check.eligible) return { error: `Not eligible: ${check.reason}` };
    const rma = createReturn(order.id, str(input.sku), str(input.reason) || "not given");
    return { rma, labelEmailed: true, refundTiming: "5–7 business days after the warehouse receives the item" };
  },

  escalate_to_human(input) {
    const priority = ["low", "normal", "high"].includes(str(input.priority)) ? str(input.priority) : "normal";
    const ticket = createTicket(str(input.summary), priority);
    return { ticket, humanHours: "Mon–Fri 9 am–6 pm ET", priority };
  },
};

export function executeTool(name: string, input: unknown, ctx: ToolContext): unknown {
  const fn = executors[name];
  if (!fn) return { error: `Unknown tool: ${name}` };
  try {
    return fn((input ?? {}) as Input, ctx);
  } catch (err) {
    return { error: `Tool failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
