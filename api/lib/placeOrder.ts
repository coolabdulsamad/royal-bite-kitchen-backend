/**
 * Shared channel-order placement — extracted from webshop.placeOrder so the
 * web shop AND the WhatsApp bot create orders through one code path: the
 * server re-prices every line against the live menu (client-sent prices are
 * never trusted), the unique index on (source, external_id) makes retries
 * return the existing order instead of double-firing the kitchen.
 *
 * Gating (ordering enabled, channel toggle, phone validation) stays with the
 * caller — this function is the pricing + persistence core.
 */
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { orderItems, orders } from "@db/schema";
import { priceOrderLines, type OrderLineInput, type PricedLine } from "../pricing";
import { log } from "./logger";
import type { getDb } from "../queries/connection";

type Db = ReturnType<typeof getDb>;

/** Walk the drizzle/driver cause chain for a unique-key violation. */
export function isDuplicateKey(err: unknown): boolean {
  let e: unknown = err;
  while (e) {
    if (typeof e === "object" && e !== null) {
      const rec = e as { code?: unknown; errno?: unknown; message?: unknown; cause?: unknown };
      if (rec.code === "ER_DUP_ENTRY" || rec.errno === 1062) return true;
      if (typeof rec.message === "string" && rec.message.includes("Duplicate entry")) return true;
      e = rec.cause;
      continue;
    }
    break;
  }
  return false;
}

export interface ChannelOrderResult {
  ok: true;
  duplicate: boolean;
  orderId: number;
  orderNo: string;
  /** Items only — delivery fee is separate so reports can isolate it. */
  subtotalKobo: number;
  feeKobo: number;
  totalKobo: number;
  /** ETA point estimate stored on the order (null on duplicate reads). */
  etaMinutes: number | null;
  pricedLines: PricedLine[];
}

/** Frozen delivery choice carried by web checkout, Paystack intents and the bot. */
export interface DeliveryQuote {
  address: string;
  zoneId: number | null;
  zoneName: string;
  feeKobo: number;
  /** Rider travel estimate to this zone, in minutes (v57 ETA display). */
  etaMinutes?: number;
  addressId?: number | null;
}

export async function placeChannelOrder(
  db: Db,
  args: {
    source: "web" | "whatsapp" | "instagram";
    /** Canonical digits-only phone (already normalized by the caller). */
    phone: string;
    /** Instagram-scoped sender id for bot orders (v54) — stored so status
     *  notifications can reach the customer after their session expires. */
    instagramSid?: string;
    customerName: string;
    notes?: string;
    lines: OrderLineInput[];
    idempotencyKey: string;
    minOrderKobo: number;
    /** Defaults to pickup — delivery adds its fee to the order total. */
    fulfillment?: "pickup" | "delivery";
    delivery?: DeliveryQuote;
    /** How the customer will settle (v58): pay on handover (default) or
     *  manual bank transfer awaiting staff confirmation against a receipt. */
    paymentMethod?: "handover" | "transfer";
    /** Kitchen prep notice in minutes — the ETA stored on the order is prep
     *  + zone travel (delivery) or prep alone (pickup) (v57). */
    prepNoticeMinutes?: number;
  },
): Promise<ChannelOrderResult> {
  const { pricedLines, subtotalKobo } = await priceOrderLines(db, args.lines);
  if (args.minOrderKobo > 0 && subtotalKobo < args.minOrderKobo) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Minimum order is ₦${(args.minOrderKobo / 100).toLocaleString("en-NG")}`,
    });
  }

  const fulfillment = args.fulfillment ?? "pickup";
  const feeKobo = fulfillment === "delivery" ? (args.delivery?.feeKobo ?? 0) : 0;
  const totalKobo = subtotalKobo + feeKobo;
  const label = args.customerName.slice(0, 64);
  const prepMinutes = Math.max(0, args.prepNoticeMinutes ?? 0);
  const etaMinutes =
    fulfillment === "delivery"
      ? prepMinutes + Math.max(5, args.delivery?.etaMinutes ?? 25)
      : prepMinutes > 0
        ? prepMinutes
        : null;
  try {
    const created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(orders)
        .values({
          orderNo: "PENDING",
          label,
          notes: args.notes || null,
          staffId: null,
          totalKobo,
          source: args.source,
          externalId: args.idempotencyKey,
          customerName: args.customerName,
          customerPhone: args.phone,
          customerInstagramSid: args.instagramSid ?? null,
          paymentMethod: args.paymentMethod ?? "handover",
          fulfillment,
          deliveryAddress:
            fulfillment === "delivery" ? (args.delivery?.address ?? null) : null,
          deliveryZone:
            fulfillment === "delivery" ? (args.delivery?.zoneName ?? null) : null,
          deliveryFeeKobo: feeKobo,
          deliveryAddressId:
            fulfillment === "delivery" ? (args.delivery?.addressId ?? null) : null,
          etaMinutes,
        })
        .$returningId();
      const orderNo = `ORD-${String(row.id).padStart(6, "0")}`;
      await tx.update(orders).set({ orderNo }).where(eq(orders.id, row.id));
      for (const line of pricedLines) {
        await tx.insert(orderItems).values({
          orderId: row.id,
          itemId: line.itemId,
          itemName: line.itemName,
          unitPriceKobo: line.unitPriceKobo,
          modifiersJson: line.modifiers.length > 0 ? JSON.stringify(line.modifiers) : null,
          quantity: line.quantity,
          lineTotalKobo: line.lineTotalKobo,
        });
      }
      return { orderId: row.id, orderNo };
    });
    log.info(`${args.source} order placed`, {
      orderId: created.orderId,
      orderNo: created.orderNo,
      totalKobo,
      fulfillment,
      feeKobo,
      phone: args.phone.slice(-4).padStart(args.phone.length, "*"),
    });
    return {
      ok: true,
      duplicate: false,
      orderId: created.orderId,
      orderNo: created.orderNo,
      subtotalKobo,
      feeKobo,
      totalKobo,
      etaMinutes,
      pricedLines,
    };
  } catch (err) {
    if (isDuplicateKey(err)) {
      const [existing] = await db
        .select({
          id: orders.id,
          orderNo: orders.orderNo,
          totalKobo: orders.totalKobo,
          etaMinutes: orders.etaMinutes,
        })
        .from(orders)
        .where(and(eq(orders.source, args.source), eq(orders.externalId, args.idempotencyKey)))
        .limit(1);
      if (existing) {
        return {
          ok: true,
          duplicate: true,
          orderId: existing.id,
          orderNo: existing.orderNo,
          subtotalKobo: existing.totalKobo - feeKobo,
          feeKobo,
          totalKobo: existing.totalKobo,
          etaMinutes: existing.etaMinutes,
          pricedLines,
        };
      }
    }
    throw err;
  }
}
