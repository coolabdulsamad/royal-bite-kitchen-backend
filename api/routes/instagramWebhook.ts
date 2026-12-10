/**
 * Instagram Messaging webhook — plain Hono (not tRPC) because Meta's servers
 * call it directly. Mounted at /api/webhooks BEFORE the partner router so
 * /instagram is never swallowed by its /:provider catch-all.
 *
 *  - GET  = the one-time Meta handshake: hub.mode=subscribe + our chosen
 *    verify token → echo hub.challenge (same pattern as the WhatsApp webhook).
 *  - POST = inbound DMs. Payload shape differs from WhatsApp:
 *    entry[].messaging[] carries {sender:{id}, message:{mid, text,
 *    quick_reply:{payload}}} — sender.id is the customer's Instagram-scoped
 *    id (ig_sid), never a phone number. Delivery/read receipts and our own
 *    echoes are acked + skipped.
 *
 * When an app secret is configured the X-Hub-Signature-256 HMAC over the RAW
 * body is mandatory; without one (pre-go-live dev mode) payloads are accepted
 * unsigned so the whole bot is testable with simulated messages — outbound
 * replies then land in the instagram_messages log instead of Meta (the same
 * dev-mode pattern as the WhatsApp bot and the Paystack simulator).
 *
 * Meta demands a fast 200; processing is a few indexed DB writes, so we
 * process synchronously and stay well inside the window.
 */
import { Hono } from "hono";
import type { HttpBindings } from "@hono/node-server";
import { getDb } from "../queries/connection";
import { settings } from "@db/schema";
import { toInstagramSettings } from "@contracts/settings";
import { verifyMetaSignature } from "../lib/whatsapp";
import { handleInbound } from "../lib/instagramBot";
import { overLimitKey } from "../lib/ratelimit";
import { log } from "../lib/logger";

export const instagramWebhook = new Hono<{ Bindings: HttpBindings }>();

instagramWebhook.get("/instagram", async (c) => {
  const db = getDb();
  const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
  const ig = toInstagramSettings(rows);
  const mode = c.req.query("hub.mode");
  const token = c.req.query("hub.verify_token");
  const challenge = c.req.query("hub.challenge");
  if (mode === "subscribe" && ig.verifyToken && token === ig.verifyToken && challenge) {
    return c.text(challenge, 200);
  }
  return c.json({ error: "Verification failed" }, 403);
});

interface IgMessagingEvent {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    quick_reply?: { payload?: string };
    /** v58: image DMs (bank-transfer receipts) arrive as CDN attachments. */
    attachments?: { type?: string; payload?: { url?: string } }[];
  };
  delivery?: unknown;
  read?: unknown;
  postback?: { payload?: string; title?: string };
}

interface IgWebhookBody {
  object?: string;
  entry?: {
    id?: string;
    time?: number;
    messaging?: IgMessagingEvent[];
  }[];
}

instagramWebhook.post("/instagram", async (c) => {
  const db = getDb();
  const rawBody = await c.req.text();
  const rows = await db.select({ key: settings.key, value: settings.value }).from(settings);
  const ig = toInstagramSettings(rows);

  // Signature proof is mandatory once an app secret is configured. In dev
  // mode (no secret stored) simulated payloads are accepted unsigned.
  if (ig.appSecret) {
    if (!verifyMetaSignature(ig.appSecret, rawBody, c.req.header("x-hub-signature-256"))) {
      log.warn("instagram webhook signature rejected");
      return c.json({ error: "Invalid signature" }, 401);
    }
  }

  let body: IgWebhookBody;
  try {
    body = JSON.parse(rawBody) as IgWebhookBody;
  } catch {
    return c.json({ error: "Body must be JSON" }, 400);
  }
  if (body.object !== "instagram") {
    return c.json({ ok: true, ignored: true });
  }

  const origin = new URL(c.req.url).origin;
  const results: string[] = [];
  for (const entry of body.entry ?? []) {
    for (const event of entry.messaging ?? []) {
      // Receipts + our own echoes: ack and move on.
      if (event.delivery || event.read || event.message?.is_echo) continue;
      const senderId = event.sender?.id ?? "";
      // Skip events that carry neither a message nor a postback.
      const text = event.message?.text;
      const replyId = event.message?.quick_reply?.payload ?? event.postback?.payload;
      const imageAttachment = event.message?.attachments?.find(
        (a) => a.type === "image" && a.payload?.url,
      );
      if (text === undefined && !replyId && !imageAttachment) continue;
      // Per-sender flood cap (Meta's egress IPs are shared, so IP-keyed
      // limits would punish every customer for one spammer).
      if (overLimitKey("igbot", senderId, 30, 60_000)) {
        log.warn("instagram inbound rate-limited", { sid: senderId.slice(-4) });
        results.push("rate-limited");
        continue;
      }
      try {
        const outcome = await handleInbound(db, {
          igSid: senderId,
          igMessageId: event.message?.mid,
          text,
          replyId,
          replyTitle: event.postback?.title,
          image: imageAttachment ? { url: imageAttachment.payload!.url } : undefined,
          origin,
        });
        results.push(outcome);
      } catch (err) {
        // One bad message must not fail the batch — Meta would retry the
        // whole payload and duplicate the messages that already worked.
        log.error("instagram inbound failed", { sid: senderId.slice(-4), err: String(err) });
        results.push("error");
      }
    }
  }
  return c.json({ ok: true, processed: results.length });
});
