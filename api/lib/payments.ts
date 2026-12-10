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

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import {
  orderItems,
  orders,
  paymentIntents,
  paymentReceipts,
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
import { priceOrderLines, type OrderLineInput, type PricedLine } from "../pricing";
import { isDuplicateKey, type DeliveryQuote } from "./placeOrder";
import { log } from "./logger";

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
  /** Bot checkouts (v58) settle into orders stamped with their own channel,
   *  so status/payment notifications reach the customer in the right chat. */
  const source =
    intent.channel === "whatsapp" || intent.channel === "instagram"
      ? intent.channel
      : "web";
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
          source,
          externalId: intent.reference,
          customerName: intent.customerName,
          customerPhone: intent.phone,
          customerInstagramSid: intent.instagramSid ?? null,
          paymentMethod: "online",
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

// ---------------------------------------------------------------------------
// v58 — bot checkouts + manual bank transfer
// ---------------------------------------------------------------------------

export interface ChannelIntentResult {
  reference: string;
  amountKobo: number;
  /** Paystack checkout URL in live mode; null in dev (confirm page simulates). */
  authorizationUrl: string | null;
  mode: "live" | "dev";
  /** True when the idempotency key already had a live intent we reused. */
  reused: boolean;
}

/**
 * Freeze a bot checkout (WhatsApp / Instagram "Pay now") into a payment
 * intent and return the link the customer taps. Same frozen-quote discipline
 * as webshop.initPayment: the cart is re-priced server-side, the order only
 * exists after settlement, and the idempotency key makes a double-tap reuse
 * the same Paystack session instead of charging twice.
 *
 * Paystack specifics (secret key, initializeTransaction) are INJECTED so this
 * lib never touches env/settings itself — the bot passes what it loaded.
 */
export async function createChannelPaymentIntent(
  db: Db,
  args: {
    channel: "whatsapp" | "instagram";
    phone: string;
    instagramSid?: string;
    customerName: string;
    notes?: string;
    lines: OrderLineInput[];
    fulfillment: "pickup" | "delivery";
    delivery?: DeliveryQuote;
    prepNoticeMinutes: number;
    minOrderKobo: number;
    idempotencyKey: string;
    origin: string;
    /** Live secret key, or null in dev mode (simulator settles instead). */
    paystackSecretKey: string | null;
    initialize: (
      secretKey: string,
      input: {
        email: string;
        amountKobo: number;
        reference: string;
        callbackUrl: string;
        metadata?: Record<string, unknown>;
      },
    ) => Promise<{ authorizationUrl: string }>;
  },
): Promise<ChannelIntentResult> {
  const { pricedLines, subtotalKobo } = await priceOrderLines(db, args.lines);
  if (args.minOrderKobo > 0 && subtotalKobo < args.minOrderKobo) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Minimum order is ₦${(args.minOrderKobo / 100).toLocaleString("en-NG")}`,
    });
  }
  const delivery =
    args.fulfillment === "delivery" && args.delivery ? args.delivery : null;
  const feeKobo = delivery?.feeKobo ?? 0;
  const totalKobo = subtotalKobo + feeKobo;
  const linesJson = JSON.stringify(pricedLines);
  const totalEtaMinutes = delivery
    ? args.prepNoticeMinutes + Math.max(5, delivery.etaMinutes ?? DEFAULT_ZONE_ETA_MINUTES)
    : args.prepNoticeMinutes;
  const deliveryJson = delivery
    ? JSON.stringify({ fulfillment: "delivery", totalEtaMinutes, ...delivery })
    : JSON.stringify({ fulfillment: "pickup", totalEtaMinutes });
  const mode = args.paystackSecretKey ? ("live" as const) : ("dev" as const);

  // Reuse the open intent for this checkout session (double-tap protection).
  const [existing] = await db
    .select()
    .from(paymentIntents)
    .where(eq(paymentIntents.idempotencyKey, args.idempotencyKey))
    .limit(1);
  if (existing) {
    if (existing.status === "paid") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "That payment already went through — check your order status",
      });
    }
    if (existing.status !== "pending") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "That checkout is closed — please start a new one",
      });
    }
    if (
      existing.expiresAt.getTime() > Date.now() &&
      existing.amountKobo === totalKobo
    ) {
      return {
        reference: existing.reference,
        amountKobo: existing.amountKobo,
        authorizationUrl: mode === "live" ? existing.authorizationUrl : null,
        mode,
        reused: true,
      };
    }
    // Expired or the cart changed: refresh the row with a NEW reference —
    // a reference Paystack may still settle is never reused.
    const reference = `RBKPAY-${String(existing.id).padStart(6, "0")}-${Date.now().toString(36).toUpperCase()}`;
    let authorizationUrl: string | null = null;
    if (args.paystackSecretKey) {
      const init = await args.initialize(args.paystackSecretKey, {
        email: `${args.phone}@bot.royalbitekitchen.ng`,
        amountKobo: totalKobo,
        reference,
        callbackUrl: `${args.origin}/order/pay/confirm`,
        metadata: { phone: args.phone, customerName: args.customerName, channel: args.channel },
      });
      authorizationUrl = init.authorizationUrl;
    }
    await db
      .update(paymentIntents)
      .set({
        reference,
        authorizationUrl,
        linesJson,
        deliveryJson,
        amountKobo: totalKobo,
        channel: args.channel,
        instagramSid: args.instagramSid ?? null,
        customerName: args.customerName,
        expiresAt: new Date(Date.now() + PAY_INTENT_TTL_MS),
      })
      .where(eq(paymentIntents.id, existing.id));
    return { reference, amountKobo: totalKobo, authorizationUrl, mode, reused: false };
  }

  const { randomUUID } = await import("node:crypto");
  let intentId: number;
  try {
    const [row] = await db
      .insert(paymentIntents)
      .values({
        reference: `TMP-${randomUUID()}`,
        idempotencyKey: args.idempotencyKey,
        phone: args.phone,
        customerName: args.customerName,
        notes: args.notes || null,
        linesJson,
        deliveryJson,
        amountKobo: totalKobo,
        channel: args.channel,
        instagramSid: args.instagramSid ?? null,
        expiresAt: new Date(Date.now() + PAY_INTENT_TTL_MS),
      })
      .$returningId();
    intentId = row.id;
  } catch (err) {
    // Lost an insert race with the customer's own double-tap — the row now
    // exists, so answer with it (same reuse path as above).
    if (isDuplicateKey(err)) {
      const [row] = await db
        .select()
        .from(paymentIntents)
        .where(eq(paymentIntents.idempotencyKey, args.idempotencyKey))
        .limit(1);
      if (row && row.status === "pending") {
        return {
          reference: row.reference,
          amountKobo: row.amountKobo,
          authorizationUrl: mode === "live" ? row.authorizationUrl : null,
          mode,
          reused: true,
        };
      }
    }
    throw err;
  }
  const reference = `RBKPAY-${String(intentId).padStart(6, "0")}`;
  if (args.paystackSecretKey) {
    try {
      const init = await args.initialize(args.paystackSecretKey, {
        email: `${args.phone}@bot.royalbitekitchen.ng`,
        amountKobo: totalKobo,
        reference,
        callbackUrl: `${args.origin}/order/pay/confirm`,
        metadata: { phone: args.phone, customerName: args.customerName, channel: args.channel },
      });
      await db
        .update(paymentIntents)
        .set({ reference, authorizationUrl: init.authorizationUrl })
        .where(eq(paymentIntents.id, intentId));
      return {
        reference,
        amountKobo: totalKobo,
        authorizationUrl: init.authorizationUrl,
        mode,
        reused: false,
      };
    } catch (err) {
      // Provider down: drop the intent so a retry starts completely fresh.
      await db.delete(paymentIntents).where(eq(paymentIntents.id, intentId));
      log.warn("bot paystack init failed", { reference, err: String(err) });
      throw err;
    }
  }
  await db.update(paymentIntents).set({ reference }).where(eq(paymentIntents.id, intentId));
  return { reference, amountKobo: totalKobo, authorizationUrl: null, mode, reused: false };
}

export interface RecordOrderPaymentResult {
  duplicate: boolean;
  saleId: number;
  receiptNo: string;
}

/**
 * Settle an EXISTING order's bill (v58) — the bank-transfer confirm path:
 * the order reached the kitchen when it was placed; the manager reviewed the
 * receipt image and is now marking it paid. Creates the sale + items +
 * payment + ledger rows and links order.saleId, mirroring the online-settle
 * shape so reports treat both exactly alike.
 *
 * Race safety: the second concurrent confirm loses on the sales.client_ref
 * unique key (TRF-ORD-<orderId>) and reads back the first confirm's sale.
 */
export async function recordOrderPayment(
  db: Db,
  args: {
    orderId: number;
    /** Staff member who confirmed — the sale is rung up under their name. */
    actorStaffId: number;
    reference?: string;
  },
): Promise<RecordOrderPaymentResult> {
  const clientRef = args.reference ?? `TRF-ORD-${args.orderId}`;
  const [order] = await db
    .select()
    .from(orders)
    .where(eq(orders.id, args.orderId))
    .limit(1);
  if (!order) throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
  if (order.saleId) {
    const [sale] = await db
      .select({ id: sales.id, receiptNo: sales.receiptNo })
      .from(sales)
      .where(eq(sales.id, order.saleId))
      .limit(1);
    return { duplicate: true, saleId: order.saleId, receiptNo: sale?.receiptNo ?? "" };
  }
  if (order.status === "cancelled") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "That order was cancelled — it can't be paid",
    });
  }
  const lines = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, order.id));
  if (lines.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "That order has no items" });
  }
  const feeKobo = order.deliveryFeeKobo ?? 0;
  const subtotalKobo = order.totalKobo - feeKobo;

  try {
    return await db.transaction(async (tx) => {
      // Re-read inside the tx — a just-finished confirm flips saleId first.
      const [fresh] = await tx
        .select({ saleId: orders.saleId })
        .from(orders)
        .where(eq(orders.id, order.id))
        .limit(1);
      if (fresh?.saleId) throw new AlreadyPaid();

      const [saleRow] = await tx
        .insert(sales)
        .values({
          receiptNo: "PENDING",
          staffId: args.actorStaffId,
          subtotalKobo,
          discountKobo: 0,
          deliveryFeeKobo: feeKobo,
          totalKobo: order.totalKobo,
          clientRef,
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
          modifiersJson: line.modifiersJson,
          quantity: line.quantity,
          lineTotalKobo: line.lineTotalKobo,
        });
      }
      await tx.insert(salePayments).values({
        saleId: saleRow.id,
        method: "transfer",
        amountKobo: order.totalKobo,
        reference: clientRef,
      });
      await postToLedger(tx, [
        {
          method: "transfer",
          direction: "in",
          amountKobo: order.totalKobo,
          kind: "sale_payment",
          refType: "sale",
          refId: receiptNo,
          note: `Receipt ${receiptNo} · bank transfer confirmed (${order.orderNo})`,
          staffId: args.actorStaffId,
        },
      ]);
      await tx
        .update(orders)
        .set({ saleId: saleRow.id, updatedAt: new Date() })
        .where(eq(orders.id, order.id));
      // Every pending receipt on this order is confirmed by this action.
      await tx
        .update(paymentReceipts)
        .set({ status: "confirmed", reviewedById: args.actorStaffId, reviewedAt: new Date() })
        .where(and(eq(paymentReceipts.orderId, order.id), eq(paymentReceipts.status, "pending")));
      return { duplicate: false, saleId: saleRow.id, receiptNo };
    });
  } catch (err) {
    if (err instanceof AlreadyPaid || isDuplicateKey(err)) {
      const [sale] = await db
        .select({ id: sales.id, receiptNo: sales.receiptNo })
        .from(sales)
        .where(eq(sales.clientRef, clientRef))
        .limit(1);
      if (sale) return { duplicate: true, saleId: sale.id, receiptNo: sale.receiptNo };
      const [freshOrder] = await db
        .select({ saleId: orders.saleId })
        .from(orders)
        .where(eq(orders.id, order.id))
        .limit(1);
      if (freshOrder?.saleId) {
        const [s] = await db
          .select({ id: sales.id, receiptNo: sales.receiptNo })
          .from(sales)
          .where(eq(sales.id, freshOrder.saleId))
          .limit(1);
        if (s) return { duplicate: true, saleId: s.id, receiptNo: s.receiptNo };
      }
    }
    throw err;
  }
}

class AlreadyPaid extends Error {
  constructor() {
    super("order already paid");
    this.name = "AlreadyPaid";
  }
}

/**
 * Tie an incoming chat receipt image to the sender's latest unpaid
 * bank-transfer order (v58). Returns the order it attached to, or null when
 * there's no matching unpaid transfer order (the bot tells the customer so).
 */
export async function attachReceiptToTransferOrder(
  db: Db,
  args: {
    channel: "whatsapp" | "instagram";
    /** Canonical digits-only phone (WhatsApp matching). */
    senderPhone?: string;
    /** Instagram-scoped sender id (Instagram matching). */
    instagramSid?: string;
    mime: string;
    dataBase64: string;
    bytes: number;
  },
): Promise<{ orderId: number; orderNo: string; receiptId: number } | null> {
  const phoneKey = args.senderPhone?.slice(-10) ?? "";
  const candidates = await db
    .select({
      id: orders.id,
      orderNo: orders.orderNo,
      customerPhone: orders.customerPhone,
      customerInstagramSid: orders.customerInstagramSid,
    })
    .from(orders)
    .where(
      and(
        eq(orders.source, args.channel),
        eq(orders.paymentMethod, "transfer"),
        isNull(orders.saleId),
        sql`${orders.status} NOT IN ('cancelled','completed')`,
      ),
    )
    .orderBy(desc(orders.id))
    .limit(10);
  const match = candidates.find((o) =>
    args.channel === "whatsapp"
      ? phoneKey.length >= 7 && (o.customerPhone ?? "").replace(/\D/g, "").endsWith(phoneKey)
      : !!args.instagramSid && o.customerInstagramSid === args.instagramSid,
  );
  if (!match) return null;
  const [row] = await db
    .insert(paymentReceipts)
    .values({
      orderId: match.id,
      channel: args.channel,
      senderPhone: args.senderPhone ?? null,
      mime: args.mime,
      dataBase64: args.dataBase64,
      bytes: args.bytes,
    })
    .$returningId();
  log.info("payment receipt attached", {
    orderNo: match.orderNo,
    channel: args.channel,
    bytes: args.bytes,
  });
  return { orderId: match.id, orderNo: match.orderNo, receiptId: row.id };
}
