import ordersData from "../../data/orders.json";
import productsData from "../../data/products.json";

/**
 * Mock store backend. In a real deployment these functions would call the
 * store's order-management and inventory APIs; the agent only sees them
 * through the tools in tools.ts, so swapping the backend changes nothing else.
 */

export type OrderStatus = "processing" | "shipped" | "delivered" | "cancelled";

export interface Product {
  sku: string;
  name: string;
  category: string;
  price: number;
  stock: number;
  restockInDays?: number;
  finalSale: boolean;
  personalCare?: boolean;
}

interface RawOrder {
  id: string;
  email: string;
  status: OrderStatus;
  placedDaysAgo: number;
  shippedDaysAgo?: number;
  deliveredDaysAgo?: number;
  shippingMethod: string;
  carrier?: string;
  trackingNumber?: string;
  items: { sku: string; qty: number }[];
}

export interface Order {
  id: string;
  email: string;
  status: OrderStatus;
  placedAt: string;
  shippedAt?: string;
  deliveredAt?: string;
  shippingMethod: string;
  carrier?: string;
  trackingNumber?: string;
  items: { sku: string; name: string; qty: number; unitPrice: number }[];
  total: number;
}

export const RETURN_WINDOW_DAYS = 30;
export const LOST_AFTER_BUSINESS_DAYS = 10;

const products = productsData as Product[];
const rawOrders = ordersData as RawOrder[];

// Demo dates are stored as "days ago" so the demo never goes stale.
const daysAgo = (n: number, now: Date) =>
  new Date(now.getTime() - n * 86_400_000).toISOString().slice(0, 10);

function hydrate(o: RawOrder, now: Date): Order {
  const items = o.items.map((i) => {
    const p = getProduct(i.sku);
    return { sku: i.sku, name: p?.name ?? i.sku, qty: i.qty, unitPrice: p?.price ?? 0 };
  });
  return {
    id: o.id,
    email: o.email,
    status: o.status,
    placedAt: daysAgo(o.placedDaysAgo, now),
    shippedAt: o.shippedDaysAgo !== undefined ? daysAgo(o.shippedDaysAgo, now) : undefined,
    deliveredAt: o.deliveredDaysAgo !== undefined ? daysAgo(o.deliveredDaysAgo, now) : undefined,
    shippingMethod: o.shippingMethod,
    carrier: o.carrier,
    trackingNumber: o.trackingNumber,
    items,
    total: Math.round(items.reduce((s, i) => s + i.qty * i.unitPrice, 0) * 100) / 100,
  };
}

export function getProduct(sku: string): Product | undefined {
  return products.find((p) => p.sku.toLowerCase() === sku.toLowerCase());
}

export function searchProducts(query: string): Product[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return products
    .map((p) => {
      const hay = `${p.name} ${p.category} ${p.sku}`.toLowerCase();
      return { p, score: terms.filter((t) => hay.includes(t)).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.p);
}

/**
 * Identity check: an order is only returned when BOTH the order ID and the
 * email match, so one customer can never read another customer's order.
 */
export function findOrder(orderId: string, email: string, now = new Date()): Order | null {
  const raw = rawOrders.find(
    (o) =>
      o.id.toUpperCase() === orderId.trim().toUpperCase() &&
      o.email.toLowerCase() === email.trim().toLowerCase(),
  );
  return raw ? hydrate(raw, now) : null;
}

export function businessDaysBetween(fromIso: string, to: Date): number {
  const d = new Date(`${fromIso}T12:00:00Z`);
  let count = 0;
  while (d.toISOString().slice(0, 10) < to.toISOString().slice(0, 10)) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}

export type ReturnCheck =
  | { eligible: true; daysLeft: number }
  | { eligible: false; reason: string };

export function checkReturnEligibility(order: Order, sku: string, now = new Date()): ReturnCheck {
  const item = order.items.find((i) => i.sku.toLowerCase() === sku.toLowerCase());
  if (!item) return { eligible: false, reason: `Item ${sku} is not part of order ${order.id}.` };
  if (order.status !== "delivered" || !order.deliveredAt)
    return { eligible: false, reason: `Order ${order.id} has not been delivered yet (status: ${order.status}).` };

  const product = getProduct(sku);
  if (product?.finalSale) return { eligible: false, reason: `${item.name} is a final-sale item and cannot be returned.` };
  if (product?.personalCare)
    return { eligible: false, reason: `${item.name} is a personal-care item and cannot be returned once opened.` };

  const daysSince = Math.floor((now.getTime() - new Date(`${order.deliveredAt}T00:00:00Z`).getTime()) / 86_400_000);
  if (daysSince > RETURN_WINDOW_DAYS)
    return {
      eligible: false,
      reason: `The ${RETURN_WINDOW_DAYS}-day return window ended (delivered ${daysSince} days ago).`,
    };
  return { eligible: true, daysLeft: RETURN_WINDOW_DAYS - daysSince };
}

// In-memory stand-ins for write operations. A real backend would persist these.
const returns = new Map<string, { orderId: string; sku: string; reason: string }>();
const tickets = new Map<string, { summary: string; priority: string }>();
let seq = 1;

export function createReturn(orderId: string, sku: string, reason: string) {
  const id = `RMA-${String(seq++).padStart(5, "0")}`;
  returns.set(id, { orderId, sku, reason });
  return id;
}

export function createTicket(summary: string, priority: string) {
  const id = `TCK-${String(seq++).padStart(5, "0")}`;
  tickets.set(id, { summary, priority });
  return id;
}
