/**
 * Kitchen-order status model — shared by the server router, the orders board
 * and the kitchen ticket printer so every surface agrees on the workflow.
 *
 * Two independent tracks run side by side:
 *   kitchen  placed → preparing → ready → served (pickup) | ready →
 *            delivering → delivered (own delivery, Phase 6)
 *   payment  unpaid (saleId null) → paid (saleId set)
 * "completed" means BOTH are done — paid AND handed over (served or
 * delivered). Paying a ticket the kitchen is still working on keeps it on
 * the board (Paid badge); serving/delivering an already-paid ticket closes
 * it out. An unpaid served/delivered web order stays on the board until it
 * is paid at the till — partner orders close at served because their money
 * is tracked on the settlements page, never at the till.
 */
export const ORDER_STATUSES = [
  "placed",
  "preparing",
  "ready",
  "delivering",
  "delivered",
  "served",
  "completed",
  "cancelled",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_STATUS_LABEL: Record<OrderStatus, string> = {
  placed: "Placed",
  preparing: "Preparing",
  ready: "Ready",
  delivering: "On the way",
  delivered: "Delivered",
  served: "Served",
  completed: "Done",
  cancelled: "Cancelled",
};

/** Orders the kitchen is still working on. */
export const ACTIVE_ORDER_STATUSES: readonly OrderStatus[] = [
  "placed",
  "preparing",
  "ready",
  "delivering",
  "delivered",
  "served",
];

/** How the food reaches the customer — pickup at the counter or our own rider. */
export const ORDER_FULFILLMENTS = ["pickup", "delivery"] as const;
export type OrderFulfillment = (typeof ORDER_FULFILLMENTS)[number];

/** Steps a ticket can move forward to (rider steps only apply to delivery). */
export type OrderAdvanceStep =
  | "preparing"
  | "ready"
  | "served"
  | "delivering"
  | "delivered";

/**
 * Forward-only workflow — the next step for a ticket, given its fulfillment.
 * Delivery orders leave the kitchen with a rider (ready → delivering →
 * delivered); pickup orders are handed over at the counter (ready → served).
 */
export function nextOrderStep(
  status: OrderStatus,
  fulfillment: OrderFulfillment,
): { to: OrderAdvanceStep; action: string } | null {
  if (status === "placed") return { to: "preparing", action: "Start preparing" };
  if (status === "preparing") return { to: "ready", action: "Mark ready" };
  if (status === "ready") {
    return fulfillment === "delivery"
      ? { to: "delivering", action: "Hand to rider" }
      : { to: "served", action: "Mark served" };
  }
  if (status === "delivering") return { to: "delivered", action: "Mark delivered" };
  return null;
}

/** Back-compat map for callers that predate fulfillment (pickup assumed). */
export const NEXT_ORDER_STATUS: Partial<
  Record<OrderStatus, { to: OrderAdvanceStep; action: string }>
> = {
  placed: { to: "preparing", action: "Start preparing" },
  preparing: { to: "ready", action: "Mark ready" },
  ready: { to: "served", action: "Mark served" },
};

/** Elapsed-time colour thresholds (minutes) on the orders board. */
export const ORDER_ELAPSED_WARN_MIN = 10;
export const ORDER_ELAPSED_LATE_MIN = 20;
