/**
 * WhatsApp Cloud API webhook — plain Hono (not tRPC) because Meta's servers
 * call it directly. Mounted at /api/webhooks BEFORE the partner router so
 * /whatsapp is never swallowed by its /:provider catch-all.
 *
 *  - GET  = the one-time Meta handshake: hub.mode=subscribe + our chosen
 *    verify token → echo hub.challenge.
 *  - POST = inbound messages + delivery receipts. When an app secret is
 *    configured the X-Hub-Signature-256 HMAC over the RAW body is mandatory;
 *    without one (pre-go-live dev mode) payloads are accepted unsigned so
 *    the whole bot is testable with simulated messages — outbound replies
 *    then land in the whatsapp_messages log instead of Meta (the same
 *    dev-mode pattern as the OTP devCode and the Paystack simulator).
 *
 * Meta demands a fast 200; processing is a few indexed DB writes (~300 ms
 * even over the remote TiDB), so we process synchronously and stay well
 * inside the window — synchronous processing also keeps tests deterministic.
 */
import { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { getDb } from "../queries/connection";
import { settings } from "@db/schema";
import { toWhatsappSettings } from "@contracts/settings";
import { verifyMetaSignature } from "../lib/whatsapp";
import { handleInbound } from "../lib/whatsappBot";
import { overLimitKey } from "../lib/ratelimit";
import { log } from "../lib/logger";

export const whatsappWebhook = new Hono<{ Bindings: HttpBindings }>();

whatsappWebhook.get("/whatsapp", async (c) => {
  const db = getDb();
  const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
  const wa = toWhatsappSettings(rows);
  const mode = c.req.query("hub.mode");
  const token = c.req.query("hub.verify_token");
  const challenge = c.req.query("hub.challenge");
  if (mode === "subscribe" && wa.verifyToken && token === wa.verifyToken && challenge) {
    return c.text(challenge, 200);
  }
  return c.json({ error: "Verification failed" }, 403);
});

interface MetaMessage {
  from: string;
  id: string;
  type: string;
  text?: { body?: string };
  interactive?: {
    type: string;
    button_reply?: { id: string; title: string };
    list_reply?: { id: string; title: string; description?: string };
  };
  /** v58: inbound photos (bank-transfer receipts) arrive as media ids. */
  image?: { id?: string; mime_type?: string };
}

interface MetaWebhookBody {
  object?: string;
  entry?: {
    changes?: {
      field?: string;
      value?: {
        contacts?: { wa_id: string; profile?: { name?: string } }[];
        messages?: MetaMessage[];
        statuses?: unknown[];
      };
    }[];
  }[];
}

whatsappWebhook.post("/whatsapp", async (c) => {
  const db = getDb();
  const rawBody = await c.req.text();
  const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
  const wa = toWhatsappSettings(rows);

  // Signature proof is mandatory once an app secret is configured. In dev
  // mode (no secret stored) simulated payloads are accepted unsigned.
  if (wa.appSecret) {
    if (!verifyMetaSignature(wa.appSecret, rawBody, c.req.header("x-hub-signature-256"))) {
      log.warn("whatsapp webhook signature rejected");
      return c.json({ error: "Invalid signature" }, 401);
    }
  }

  let body: MetaWebhookBody;
  try {
    body = JSON.parse(rawBody) as MetaWebhookBody;
  } catch {
    return c.json({ error: "Body must be JSON" }, 400);
  }
  if (body.object !== "whatsapp_business_account") {
    return c.json({ ok: true, ignored: true });
  }

  const origin = new URL(c.req.url).origin;
  const results: string[] = [];
  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value?.messages) continue; // statuses-only payloads: ack + skip
      const profileName = value.contacts?.[0]?.profile?.name ?? undefined;
      for (const msg of value.messages) {
        // Per-phone flood cap (Meta's egress IPs are shared, so IP-keyed
        // limits would punish every customer for one spammer).
        if (overLimitKey("wabot", msg.from, 30, 60_000)) {
          log.warn("whatsapp inbound rate-limited", { from: msg.from.slice(-4) });
          results.push("rate-limited");
          continue;
        }
        try {
          const outcome = await handleInbound(db, {
            phone: msg.from,
            waMessageId: msg.id,
            text: msg.type === "text" ? (msg.text?.body ?? "") : undefined,
            replyId:
              msg.type === "interactive"
                ? (msg.interactive?.button_reply?.id ?? msg.interactive?.list_reply?.id)
                : undefined,
            replyTitle:
              msg.type === "interactive"
                ? (msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title)
                : undefined,
            image:
              msg.type === "image" && msg.image?.id
                ? { mediaId: msg.image.id, mimeType: msg.image.mime_type }
                : undefined,
            profileName,
            origin,
          });
          results.push(outcome);
        } catch (err) {
          // One bad message must not fail the batch — Meta would retry the
          // whole payload and duplicate the messages that already worked.
          log.error("whatsapp inbound failed", { from: msg.from.slice(-4), err: String(err) });
          results.push("error");
        }
      }
    }
  }
  return c.json({ ok: true, processed: results.length });
});
