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
  totalKobo: number;
  pricedLines: PricedLine[];
}

export async function placeChannelOrder(
  db: Db,
  args: {
    source: "web" | "whatsapp";
    /** Canonical digits-only phone (already normalized by the caller). */
    phone: string;
    customerName: string;
    notes?: string;
    lines: OrderLineInput[];
    idempotencyKey: string;
    minOrderKobo: number;
  },
): Promise<ChannelOrderResult> {
  const { pricedLines, subtotalKobo } = await priceOrderLines(db, args.lines);
  if (args.minOrderKobo > 0 && subtotalKobo < args.minOrderKobo) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Minimum order is ₦${(args.minOrderKobo / 100).toLocaleString("en-NG")}`,
    });
  }

  const label = args.customerName.slice(0, 64);
  try {
    const created = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(orders)
        .values({
          orderNo: "PENDING",
          label,
          notes: args.notes || null,
          staffId: null,
          totalKobo: subtotalKobo,
          source: args.source,
          externalId: args.idempotencyKey,
          customerName: args.customerName,
          customerPhone: args.phone,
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
      totalKobo: subtotalKobo,
      phone: args.phone.slice(-4).padStart(args.phone.length, "*"),
    });
    return {
      ok: true,
      duplicate: false,
      orderId: created.orderId,
      orderNo: created.orderNo,
      totalKobo: subtotalKobo,
      pricedLines,
    };
  } catch (err) {
    if (isDuplicateKey(err)) {
      const [existing] = await db
        .select({ id: orders.id, orderNo: orders.orderNo, totalKobo: orders.totalKobo })
        .from(orders)
        .where(and(eq(orders.source, args.source), eq(orders.externalId, args.idempotencyKey)))
        .limit(1);
      if (existing) {
        return {
          ok: true,
          duplicate: true,
          orderId: existing.id,
          orderNo: existing.orderNo,
          totalKobo: existing.totalKobo,
          pricedLines,
        };
      }
    }
    throw err;
  }
}
