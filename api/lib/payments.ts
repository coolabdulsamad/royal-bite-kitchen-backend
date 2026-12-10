// Online-payment settlement (v43) — the ONE place a confirmed payment turns
// into a kitchen order + sale + ledger rows. Used by webshop.confirmPayment
// (customer return page) and the Paystack webhook; both can race, so the
// intent status claim is the mutex and every insert carries a unique key
// (orders.source+external_id, sales.client_ref) as a second line of defense.
//
// Order of operations inside ONE transaction:
//   claim intent (pending → paid) → order → sale → items → payments →
//   ledger (transfer → BANK) → order.saleId → intent.order_id/sale_id
// Any failure rolls everything back, including the claim.

import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  orderItems,
  orders,
  paymentIntents,
  saleItems,
  salePayments,
  sales,
  settings,
  users,
  type PaymentIntent,
} from "@db/schema";
import { DEFAULT_ZONE_ETA_MINUTES, toOrderingSettings } from "@contracts/settings";
import type { getDb } from "../queries/connection";
import { postToLedger } from "../ledger";
import type { PricedLine } from "../pricing";

type Db = ReturnType<typeof getDb>;

export const ONLINE_STORE_USERNAME = "online-store";
export const PAY_INTENT_TTL_MS = 30 * 60_000;

/** The system user that "rings up" online sales (migration 0023). Cached. */
let cachedOnlineStoreId: number | null = null;
export async function onlineStoreUserId(db: Db): Promise<number> {
  if (cachedOnlineStoreId !== null) return cachedOnlineStoreId;
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.username, ONLINE_STORE_USERNAME))
    .limit(1);
  if (!row) {
    throw new Error(
      "Online Store system user missing — run migration 0023 (db/_apply_v43.ts)",
    );
  }
  cachedOnlineStoreId = row.id;
  return row.id;
}

export interface SettleResult {
  duplicate: boolean;
  orderId: number;
  orderNo: string;
  saleId: number;
  receiptNo: string;
}

/**
 * Settle a PAID intent. Idempotent: the first caller wins the
 * `status='pending'` claim; later callers read back the settled rows and
 * return duplicate:true. Never throws on a second call for a settled intent.
 */
