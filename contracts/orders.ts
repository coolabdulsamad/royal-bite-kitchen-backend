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

// ---------------------------------------------------------------------------
// Rider dispatch (v57) — a ready own-delivery order is offered, never grabbed:
//
//   pool (riderId null, offer none) → rider sends a REQUEST → staff approves
//   (or staff assigns directly) → order is OFFERED to one rider → the rider
//   ACCEPTS → rider runs it ready → delivering → delivered.
//
// A rider can never self-assign or start a delivery — dispatch power stays
// with the sales/ordering roles; the rider's accept makes the assignment
// final (declining puts the order back in the pool for another rider).
// ---------------------------------------------------------------------------
export const RIDER_OFFER_STATUSES = ["none", "offered", "accepted", "declined"] as const;
export type RiderOfferStatus = (typeof RIDER_OFFER_STATUSES)[number];

export const RIDER_OFFER_LABEL: Record<RiderOfferStatus, string> = {
  none: "Not offered",
  offered: "Waiting for rider to accept",
  accepted: "Rider accepted",
  declined: "Rider declined",
};

/** A rider's pending take-request on a ready order (staff sees these). */
export const RIDER_REQUEST_STATUSES = [
  "pending",
  "approved",
  "declined",
  "withdrawn",
] as const;
export type RiderRequestStatus = (typeof RIDER_REQUEST_STATUSES)[number];

// ---------------------------------------------------------------------------
// Delivery ETA (v57) — one number stored at order time (kitchen prep + zone
// travel) and shown to customers as a friendly range, on the web tracking
// page and in the WhatsApp/Instagram bots.
// ---------------------------------------------------------------------------

/** Turn a point estimate into the range customers see: a little early … a little late. */
export function etaRangeMinutes(
  etaMinutes: number,
): { min: number; max: number } {
  const eta = Math.max(5, Math.round(etaMinutes));
  return { min: Math.max(5, eta - 5), max: eta + 15 };
}

/** "30–40 min" — compact range for messages and the tracking page. */
export function formatEtaRange(etaMinutes: number): string {
  const r = etaRangeMinutes(etaMinutes);
  return `${r.min}–${r.max} min`;
}

/**
 * Minutes still to go at a moment in time, given when the order was placed
 * and its stored estimate — never negative, never beyond the estimate.
 */
export function etaRemainingMinutes(
  etaMinutes: number,
  placedAtIso: string,
  nowMs: number,
): number {
  const elapsed = Math.max(0, Math.floor((nowMs - new Date(placedAtIso).getTime()) / 60000));
  return Math.max(0, Math.round(etaMinutes) - elapsed);
}

/** Typical rider travel time once the order is on the road (ETA minus prep). */
export function riderLegMinutes(etaMinutes: number, prepNoticeMinutes: number): number {
  return Math.max(5, Math.round(etaMinutes) - Math.max(0, prepNoticeMinutes));
}

// ---------------------------------------------------------------------------
// Payment method (v58) — how the customer settles a channel order:
//   handover = pay the rider on arrival / pay at pickup (default),
//   transfer = manual bank transfer, staff confirms against a receipt image,
//   online   = Paystack, auto-settled by the webhook/return-page verify.
// ---------------------------------------------------------------------------
export const ORDER_PAYMENT_METHODS = ["handover", "transfer", "online"] as const;
export type OrderPaymentMethod = (typeof ORDER_PAYMENT_METHODS)[number];

export const ORDER_PAYMENT_METHOD_LABEL: Record<OrderPaymentMethod, string> = {
  handover: "Pay on handover",
  transfer: "Bank transfer",
  online: "Paid online",
};

// ---------------------------------------------------------------------------
// Live speed-based ETA (v58) — while a rider is delivering, the tracking page
// counts down from REAL movement: straight-line distance rider → destination
// divided by the device-reported speed, re-anchored on every GPS poll (Glovo-
// style). Falls back to the static ETA whenever GPS speed is unavailable.
// ---------------------------------------------------------------------------

export interface GeoPoint {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_000;

/** Great-circle distance in meters between two lat/lng fixes. */
export function haversineMeters(a: GeoPoint, b: GeoPoint): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Roads aren't straight lines — riders cover ~1.35× the crow-flies distance. */
export const ROAD_DETOUR_FACTOR = 1.35;
/** Grace period added for parking / door knock / handoff (seconds). */
export const ARRIVAL_BUFFER_SECONDS = 90;
/** Below this speed (m/s) GPS drift looks like movement — treat as "stopped". */
export const MIN_MOVING_SPEED_MS = 1.0;
/** Sanity caps: never under a minute, never over 3 hours. */
export const LIVE_ETA_MIN_SECONDS = 60;
export const LIVE_ETA_MAX_SECONDS = 3 * 3600;

/**
 * Seconds until arrival from live telemetry. Uses device speed when the
 * rider is actually moving; otherwise falls back to the static estimate
 * (fallbackSeconds — remaining time from the stored ETA, or null → null).
 */
export function liveEtaSeconds(
  distanceMeters: number,
  speedMs: number | null | undefined,
  fallbackSeconds: number | null,
): number | null {
  if (speedMs !== null && speedMs !== undefined && speedMs >= MIN_MOVING_SPEED_MS) {
    const road = Math.max(0, distanceMeters) * ROAD_DETOUR_FACTOR;
    const eta = Math.round(road / speedMs) + ARRIVAL_BUFFER_SECONDS;
    return Math.min(LIVE_ETA_MAX_SECONDS, Math.max(LIVE_ETA_MIN_SECONDS, eta));
  }
  if (fallbackSeconds === null) return null;
  return Math.min(LIVE_ETA_MAX_SECONDS, Math.max(0, Math.round(fallbackSeconds)));
}

/** "1.2 km" / "450 m" — distance remaining for the tracking page. */
export function formatDistance(meters: number): string {
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  return `${Math.max(0, Math.round(meters))} m`;
}

/** "12:34" — mm:ss countdown for the live ETA banner (hours collapse to h:mm). */
export function formatCountdown(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
