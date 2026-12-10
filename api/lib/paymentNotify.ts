/**
 * Customer-facing payment notifications (v58) — one module every payment
 * event funnels through, so the Paystack webhook, the confirm page, the dev
 * simulator and the staff transfer-confirm all tell the customer the same
 * way, in the chat the order came from. Web orders have no chat to notify —
 * the customer is already looking at the confirmation page.
 *
 * Everything here is best-effort: a failed DM must never break settlement.
 */
import { eq } from "drizzle-orm";
import { orders, paymentReceipts, type PaymentIntent } from "@db/schema";
import { formatNaira } from "@contracts/money";
import { formatEtaRange } from "@contracts/orders";
import type { getDb } from "../queries/connection";
import { sendWhatsAppText } from "./whatsappBot";
import { sendInstagramText } from "./instagramBot";
import type { SettleResult } from "./payments";
import { log } from "./logger";

type Db = ReturnType<typeof getDb>;

/** "Payment received" after a bot Paystack checkout settles (online path). */
export async function notifyPaymentSettled(
  db: Db,
  intent: PaymentIntent,
  settled: SettleResult,
): Promise<void> {
  try {
    if (settled.duplicate) return; // first settler notifies; races stay silent
    const [order] = await db
      .select({ fulfillment: orders.fulfillment, etaMinutes: orders.etaMinutes })
      .from(orders)
      .where(eq(orders.id, settled.orderId))
      .limit(1);
    const etaLine = order?.etaMinutes
      ? order.fulfillment === "delivery"
        ? `\nEstimated delivery time: *${formatEtaRange(order.etaMinutes)}* ⏱️`
        : `\nReady in about *${formatEtaRange(order.etaMinutes)}* ⏱️`
      : "";
    const body =
      `✅ *Payment received* — ${formatNaira(intent.amountKobo)} for order *${settled.orderNo}*!\n` +
      `Receipt ${settled.receiptNo}.${etaLine}\n` +
      `We'll message you here as it moves. 🙏`;
    if (intent.channel === "whatsapp") {
      await sendWhatsAppText(db, intent.phone, body);
    } else if (intent.channel === "instagram" && intent.instagramSid) {
      await sendInstagramText(db, intent.instagramSid, body);
    }
  } catch (err) {
    log.error("payment-settled notify failed", { orderId: settled.orderId, err: String(err) });
  }
}

/** "Transfer confirmed" after staff approves the receipt on the order card. */
export async function notifyTransferConfirmed(
  db: Db,
  args: { orderId: number; receiptNo: string },
): Promise<void> {
  try {
    const [order] = await db
      .select()
      .from(orders)
      .where(eq(orders.id, args.orderId))
      .limit(1);
    if (!order) return;
    const etaLine = order.etaMinutes
      ? order.fulfillment === "delivery"
        ? `\nEstimated delivery time: *${formatEtaRange(order.etaMinutes)}* ⏱️`
        : `\nReady in about *${formatEtaRange(order.etaMinutes)}* ⏱️`
      : "";
    const body =
      `✅ *Payment confirmed* — thank you! Order *${order.orderNo}* ` +
      `(${formatNaira(order.totalKobo)}) is now marked paid, receipt ${args.receiptNo}.${etaLine}\n` +
      `The kitchen is on it — we'll message you as it moves. 🙏`;
    if (order.source === "whatsapp" && order.customerPhone) {
      await sendWhatsAppText(db, order.customerPhone, body);
    } else if (order.source === "instagram" && order.customerInstagramSid) {
      await sendInstagramText(db, order.customerInstagramSid, body);
    }
  } catch (err) {
    log.error("transfer-confirmed notify failed", { orderId: args.orderId, err: String(err) });
  }
}

/** "That receipt didn't check out" after staff rejects a receipt image. */
export async function notifyReceiptRejected(
  db: Db,
  args: { receiptId: number; reason?: string },
): Promise<void> {
  try {
    const [receipt] = await db
      .select()
      .from(paymentReceipts)
      .where(eq(paymentReceipts.id, args.receiptId))
      .limit(1);
    if (!receipt) return;
    const [order] = await db
      .select()
      .from(orders)
      .where(eq(orders.id, receipt.orderId))
      .limit(1);
    if (!order) return;
    const body =
      `⚠️ We couldn't confirm that payment receipt for order *${order.orderNo}*` +
      `${args.reason ? ` (${args.reason})` : ""}.\n` +
      `Please send a clearer photo of the transfer receipt/debit alert, or call us — ` +
      `your order is waiting on confirmation. 🙏`;
    if (order.source === "whatsapp" && order.customerPhone) {
      await sendWhatsAppText(db, order.customerPhone, body);
    } else if (order.source === "instagram" && order.customerInstagramSid) {
      await sendInstagramText(db, order.customerInstagramSid, body);
    }
  } catch (err) {
    log.error("receipt-rejected notify failed", { receiptId: args.receiptId, err: String(err) });
  }
}