export async function settlePaymentIntent(
  db: Db,
  intent: PaymentIntent,
): Promise<SettleResult> {
  if (intent.status === "paid" && intent.orderId && intent.saleId) {
    const [ord] = await db
      .select({ orderNo: orders.orderNo })
      .from(orders)
      .where(eq(orders.id, intent.orderId))
      .limit(1);
    const [sale] = await db
      .select({ receiptNo: sales.receiptNo })
      .from(sales)
      .where(eq(sales.id, intent.saleId))
      .limit(1);
    return {
      duplicate: true,
      orderId: intent.orderId,
      orderNo: ord?.orderNo ?? "",
      saleId: intent.saleId,
      receiptNo: sale?.receiptNo ?? "",
    };
  }
  if (intent.status === "refunded" || intent.status === "failed") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        intent.status === "refunded"
          ? "This payment was refunded"
          : "This payment did not go through — please start a new checkout",
    });
  }

  const staffId = await onlineStoreUserId(db);
  const lines = JSON.parse(intent.linesJson) as PricedLine[];
  /** Frozen delivery choice from web checkout (v45) — null for pickup. */
  const delivery = (() => {
    if (!intent.deliveryJson) return null;
    try {
      const d = JSON.parse(intent.deliveryJson) as {
        fulfillment?: string;
        address?: string;
        zoneId?: number | null;
        zoneName?: string;
        feeKobo?: number;
        /** Travel estimate carried from the checkout quote (v57). */
        etaMinutes?: number;
        /** Full ETA frozen at checkout (prep + travel) (v57). */
        totalEtaMinutes?: number;
        addressId?: number | null;
      };
      if (d.fulfillment !== "delivery" || !d.address) return null;
      return {
        address: d.address,
        zoneId: d.zoneId ?? null,
        zoneName: d.zoneName ?? "Other areas",
        feeKobo: Math.max(0, Math.round(d.feeKobo ?? 0)),
        etaMinutes: Math.max(5, Math.round(d.etaMinutes ?? DEFAULT_ZONE_ETA_MINUTES)),
        totalEtaMinutes:
          d.totalEtaMinutes !== undefined
            ? Math.max(5, Math.round(d.totalEtaMinutes))
            : null,
        addressId: d.addressId ?? null,
      };
    } catch {
      return null;
    }
  })();
  const feeKobo = delivery?.feeKobo ?? 0;
  const subtotalKobo = intent.amountKobo - feeKobo;
  // ETA on the order (v57): prefer the checkout-frozen full estimate; for
  // old intents fall back to current prep notice + zone travel (delivery) or
  // prep notice alone (pickup).
  const [orderingRows] = await Promise.all([
    db.select({ key: settings.key, value: settings.value }).from(settings),
  ]);
  const ordering = toOrderingSettings(orderingRows);
  const etaMinutes = delivery
    ? (delivery.totalEtaMinutes ?? ordering.prepNoticeMinutes + delivery.etaMinutes)
    : ordering.prepNoticeMinutes;

  try {
    return await db.transaction(async (tx) => {
      // The claim is the mutex: a racing webhook/confirm pair both reach
      // here, one wins, the other gets affectedRows=0 and re-reads.
      const [claim] = await tx
        .update(paymentIntents)
        .set({ status: "paid", paidAt: new Date() })
        .where(
          and(eq(paymentIntents.id, intent.id), eq(paymentIntents.status, "pending")),
        );
      if (claim.affectedRows === 0) {
        // Lost the race — roll this tx back by throwing a sentinel, the
        // caller catches it below and answers with the settled rows.
        throw new LostSettleRace();
      }

      const [orderRow] = await tx
        .insert(orders)
        .values({
          orderNo: "PENDING",
          label: intent.customerName.slice(0, 64),
          notes: intent.notes,
          staffId: null,
          totalKobo: intent.amountKobo,
          source: "web",
          externalId: intent.reference,
          customerName: intent.customerName,
          customerPhone: intent.phone,
          fulfillment: delivery ? "delivery" : "pickup",
          deliveryAddress: delivery?.address ?? null,
          deliveryZone: delivery?.zoneName ?? null,
          deliveryFeeKobo: feeKobo,
          deliveryAddressId: delivery?.addressId ?? null,
          etaMinutes,
        })
        .$returningId();
      const orderNo = `ORD-${String(orderRow.id).padStart(6, "0")}`;
      await tx.update(orders).set({ orderNo }).where(eq(orders.id, orderRow.id));
      for (const line of lines) {
        await tx.insert(orderItems).values({
          orderId: orderRow.id,
          itemId: line.itemId,
          itemName: line.itemName,
          unitPriceKobo: line.unitPriceKobo,
          modifiersJson:
            line.modifiers.length > 0 ? JSON.stringify(line.modifiers) : null,
          quantity: line.quantity,
          lineTotalKobo: line.lineTotalKobo,
        });
      }

      const [saleRow] = await tx
        .insert(sales)
        .values({
          receiptNo: "PENDING",
          staffId,
          subtotalKobo,
          discountKobo: 0,
          deliveryFeeKobo: feeKobo,
          totalKobo: intent.amountKobo,
          clientRef: intent.reference,
        })
        .$returningId();
      const receiptNo = `RB-${String(saleRow.id).padStart(6, "0")}`;
      await tx.update(sales).set({ receiptNo }).where(eq(sales.id, saleRow.id));
      for (const line of lines) {
        await tx.insert(saleItems).values({
          saleId: saleRow.id,
          itemId: line.itemId,
          itemName: line.itemName,
          unitPriceKobo: line.unitPriceKobo,
          modifiersJson:
            line.modifiers.length > 0 ? JSON.stringify(line.modifiers) : null,
          quantity: line.quantity,
          lineTotalKobo: line.lineTotalKobo,
        });
      }
      await tx.insert(salePayments).values({
        saleId: saleRow.id,
        method: "transfer",
        amountKobo: intent.amountKobo,
        reference: intent.reference,
      });
      await postToLedger(tx, [
        {
          method: "transfer",
          direction: "in",
          amountKobo: intent.amountKobo,
          kind: "sale_payment",
          refType: "sale",
          refId: receiptNo,
          note: `Receipt ${receiptNo} · online (Paystack ${intent.reference})`,
          staffId,
        },
      ]);

      // Payment settles the BILL, not the ticket — the order stays on the
      // kitchen track (status untouched) with its Paid badge (saleId set).
      await tx
        .update(orders)
        .set({ saleId: saleRow.id, updatedAt: new Date() })
        .where(eq(orders.id, orderRow.id));
      await tx
        .update(paymentIntents)
        .set({ orderId: orderRow.id, saleId: saleRow.id })
        .where(eq(paymentIntents.id, intent.id));

      return {
        duplicate: false,
        orderId: orderRow.id,
        orderNo,
        saleId: saleRow.id,
        receiptNo,
      };
    });
  } catch (err) {
    if (err instanceof LostSettleRace) {
      // Someone else settled between our read and our claim — answer with
      // their result. The unique keys guarantee there IS a settled result.
      const [settled] = await db
        .select()
        .from(paymentIntents)
        .where(eq(paymentIntents.id, intent.id))
        .limit(1);
      if (settled?.status === "paid" && settled.orderId && settled.saleId) {
        const [ord] = await db
          .select({ orderNo: orders.orderNo })
          .from(orders)
          .where(eq(orders.id, settled.orderId))
          .limit(1);
        const [sale] = await db
          .select({ receiptNo: sales.receiptNo })
          .from(sales)
          .where(eq(sales.id, settled.saleId))
          .limit(1);
        return {
          duplicate: true,
          orderId: settled.orderId,
          orderNo: ord?.orderNo ?? "",
          saleId: settled.saleId,
          receiptNo: sale?.receiptNo ?? "",
        };
      }
    }
    throw err;
  }
}

/** Internal sentinel — never escapes settlePaymentIntent. */
class LostSettleRace extends Error {
  constructor() {
    super("settle race lost");
    this.name = "LostSettleRace";
  }
}
