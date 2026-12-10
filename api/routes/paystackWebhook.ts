import { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { getDb } from "../queries/connection";
import { paymentIntents, settings } from "@db/schema";
import { paystackIsLive, toPaystackSettings } from "@contracts/settings";
import {
  onlineStoreUserId,
  settlePaymentIntent,
} from "../lib/payments";
import { verifyTransaction, verifyWebhookSignature } from "../lib/paystack";
import { notifyPaymentSettled } from "../lib/paymentNotify";
import { logEvent } from "../audit";
import { log } from "../lib/logger";

/**
 * Paystack webhook — plain Hono (not tRPC) because Paystack's servers call
 * it directly. Mounted at /api/webhooks BEFORE the partner router so
 * /paystack is never swallowed by its /:provider catch-all.
 *
 * Security: the x-paystack-signature HMAC-SHA512 over the RAW body is the
 * only proof the call is really Paystack's; without a live secret configured
 * the endpoint refuses everything (dev mode has no webhook — the built-in
 * simulator settles through webshop.devSimulatePayment instead).
 *
 * Idempotency: charge.success → settlePaymentIntent claims the intent
 * atomically, so Paystack's retries never double-settle.
 */
export const paystackWebhook = new Hono<{ Bindings: HttpBindings }>();

paystackWebhook.post("/paystack", async (c) => {
  const db = getDb();
  const rawBody = await c.req.text();
  const rows = await db
    .select({ key: settings.key, value: settings.value })
    .from(settings);
  const paystack = toPaystackSettings(rows);
  if (!paystackIsLive(paystack)) {
    return c.json({ error: "Paystack is not configured" }, 400);
  }
  if (
    !verifyWebhookSignature(
      paystack.secretKey,
      rawBody,
      c.req.header("x-paystack-signature"),
    )
  ) {
    log.warn("paystack webhook signature rejected");
    return c.json({ error: "Invalid signature" }, 401);
  }

  let event: { event?: string; data?: { reference?: string; amount?: number } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return c.json({ error: "Body must be JSON" }, 400);
  }
  if (event.event !== "charge.success" || !event.data?.reference) {
    return c.json({ ok: true, ignored: true });
  }
  const reference = event.data.reference;

  const [intent] = await db
    .select()
    .from(paymentIntents)
    .where(eq(paymentIntents.reference, reference))
    .limit(1);
  if (!intent) {
    // Money arrived for a reference we don't know (e.g. a refreshed intent's
    // old reference). Ack so Paystack stops retrying, but raise the alarm.
    log.warn("paystack webhook unmatched reference", { reference });
    void logEvent(db, {
      actor: null,
      action: "payment.unmatched",
      entityType: "payment_intent",
      detail: `${reference} — ₦${((event.data.amount ?? 0) / 100).toLocaleString("en-NG")} paid but no matching checkout — needs a manual refund`,
    });
    return c.json({ ok: true, unmatched: true });
  }
  if (intent.status === "paid") {
    return c.json({ ok: true, duplicate: true });
  }
  if (intent.status !== "pending") {
    return c.json({ ok: true, status: intent.status });
  }

  // Defense in depth: never settle on the webhook's say-so alone — verify
  // the transaction server-to-server before any money moves in the books.
  let verification;
  try {
    verification = await verifyTransaction(paystack.secretKey, reference);
  } catch (err) {
    log.warn("paystack webhook verify failed", { reference, err: String(err) });
    // 500 → Paystack retries with backoff; nothing was settled.
    return c.json({ error: "Verification unavailable" }, 500);
  }
  if (verification.status !== "success") {
    return c.json({ ok: true, status: verification.status });
  }
  if (verification.amountKobo !== intent.amountKobo) {
    await db
      .update(paymentIntents)
      .set({ status: "failed" })
      .where(eq(paymentIntents.id, intent.id));
    void logEvent(db, {
      actor: { sub: await onlineStoreUserId(db), name: "Online Store" },
      action: "payment.amount_mismatch",
      entityType: "payment_intent",
      entityId: intent.id,
      detail: `${reference} — expected ${intent.amountKobo}k, Paystack says ${verification.amountKobo}k — needs a manual refund`,
    });
    return c.json({ ok: true, mismatch: true });
  }

  const settled = await settlePaymentIntent(db, intent);
  log.info("paystack webhook settled", {
    reference,
    orderNo: settled.orderNo,
    receiptNo: settled.receiptNo,
    duplicate: settled.duplicate,
  });
  void logEvent(db, {
    actor: { sub: await onlineStoreUserId(db), name: "Online Store" },
    action: "payment.confirmed",
    entityType: "order",
    entityId: settled.orderId,
    detail: `Receipt ${settled.receiptNo} · ₦${(intent.amountKobo / 100).toLocaleString("en-NG")} · Paystack webhook ${reference}`,
  });
  // Bot checkouts (v58): tell the customer in the chat the order came from.
  void notifyPaymentSettled(db, intent, settled);
  return c.json({ ok: true, duplicate: settled.duplicate });
});
