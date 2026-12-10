import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, like, sql } from "drizzle-orm";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { createRouter, publicQuery } from "../middleware";
import { customerProcedure, maybeCustomerProcedure } from "../auth/guards";
import { signCustomerToken } from "../auth/jwt";
import { getDb } from "../queries/connection";
import {
  customerAddresses,
  customerOtps,
  customers,
  menuItems,
  orderItems,
  orders,
  paymentIntents,
  settings,
  users,
  type Customer,
} from "@db/schema";
import {
  bankTransferIsReady,
  googleAuthIsLive,
  paystackIsLive,
  resolveDeliveryFee,
  toBankTransferSettings,
  toBusinessSettings,
  toGoogleAuthSettings,
  toOrderingSettings,
  toPaystackSettings,
  toSmsSettings,
  toWhatsappSettings,
} from "@contracts/settings";
import { overLimit } from "../lib/ratelimit";
import {
  etaRemainingMinutes,
  haversineMeters,
  liveEtaSeconds,
} from "@contracts/orders";
import { priceOrderLines } from "../pricing";
import { loadPublicMenu } from "../lib/publicMenu";
import { placeChannelOrder } from "../lib/placeOrder";
import { generateOtpCode, hashOtpCode, sendTermiiSms } from "../lib/sms";
import {
  PAY_INTENT_TTL_MS,
  onlineStoreUserId,
  settlePaymentIntent,
} from "../lib/payments";
import { initializeTransaction, verifyTransaction } from "../lib/paystack";
import { notifyPaymentSettled } from "../lib/paymentNotify";
import { logEvent } from "../audit";
import { log } from "../lib/logger";

/**
 * Keep digits only and canonicalize Nigerian numbers: 0803… → 234803…, so
 * "0803 111 2222", "+234 803 111 2222" and "2348031112222" are ONE identity.
 * (OTP hashes, customer lookup and order ownership all key off this.)
 */
function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) return `234${digits.slice(1)}`;
  return digits;
}

/** Find a customer by phone, falling back to a last-10-digit match. */
async function findCustomerByPhone(
  db: ReturnType<typeof getDb>,
  phone: string,
): Promise<Customer | undefined> {
  const [exact] = await db
    .select()
    .from(customers)
    .where(eq(customers.phone, phone))
    .limit(1);
  if (exact) return exact;
  const last10 = phone.slice(-10);
  const [fuzzy] = await db
    .select()
    .from(customers)
    .where(like(customers.phone, `%${last10}`))
    .limit(1);
  return fuzzy;
}

/** The session payload every sign-in path returns (OTP, password, Google). */
function customerSession(customer: Customer, phone: string) {
  const token = signCustomerToken({
    kind: "customer",
    sub: customer.id,
    phone,
    name: customer.name,
  });
  return {
    ok: true as const,
    token,
    customer: { id: customer.id, name: customer.name, phone },
  };
}

function assertCustomerActive(customer: Customer) {
  if (!customer.active) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This account is disabled — please contact the restaurant",
    });
  }
}

/**
 * Verify a Google ID token against Google's tokeninfo endpoint and check the
 * audience matches the configured client id. Returns the verified profile.
 */
async function verifyGoogleIdToken(
  idToken: string,
  clientId: string,
): Promise<{ sub: string; email: string; name: string }> {
  const res = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
  );
  if (!res.ok) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Google sign-in failed — please try again",
    });
  }
  const data = (await res.json()) as {
    sub?: string;
    aud?: string;
    email?: string;
    email_verified?: string;
    name?: string;
  };
  if (!data.sub || data.aud !== clientId || data.email_verified !== "true" || !data.email) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Google sign-in could not be verified — please try again",
    });
  }
  return {
    sub: data.sub,
    email: data.email.toLowerCase(),
    name: (data.name ?? "").trim() || data.email.split("@")[0],
  };
}

const cartLineSchema = z.object({
  itemId: z.number().int().positive(),
  quantity: z.number().int().min(1).max(99),
  optionIds: z.array(z.number().int().positive()).max(20).default([]),
});

/**
 * PUBLIC webshop surface — no staff login required. This router is the only
 * door the customer-facing ordering site (and later the WhatsApp bot) uses.
 *
 * Rules that keep it safe to expose:
 *  - read-only (order placement joins in Phase 2 with its own limits);
 *  - only customer-safe fields are selected (never cost, staff or sales data);
 *  - rate-limited per IP (catalog is generous, it backs a browsing UI);
 *  - when ordering is disabled the catalog answers { enabled: false } with
 *    no menu data at all.
 */
export const webshopRouter = createRouter({
  /**
   * The full public menu + ordering configuration in one call. Disabled
   * categories and unavailable items are filtered out; modifier options with
   * active=false are dropped too.
   */
  catalog: publicQuery.query(async ({ ctx }) => {
    if (overLimit("catalog", ctx.req, 120, 60_000)) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: "Too many requests — please wait a moment",
      });
    }
    const db = getDb();
    const rows = await db
      .select({ key: settings.key, value: settings.value })
      .from(settings);
    const business = toBusinessSettings(rows);
    const ordering = toOrderingSettings(rows);
    const paystack = toPaystackSettings(rows);
    const transfer = toBankTransferSettings(rows);
    const google = toGoogleAuthSettings(rows);
    const whatsapp = toWhatsappSettings(rows);

    const base = {
      enabled: ordering.enabled,
      businessName: business.businessName,
      businessPhone: business.businessPhone,
      businessAddress: business.receiptShowAddress ? business.businessAddress : "",
      hours: ordering.hours,
      pickupEnabled: ordering.pickupEnabled,
      deliveryEnabled: ordering.deliveryEnabled,
      whatsappEnabled: ordering.whatsappEnabled,
      /** WhatsApp order chat link target — digits only for wa.me (v49). */
      whatsappNumber:
        ordering.whatsappEnabled && whatsapp.businessNumber
          ? whatsapp.businessNumber.replace(/\D/g, "")
          : "",
      deliveryFeeKobo: ordering.deliveryFeeKobo,
      minOrderKobo: ordering.minOrderKobo,
      prepNoticeMinutes: ordering.prepNoticeMinutes,
      /** Phase 6: active zones for the checkout picker + the default fee for "Other areas". */
      delivery: {
        enabled: ordering.deliveryEnabled,
        defaultFeeKobo: ordering.deliveryFeeKobo,
        zones: ordering.zones
          .filter((z) => z.active)
          .map((z) => ({ id: z.id, name: z.name, feeKobo: z.feeKobo, etaMinutes: z.etaMinutes })),
      },
      // Only the PUBLIC key is ever exposed — the secret never leaves the API.
      payments: {
        online: paystack.enabled,
        publicKey: paystack.publicKey,
        /** Manual bank transfer — account details are meant to be public. */
        transfer: bankTransferIsReady(transfer)
          ? {
              bankName: transfer.bankName,
              accountNumber: transfer.accountNumber,
              accountName: transfer.accountName,
            }
          : null,
      },
      /** Sign-in options the shop should render (v49). */
      auth: {
        otp: true,
        password: true,
        googleClientId: googleAuthIsLive(google) ? google.clientId : "",
      },
    };
    if (!ordering.enabled) {
      return { ...base, categories: [] as const };
    }

    // Shared with the WhatsApp bot (api/lib/publicMenu.ts) — both channels
    // show the same availability and prices.
    const menu = await loadPublicMenu(db);
    return { ...base, categories: menu };
  }),

  /**
   * Place a web order (pickup or own delivery). The server re-prices every
   * line against the live menu (shared priceOrderLines with the POS), so
   * client-sent prices are never trusted. Idempotent: the browser sends one
   * idempotencyKey per checkout; retries return the already-created order
   * (unique index on source+externalId) instead of double-firing the kitchen.
   *
   * Delivery adds the zone fee server-side (resolveDeliveryFee) — the fee is
   * revenue, never a menu line, and it reconciles in Reports → Delivery.
   */
  placeOrder: maybeCustomerProcedure
    .input(
      z.object({
        idempotencyKey: z.string().trim().min(8).max(64),
        customerName: z.string().trim().min(2).max(120),
        customerPhone: z.string().trim().min(7).max(40),
        notes: z.string().trim().max(500).optional(),
        items: z.array(cartLineSchema).min(1).max(100),
        fulfillment: z.enum(["pickup", "delivery"]).default("pickup"),
        deliveryAddress: z.string().trim().min(10).max(255).optional(),
        /** null = "Other areas" at the default fee. */
        deliveryZoneId: z.number().int().positive().nullable().optional(),
        saveAddress: z.boolean().optional().default(false),
        addressLabel: z.string().trim().min(2).max(40).optional(),
        /** v49: map pin + rider notes saved alongside the address. */
        addressLat: z.number().min(-90).max(90).optional(),
        addressLng: z.number().min(-180).max(180).optional(),
        addressNotes: z.string().trim().max(255).optional(),
        addressIsDefault: z.boolean().optional().default(false),
        /**
         * v49: how the customer pays — "handover" (cash/POS on pickup or
         * delivery) or "transfer" (manual bank transfer, confirmed by staff).
         * Online card payment goes through initPayment instead.
         */
        paymentMethod: z.enum(["handover", "transfer"]).default("handover"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Tight but retry-friendly: a double-clicking customer resends the SAME
      // key, and idempotency answers instantly — this limit only stops abuse.
      if (overLimit("placeOrder", ctx.req, 12, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many attempts — please wait a moment",
        });
      }
      const db = getDb();
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const ordering = toOrderingSettings(rows);
      const channelOpen =
        input.fulfillment === "pickup" ? ordering.pickupEnabled : ordering.deliveryEnabled;
      if (!ordering.enabled || !channelOpen) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            input.fulfillment === "pickup"
              ? "Online ordering is currently closed"
              : "Delivery is currently unavailable — please choose pickup",
        });
      }

      // Bank-transfer orders are only accepted when the transfer details are
      // configured — otherwise the customer could never actually pay.
      const transfer = toBankTransferSettings(rows);
      if (input.paymentMethod === "transfer" && !bankTransferIsReady(transfer)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Bank transfer is not available — please choose another payment method",
        });
      }

      // Delivery is quoted server-side — a client-sent fee is never trusted.
      let delivery: {
        address: string;
        zoneId: number | null;
        zoneName: string;
        feeKobo: number;
        etaMinutes: number;
        addressId?: number | null;
      } | null = null;
      if (input.fulfillment === "delivery") {
        if (!input.deliveryAddress) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Enter the delivery address",
          });
        }
        const quote = resolveDeliveryFee(ordering, input.deliveryZoneId ?? null);
        if (!quote) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Choose a valid delivery zone",
          });
        }
        delivery = { address: input.deliveryAddress, ...quote };
      }

      // A signed-in customer's token IS their identity — the phone on the
      // order always comes from the token, never from the form field.
      const phone = ctx.customer
        ? ctx.customer.phone
        : normalizePhone(input.customerPhone);
      if (phone.length < 7 || phone.length > 15) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Please enter a valid phone number",
        });
      }

      // Saved-address opt-in (signed-in customers only). Skip the insert when
      // this is an idempotent retry — the order already exists and we must not
      // pile up duplicate address rows. v49: dedupe by exact address text so
      // re-ordering to the same place never creates clones.
      if (delivery && ctx.customer && input.saveAddress) {
        const [existingOrder] = await db
          .select({ id: orders.id })
          .from(orders)
          .where(and(eq(orders.source, "web"), eq(orders.externalId, input.idempotencyKey)))
          .limit(1);
        if (!existingOrder) {
          const [dupe] = await db
            .select()
            .from(customerAddresses)
            .where(
              and(
                eq(customerAddresses.customerId, ctx.customer.sub),
                eq(customerAddresses.address, delivery.address),
              ),
            )
            .limit(1);
          let addressId: number;
          if (dupe) {
            // Refresh the pin/notes on the existing entry instead of cloning.
            await db
              .update(customerAddresses)
              .set({
                lat: input.addressLat ?? dupe.lat,
                lng: input.addressLng ?? dupe.lng,
                notes: input.addressNotes ?? dupe.notes,
              })
              .where(eq(customerAddresses.id, dupe.id));
            addressId = dupe.id;
          } else {
            if (input.addressIsDefault) {
              await db
                .update(customerAddresses)
                .set({ isDefault: false })
                .where(eq(customerAddresses.customerId, ctx.customer.sub));
            }
            const [addr] = await db
              .insert(customerAddresses)
              .values({
                customerId: ctx.customer.sub,
                label: input.addressLabel ?? "Home",
                address: delivery.address,
                area: delivery.zoneId === null ? null : delivery.zoneName,
                lat: input.addressLat ?? null,
                lng: input.addressLng ?? null,
                notes: input.addressNotes ?? null,
                isDefault: input.addressIsDefault,
              })
              .$returningId();
            addressId = addr.id;
          }
          delivery.addressId = addressId;
        }
      }

      // Shared core (api/lib/placeOrder.ts): server-side pricing, min-order
      // check, transactional insert, duplicate-key read-back. The WhatsApp
      // bot places orders through the exact same path.
      const transferPrefix =
        input.paymentMethod === "transfer"
          ? "PAYMENT: BANK TRANSFER (awaiting confirmation)"
          : "";
      const placed = await placeChannelOrder(db, {
        source: "web",
        phone,
        customerName: input.customerName,
        notes: [transferPrefix, input.notes].filter(Boolean).join(" — ") || undefined,
        lines: input.items,
        idempotencyKey: input.idempotencyKey,
        minOrderKobo: ordering.minOrderKobo,
        fulfillment: input.fulfillment,
        delivery: delivery ?? undefined,
        prepNoticeMinutes: ordering.prepNoticeMinutes,
      });
      return {
        ok: true as const,
        duplicate: placed.duplicate,
        orderId: placed.orderId,
        orderNo: placed.orderNo,
        subtotalKobo: placed.subtotalKobo,
        feeKobo: placed.feeKobo,
        totalKobo: placed.totalKobo,
        prepNoticeMinutes: ordering.prepNoticeMinutes,
        /** ETA point estimate (prep + travel) — the confirmation shows a range. */
        etaMinutes: placed.etaMinutes,
        paymentMethod: input.paymentMethod,
        /** Echoed so the confirmation screen can show where to send the money. */
        transfer:
          input.paymentMethod === "transfer"
            ? {
                bankName: transfer.bankName,
                accountNumber: transfer.accountNumber,
                accountName: transfer.accountName,
              }
            : null,
      };
    }),

  /**
   * Guest order tracking. The order number alone is guessable (ORD-000123),
   * so the phone number acts as the shared secret: both must match, and a
   * mismatch answers with the same "not found" as an unknown number — never
   * revealing whether the order exists. Limited to web/whatsapp orders so
   * counter tickets can never be probed.
   */
  trackOrder: publicQuery
    .input(
      z.object({
        orderNo: z.string().trim().min(4).max(20),
        phone: z.string().trim().min(7).max(40),
      }),
    )
    .query(async ({ ctx, input }) => {
      if (overLimit("trackOrder", ctx.req, 60, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many requests — please wait a moment",
        });
      }
      const db = getDb();
      const notFound = () =>
        new TRPCError({
          code: "NOT_FOUND",
          message: "No order found for that order number and phone",
        });

      const [order] = await db
        .select()
        .from(orders)
        .where(eq(orders.orderNo, input.orderNo.trim().toUpperCase()))
        .limit(1);
      if (!order || (order.source !== "web" && order.source !== "whatsapp" && order.source !== "instagram")) {
        throw notFound();
      }
      // Compare on the last 10 digits — customers type 0803…, +234 803…, etc.
      const storedDigits = (order.customerPhone ?? "").replace(/\D/g, "");
      const givenDigits = normalizePhone(input.phone);
      if (
        storedDigits.length < 7 ||
        givenDigits.length < 7 ||
        storedDigits.slice(-10) !== givenDigits.slice(-10)
      ) {
        throw notFound();
      }

      const lines = await db
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, order.id));
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const business = toBusinessSettings(rows);
      const ordering = toOrderingSettings(rows);

      // Live rider tracking (v57) — only while the delivery is on the road,
      // and only when the rider's device has shared a fix recently.
      const riderLive =
        order.status === "delivering" && order.riderLat !== null && order.riderLng !== null;
      let riderName: string | null = null;
      if (order.riderId !== null) {
        const [rider] = await db
          .select({ name: users.name })
          .from(users)
          .where(eq(users.id, order.riderId))
          .limit(1);
        riderName = rider?.name ?? null;
      }
      // The customer's own pin (from their saved address) anchors the map.
      let destination: { lat: number; lng: number } | null = null;
      if (order.deliveryAddressId !== null) {
        const [addr] = await db
          .select({ lat: customerAddresses.lat, lng: customerAddresses.lng })
          .from(customerAddresses)
          .where(eq(customerAddresses.id, order.deliveryAddressId))
          .limit(1);
        if (addr && addr.lat !== null && addr.lng !== null) {
          destination = { lat: addr.lat, lng: addr.lng };
        }
      }

      return {
        orderNo: order.orderNo,
        status: order.status,
        customerName: order.customerName ?? order.label,
        placedAt: order.createdAt.toISOString(),
        updatedAt: order.updatedAt.toISOString(),
        totalKobo: order.totalKobo,
        /** True once an online payment settled the bill (saleId linked). */
        paid: order.saleId !== null,
        /** How the customer settles (v58): handover | transfer | online. */
        paymentMethod: order.paymentMethod,
        fulfillment: order.fulfillment,
        deliveryAddress: order.deliveryAddress,
        deliveryZone: order.deliveryZone,
        deliveryFeeKobo: order.deliveryFeeKobo,
        prepNoticeMinutes: ordering.prepNoticeMinutes,
        /** ETA point estimate snapshotted at order time (v57) — the page
         *  turns it into the "30–40 min" range and a live countdown. */
        etaMinutes: order.etaMinutes,
        /** Rider identity + live GPS while delivering (v57). */
        riderName,
        rider:
          riderLive
            ? {
                lat: order.riderLat!,
                lng: order.riderLng!,
                at: order.riderLocAt ? order.riderLocAt.toISOString() : null,
              }
            : null,
        destination,
        /**
         * Live speed-based telemetry (v58) — only while delivering with both
         * a fresh rider fix AND the customer's map pin: straight-line
         * distance, device speed, and seconds-to-arrival (road-adjusted).
         * The page counts this down between polls, Glovo-style.
         */
        tracking: (() => {
          if (!riderLive || !destination) return null;
          const distanceMeters = Math.round(
            haversineMeters(
              { lat: order.riderLat!, lng: order.riderLng! },
              destination,
            ),
          );
          const fallbackSeconds = order.etaMinutes
            ? etaRemainingMinutes(order.etaMinutes, order.createdAt.toISOString(), Date.now()) * 60
            : null;
          return {
            distanceMeters,
            speedMs: order.riderSpeed,
            etaSeconds: liveEtaSeconds(distanceMeters, order.riderSpeed, fallbackSeconds),
            at: order.riderLocAt ? order.riderLocAt.toISOString() : null,
          };
        })(),
        businessName: business.businessName,
        businessPhone: business.businessPhone,
        cancelReason: order.status === "cancelled" ? order.cancelReason : null,
        items: lines.map((l) => ({
          name: l.itemName,
          quantity: l.quantity,
          unitPriceKobo: l.unitPriceKobo,
          lineTotalKobo: l.lineTotalKobo,
          modifiers: l.modifiersJson
            ? (JSON.parse(l.modifiersJson) as { group: string; option: string }[]).map(
                (m) => ({ group: m.group, option: m.option }),
              )
            : [],
        })),
      };
    }),

  // ──────────────────────────────────────────────────────────────────
  // Phase 3 — customer accounts: phone + OTP sign-in, history, reorder.
  // No passwords: the phone number IS the identity, the SMS code proves it.
  // ──────────────────────────────────────────────────────────────────

  /**
   * Step 1 of sign-in: issue a 6-digit code for a phone number. Rate-limited
   * per IP AND per phone. With no SMS provider configured the code is
   * returned in the response (dev mode) so the flow is testable end-to-end
   * without SMS credits; with Termii configured it goes out by SMS.
   */
  requestOtp: publicQuery
    .input(z.object({ phone: z.string().trim().min(7).max(40) }))
    .mutation(async ({ ctx, input }) => {
      const phone = normalizePhone(input.phone);
      if (phone.length < 7 || phone.length > 15) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Please enter a valid phone number",
        });
      }
      if (
        overLimit("otpRequest", ctx.req, 5, 10 * 60_000) ||
        overLimit(`otp:${phone}`, ctx.req, 3, 10 * 60_000)
      ) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many codes requested — please wait a few minutes",
        });
      }
      const db = getDb();
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const sms = toSmsSettings(rows);
      const business = toBusinessSettings(rows);

      const code = generateOtpCode();
      await db.insert(customerOtps).values({
        phone,
        codeHash: hashOtpCode(code, phone),
        expiresAt: new Date(Date.now() + 10 * 60_000),
      });

      if (sms.provider === "termii" && sms.termiiApiKey) {
        const result = await sendTermiiSms(
          sms.termiiApiKey,
          sms.senderId,
          phone,
          `${business.businessName}: your login code is ${code}. It expires in 10 minutes.`,
        );
        if (!result.sent) {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "We could not send the SMS — please try again",
          });
        }
        return { ok: true as const, provider: "sms" as const };
      }
      // Dev mode — code returned in the response, never sent anywhere.
      log.info("otp issued (dev mode)", { phone: phone.slice(-4) });
      return { ok: true as const, provider: "dev" as const, devCode: code };
    }),

  /**
   * Step 2 of sign-in: verify the code, then find-or-create the customer by
   * phone and return a 90-day customer token. POS-created customers whose
   * phone was stored in another format are matched on the last 10 digits, so
   * a returning counter customer lands on their existing record.
   */
  verifyOtp: publicQuery
    .input(
      z.object({
        phone: z.string().trim().min(7).max(40),
        code: z.string().trim().regex(/^\d{6}$/, "The code is 6 digits"),
        name: z.string().trim().min(2).max(120).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const phone = normalizePhone(input.phone);
      if (phone.length < 7 || phone.length > 15) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Please enter a valid phone number",
        });
      }
      if (overLimit("otpVerify", ctx.req, 15, 10 * 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many attempts — please wait a few minutes",
        });
      }
      const db = getDb();
      const [otp] = await db
        .select()
        .from(customerOtps)
        .where(and(eq(customerOtps.phone, phone), sql`${customerOtps.consumedAt} IS NULL`))
        .orderBy(desc(customerOtps.createdAt))
        .limit(1);

      const badCode = (message: string) =>
        new TRPCError({ code: "BAD_REQUEST", message });
      if (!otp) throw badCode("No code found — request a new one");
      if (otp.attempts >= 5)
        throw badCode("Too many wrong attempts — request a new code");
      if (otp.expiresAt.getTime() < Date.now())
        throw badCode("That code has expired — request a new one");
      if (hashOtpCode(input.code, phone) !== otp.codeHash) {
        await db
          .update(customerOtps)
          .set({ attempts: otp.attempts + 1 })
          .where(eq(customerOtps.id, otp.id));
        throw badCode("Incorrect code — check the SMS and try again");
      }
      await db
        .update(customerOtps)
        .set({ consumedAt: new Date() })
        .where(eq(customerOtps.id, otp.id));

      // Find-or-create by phone; fall back to last-10-digit match so a
      // customer saved at the POS as "+234 803 …" still lands on one record.
      const last10 = phone.slice(-10);
      let [customer] = await db
        .select()
        .from(customers)
        .where(eq(customers.phone, phone))
        .limit(1);
      if (!customer) {
        [customer] = await db
          .select()
          .from(customers)
          .where(like(customers.phone, `%${last10}`))
          .limit(1);
      }
      if (!customer) {
        const name = input.name ?? `Customer ${last10.slice(-4)}`;
        const [row] = await db
          .insert(customers)
          .values({ name, phone, active: true })
          .$returningId();
        const [created] = await db
          .select()
          .from(customers)
          .where(eq(customers.id, row.id))
          .limit(1);
        customer = created;
      } else if (input.name && input.name !== customer.name) {
        await db
          .update(customers)
          .set({ name: input.name })
          .where(eq(customers.id, customer.id));
        customer = { ...customer, name: input.name };
      }
      if (!customer.active) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This account is disabled — please contact the restaurant",
        });
      }

      const token = signCustomerToken({
        kind: "customer",
        sub: customer.id,
        phone,
        name: customer.name,
      });
      log.info("customer signed in", { customerId: customer.id });
      return {
        ok: true as const,
        token,
        customer: { id: customer.id, name: customer.name, phone },
      };
    }),

  // ──────────────────────────────────────────────────────────────────
  // v49 — richer accounts: email + password and Google sit alongside the
  // phone OTP. Every path returns the SAME session shape and lands on the
  // same customer record (matched by phone last-10 or email), so history and
  // addresses follow the customer across sign-in methods.
  // ──────────────────────────────────────────────────────────────────

  /**
   * Create an account with full details: name, phone, email (optional) and a
   * password. If the phone already exists (e.g. from a past OTP sign-in or a
   * POS visit), the password is attached to THAT record instead of creating a
   * duplicate — the customer keeps their history.
   */
  signUpPassword: publicQuery
    .input(
      z.object({
        name: z.string().trim().min(2).max(120),
        phone: z.string().trim().min(7).max(40),
        email: z.string().trim().email("Invalid email").max(120).or(z.literal("")).optional(),
        password: z.string().min(6, "Password must be at least 6 characters").max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (overLimit("passwordAuth", ctx.req, 10, 10 * 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many attempts — please wait a few minutes",
        });
      }
      const phone = normalizePhone(input.phone);
      if (phone.length < 7 || phone.length > 15) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Please enter a valid phone number",
        });
      }
      const email = (input.email ?? "").trim().toLowerCase() || null;
      const db = getDb();

      if (email) {
        const [emailTaken] = await db
          .select({ id: customers.id })
          .from(customers)
          .where(eq(customers.email, email))
          .limit(1);
        if (emailTaken) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "That email already has an account — sign in instead",
          });
        }
      }

      const passwordHash = bcrypt.hashSync(input.password, 10);
      const existing = await findCustomerByPhone(db, phone);
      if (existing) {
        assertCustomerActive(existing);
        if (existing.passwordHash) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "That phone number already has a password — sign in instead",
          });
        }
        await db
          .update(customers)
          .set({
            name: input.name,
            phone,
            ...(email ? { email } : {}),
            passwordHash,
          })
          .where(eq(customers.id, existing.id));
        log.info("customer password attached", { customerId: existing.id });
        return customerSession({ ...existing, name: input.name }, phone);
      }

      const [row] = await db
        .insert(customers)
        .values({ name: input.name, phone, email, passwordHash, active: true })
        .$returningId();
      const [created] = await db
        .select()
        .from(customers)
        .where(eq(customers.id, row.id))
        .limit(1);
      if (!created) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Could not create the account — please try again",
        });
      }
      log.info("customer signed up (password)", { customerId: created.id });
      return customerSession(created, phone);
    }),

  /** Sign in with phone (or email) + password. */
  signInPassword: publicQuery
    .input(
      z.object({
        /** Phone number or email address. */
        identifier: z.string().trim().min(3).max(120),
        password: z.string().min(1).max(100),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (overLimit("passwordAuth", ctx.req, 10, 10 * 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many attempts — please wait a few minutes",
        });
      }
      const db = getDb();
      const looksLikeEmail = input.identifier.includes("@");
      let customer: Customer | undefined;
      if (looksLikeEmail) {
        const [row] = await db
          .select()
          .from(customers)
          .where(eq(customers.email, input.identifier.trim().toLowerCase()))
          .limit(1);
        customer = row;
      } else {
        const phone = normalizePhone(input.identifier);
        if (phone.length >= 7) customer = await findCustomerByPhone(db, phone);
      }
      // Uniform failure — never reveal whether the account exists.
      const bad = () =>
        new TRPCError({
          code: "UNAUTHORIZED",
          message: "Incorrect sign-in details — please try again",
        });
      if (!customer || !customer.passwordHash) throw bad();
      if (!bcrypt.compareSync(input.password, customer.passwordHash)) throw bad();
      assertCustomerActive(customer);
      const phone = (customer.phone ?? "").replace(/\D/g, "");
      log.info("customer signed in (password)", { customerId: customer.id });
      return customerSession(customer, phone);
    }),

  /**
   * Google sign-in: the shop runs Google Identity Services with the
   * configured client id and posts the resulting ID token here. We verify it
   * server-side with Google, then find-or-create the customer by google_sub /
   * email. New Google customers still need a phone number (orders are
   * phone-keyed) — the client collects it in a follow-up step and calls
   * linkGooglePhone.
   */
  signInGoogle: publicQuery
    .input(z.object({ idToken: z.string().trim().min(20).max(4096) }))
    .mutation(async ({ ctx, input }) => {
      if (overLimit("googleAuth", ctx.req, 20, 10 * 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many attempts — please wait a few minutes",
        });
      }
      const db = getDb();
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const google = toGoogleAuthSettings(rows);
      if (!googleAuthIsLive(google)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Google sign-in is not configured yet",
        });
      }
      const profile = await verifyGoogleIdToken(input.idToken, google.clientId);

      // Existing account: google_sub match first, then email.
      let [customer] = await db
        .select()
        .from(customers)
        .where(eq(customers.googleSub, profile.sub))
        .limit(1);
      if (!customer) {
        [customer] = await db
          .select()
          .from(customers)
          .where(eq(customers.email, profile.email))
          .limit(1);
        if (customer) {
          await db
            .update(customers)
            .set({ googleSub: profile.sub })
            .where(eq(customers.id, customer.id));
          customer = { ...customer, googleSub: profile.sub };
        }
      }
      if (customer) {
        assertCustomerActive(customer);
        const phone = (customer.phone ?? "").replace(/\D/g, "");
        if (phone.length >= 7) {
          log.info("customer signed in (google)", { customerId: customer.id });
          return {
            ...customerSession(customer, phone),
            needsPhone: false as const,
            googleEmail: profile.email,
          };
        }
        // Phone-keyed orders need a number — ask once, then link.
        return {
          ok: true as const,
          needsPhone: true as const,
          googleEmail: profile.email,
          googleName: customer.name,
          token: "",
          customer: { id: 0, name: customer.name, phone: "" },
        };
      }

      // Brand-new Google customer — park the profile server-side is overkill;
      // the client re-sends the idToken with a phone number to linkGooglePhone,
      // which creates the record. Signal that with needsPhone.
      return {
        ok: true as const,
        needsPhone: true as const,
        googleEmail: profile.email,
        googleName: profile.name,
        token: "",
        customer: { id: 0, name: profile.name, phone: "" },
      };
    }),

  /**
   * Finish Google sign-in for accounts without a phone number yet: verify the
   * ID token again, attach the phone (matched to an existing phone-based
   * account when there is one), then return the real session.
   */
  linkGooglePhone: publicQuery
    .input(
      z.object({
        idToken: z.string().trim().min(20).max(4096),
        phone: z.string().trim().min(7).max(40),
        name: z.string().trim().min(2).max(120).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (overLimit("googleAuth", ctx.req, 20, 10 * 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many attempts — please wait a few minutes",
        });
      }
      const phone = normalizePhone(input.phone);
      if (phone.length < 7 || phone.length > 15) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Please enter a valid phone number",
        });
      }
      const db = getDb();
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const google = toGoogleAuthSettings(rows);
      if (!googleAuthIsLive(google)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Google sign-in is not configured yet",
        });
      }
      const profile = await verifyGoogleIdToken(input.idToken, google.clientId);

      // Priority: existing google_sub → existing email → existing phone.
      let customer: Customer | undefined;
      {
        const [bySub] = await db
          .select()
          .from(customers)
          .where(eq(customers.googleSub, profile.sub))
          .limit(1);
        customer = bySub;
      }
      if (!customer) {
        const [byEmail] = await db
          .select()
          .from(customers)
          .where(eq(customers.email, profile.email))
          .limit(1);
        customer = byEmail;
      }
      if (!customer) {
        customer = await findCustomerByPhone(db, phone);
      }

      if (customer) {
        assertCustomerActive(customer);
        await db
          .update(customers)
          .set({
            googleSub: profile.sub,
            phone,
            ...(customer.email ? {} : { email: profile.email }),
            ...(input.name && input.name !== customer.name ? { name: input.name } : {}),
          })
          .where(eq(customers.id, customer.id));
        log.info("google account linked", { customerId: customer.id });
        return customerSession(
          { ...customer, name: input.name ?? customer.name },
          phone,
        );
      }

      const name = input.name ?? profile.name;
      const [row] = await db
        .insert(customers)
        .values({
          name,
          phone,
          email: profile.email,
          googleSub: profile.sub,
          active: true,
        })
        .$returningId();
      const [created] = await db
        .select()
        .from(customers)
        .where(eq(customers.id, row.id))
        .limit(1);
      if (!created) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Could not create the account — please try again",
        });
      }
      log.info("customer signed up (google)", { customerId: created.id });
      return customerSession(created, phone);
    }),

  /** The signed-in customer's profile + lifetime web/WhatsApp order count. */
  myAccount: customerProcedure.query(async ({ ctx }) => {
    if (overLimit("customerApi", ctx.req, 120, 60_000)) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: "Too many requests — please wait a moment",
      });
    }
    const db = getDb();
    const [customer] = await db
      .select()
      .from(customers)
      .where(eq(customers.id, ctx.customer.sub))
      .limit(1);
    if (!customer) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Account not found" });
    }
    const [stats] = await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(orders)
      .where(
        and(
          inArray(orders.source, ["web", "whatsapp", "instagram"]),
          like(orders.customerPhone, `%${ctx.customer.phone.slice(-10)}`),
        ),
      );
    return {
      id: customer.id,
      name: customer.name,
      phone: ctx.customer.phone,
      email: customer.email,
      address: customer.address,
      city: customer.city,
      memberSince: customer.createdAt.toISOString(),
      orderCount: Number(stats?.count ?? 0),
      /** Which sign-in methods are attached (v49) — shown on the profile. */
      hasPassword: customer.passwordHash !== null,
      googleLinked: customer.googleSub !== null,
    };
  }),

  /** Saved delivery addresses for the signed-in customer (Phase 6). */
  myAddresses: customerProcedure.query(async ({ ctx }) => {
    if (overLimit("customerApi", ctx.req, 120, 60_000)) {
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: "Too many requests — please wait a moment",
      });
    }
    const db = getDb();
    const rows = await db
      .select()
      .from(customerAddresses)
      .where(eq(customerAddresses.customerId, ctx.customer.sub))
      .orderBy(desc(customerAddresses.isDefault), desc(customerAddresses.id))
      .limit(20);
    return rows.map((a) => ({
      id: a.id,
      label: a.label,
      address: a.address,
      area: a.area,
      lat: a.lat,
      lng: a.lng,
      notes: a.notes,
      isDefault: a.isDefault,
      createdAt: a.createdAt.toISOString(),
    }));
  }),

  /**
   * Save a new address to the book (v49). The first address becomes the
   * default automatically; setting isDefault clears the flag on the others.
   */
  saveAddress: customerProcedure
    .input(
      z.object({
        label: z.string().trim().min(2).max(40),
        address: z.string().trim().min(10).max(255),
        area: z.string().trim().max(80).optional(),
        lat: z.number().min(-90).max(90).optional(),
        lng: z.number().min(-180).max(180).optional(),
        notes: z.string().trim().max(255).optional(),
        isDefault: z.boolean().optional().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (overLimit("customerApi", ctx.req, 120, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many requests — please wait a moment",
        });
      }
      const db = getDb();
      const existing = await db
        .select({ id: customerAddresses.id })
        .from(customerAddresses)
        .where(eq(customerAddresses.customerId, ctx.customer.sub))
        .limit(20);
      if (existing.length >= 20) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Address book is full — delete an address first",
        });
      }
      const makeDefault = input.isDefault || existing.length === 0;
      if (makeDefault) {
        await db
          .update(customerAddresses)
          .set({ isDefault: false })
          .where(eq(customerAddresses.customerId, ctx.customer.sub));
      }
      const [row] = await db
        .insert(customerAddresses)
        .values({
          customerId: ctx.customer.sub,
          label: input.label,
          address: input.address,
          area: input.area || null,
          lat: input.lat ?? null,
          lng: input.lng ?? null,
          notes: input.notes || null,
          isDefault: makeDefault,
        })
        .$returningId();
      return { ok: true as const, addressId: row.id };
    }),

  /** Edit a saved address — every field optional, only sent ones change. */
  updateAddress: customerProcedure
    .input(
      z.object({
        addressId: z.number().int().positive(),
        label: z.string().trim().min(2).max(40).optional(),
        address: z.string().trim().min(10).max(255).optional(),
        area: z.string().trim().max(80).optional(),
        lat: z.number().min(-90).max(90).nullable().optional(),
        lng: z.number().min(-180).max(180).nullable().optional(),
        notes: z.string().trim().max(255).optional(),
        isDefault: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (overLimit("customerApi", ctx.req, 120, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many requests — please wait a moment",
        });
      }
      const db = getDb();
      const [existing] = await db
        .select()
        .from(customerAddresses)
        .where(
          and(
            eq(customerAddresses.id, input.addressId),
            eq(customerAddresses.customerId, ctx.customer.sub),
          ),
        )
        .limit(1);
      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Address not found" });
      }
      const patch: Partial<{
        label: string;
        address: string;
        area: string | null;
        lat: number | null;
        lng: number | null;
        notes: string | null;
        isDefault: boolean;
      }> = {};
      if (input.label !== undefined) patch.label = input.label;
      if (input.address !== undefined) patch.address = input.address;
      if (input.area !== undefined) patch.area = input.area || null;
      if (input.lat !== undefined) patch.lat = input.lat;
      if (input.lng !== undefined) patch.lng = input.lng;
      if (input.notes !== undefined) patch.notes = input.notes || null;
      if (input.isDefault) {
        patch.isDefault = true;
        await db
          .update(customerAddresses)
          .set({ isDefault: false })
          .where(eq(customerAddresses.customerId, ctx.customer.sub));
      }
      if (Object.keys(patch).length > 0) {
        await db
          .update(customerAddresses)
          .set(patch)
          .where(eq(customerAddresses.id, input.addressId));
      }
      return { ok: true as const };
    }),

  /** Mark one address as the default — preselected at checkout. */
  setDefaultAddress: customerProcedure
    .input(z.object({ addressId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      if (overLimit("customerApi", ctx.req, 120, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many requests — please wait a moment",
        });
      }
      const db = getDb();
      const [existing] = await db
        .select({ id: customerAddresses.id })
        .from(customerAddresses)
        .where(
          and(
            eq(customerAddresses.id, input.addressId),
            eq(customerAddresses.customerId, ctx.customer.sub),
          ),
        )
        .limit(1);
      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Address not found" });
      }
      await db
        .update(customerAddresses)
        .set({ isDefault: false })
        .where(eq(customerAddresses.customerId, ctx.customer.sub));
      await db
        .update(customerAddresses)
        .set({ isDefault: true })
        .where(eq(customerAddresses.id, input.addressId));
      return { ok: true as const };
    }),

  /** Remove a saved address — old orders keep their frozen address text. */
  deleteAddress: customerProcedure
    .input(z.object({ addressId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      if (overLimit("customerApi", ctx.req, 120, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many requests — please wait a moment",
        });
      }
      const db = getDb();
      await db
        .update(orders)
        .set({ deliveryAddressId: null })
        .where(eq(orders.deliveryAddressId, input.addressId));
      await db
        .delete(customerAddresses)
        .where(
          and(
            eq(customerAddresses.id, input.addressId),
            eq(customerAddresses.customerId, ctx.customer.sub),
          ),
        );
      return { ok: true as const };
    }),

  /** Order history for the signed-in customer, newest first. */
  myOrders: customerProcedure
    .input(z.object({ limit: z.number().int().min(1).max(50).default(20) }))
    .query(async ({ ctx, input }) => {
      if (overLimit("customerApi", ctx.req, 120, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many requests — please wait a moment",
        });
      }
      const db = getDb();
      const last10 = ctx.customer.phone.slice(-10);
      const rows = await db
        .select()
        .from(orders)
        .where(
          and(
            inArray(orders.source, ["web", "whatsapp", "instagram"]),
            like(orders.customerPhone, `%${last10}`),
          ),
        )
        .orderBy(desc(orders.createdAt))
        .limit(input.limit);
      // LIKE can over-match; confirm on the exact last 10 digits.
      const mine = rows.filter(
        (o) => (o.customerPhone ?? "").replace(/\D/g, "").slice(-10) === last10,
      );
      const ids = mine.map((o) => o.id);
      const lines =
        ids.length > 0
          ? await db.select().from(orderItems).where(inArray(orderItems.orderId, ids))
          : [];
      return mine.map((o) => {
        const own = lines.filter((l) => l.orderId === o.id);
        return {
          orderId: o.id,
          orderNo: o.orderNo,
          status: o.status,
          fulfillment: o.fulfillment,
          deliveryFeeKobo: o.deliveryFeeKobo,
          totalKobo: o.totalKobo,
          placedAt: o.createdAt.toISOString(),
          updatedAt: o.updatedAt.toISOString(),
          /** True once payment settled the bill (online payment or POS). */
          paid: o.saleId !== null,
          itemCount: own.reduce((n, l) => n + l.quantity, 0),
          items: own.map((l) => ({ name: l.itemName, quantity: l.quantity })),
        };
      });
    }),

  /**
   * Rebuild a past order as a live-priced cart. Every line is re-priced
   * against the CURRENT menu (prices move); lines that no longer exist, are
   * unavailable, or have broken modifiers are returned in `unavailable` with
   * a human-readable reason instead of failing the whole reorder.
   */
  reorder: customerProcedure
    .input(z.object({ orderId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      if (overLimit("customerApi", ctx.req, 120, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many requests — please wait a moment",
        });
      }
      const db = getDb();
      const [order] = await db
        .select()
        .from(orders)
        .where(eq(orders.id, input.orderId))
        .limit(1);
      const last10 = ctx.customer.phone.slice(-10);
      const orderDigits = (order?.customerPhone ?? "").replace(/\D/g, "").slice(-10);
      if (
        !order ||
        (order.source !== "web" && order.source !== "whatsapp") ||
        orderDigits !== last10
      ) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
      }
      const lines = await db
        .select()
        .from(orderItems)
        .where(eq(orderItems.orderId, order.id));
      const itemRows = await db
        .select({ id: menuItems.id, imageUrl: menuItems.imageUrl })
        .from(menuItems)
        .where(
          inArray(
            menuItems.id,
            lines.map((l) => l.itemId).filter((id): id is number => id !== null),
          ),
        );
      const imageByItem = new Map(itemRows.map((i) => [i.id, i.imageUrl]));

      const available: {
        itemId: number;
        name: string;
        imageUrl: string | null;
        quantity: number;
        unitPriceKobo: number;
        lineTotalKobo: number;
        optionIds: number[];
        modifiers: {
          optionId: number;
          group: string;
          option: string;
          priceDeltaKobo: number;
        }[];
      }[] = [];
      const unavailable: { name: string; reason: string }[] = [];

      for (const line of lines) {
        const optionIds = line.modifiersJson
          ? (JSON.parse(line.modifiersJson) as { optionId: number }[]).map((m) => m.optionId)
          : [];
        // Partner-imported lines can have no menu link at all (itemId null).
        if (line.itemId === null) {
          unavailable.push({ name: line.itemName, reason: "No longer on the menu" });
          continue;
        }
        try {
          const { pricedLines } = await priceOrderLines(db, [
            { itemId: line.itemId, quantity: line.quantity, optionIds },
          ]);
          const p = pricedLines[0];
          available.push({
            itemId: p.itemId,
            name: p.itemName,
            imageUrl: imageByItem.get(p.itemId) ?? null,
            quantity: p.quantity,
            unitPriceKobo: p.unitPriceKobo,
            lineTotalKobo: p.lineTotalKobo,
            optionIds,
            modifiers: p.modifiers.map((m) => ({
              optionId: m.optionId,
              group: m.group,
              option: m.option,
              priceDeltaKobo: m.priceDeltaKobo,
            })),
          });
        } catch (err) {
          unavailable.push({
            name: line.itemName,
            reason: err instanceof TRPCError ? err.message : "Currently unavailable",
          });
        }
      }
      return { orderNo: order.orderNo, available, unavailable };
    }),

  /** Update the signed-in customer's own profile fields. */
  updateMyProfile: customerProcedure
    .input(
      z.object({
        name: z.string().trim().min(2).max(120).optional(),
        email: z.string().trim().email("Invalid email").max(120).or(z.literal("")).optional(),
        address: z.string().trim().max(255).optional(),
        city: z.string().trim().max(60).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const patch: Partial<{
        name: string;
        email: string | null;
        address: string | null;
        city: string | null;
      }> = {};
      if (input.name !== undefined) patch.name = input.name;
      if (input.email !== undefined) patch.email = input.email || null;
      if (input.address !== undefined) patch.address = input.address || null;
      if (input.city !== undefined) patch.city = input.city || null;
      if (Object.keys(patch).length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Nothing to update" });
      }
      const db = getDb();
      await db.update(customers).set(patch).where(eq(customers.id, ctx.customer.sub));
      const [customer] = await db
        .select({ name: customers.name })
        .from(customers)
        .where(eq(customers.id, ctx.customer.sub))
        .limit(1);
      return { ok: true as const, name: customer?.name ?? "" };
    }),

  // ──────────────────────────────────────────────────────────────────
  // Phase 4 — online payments (Paystack). The intent freezes the
  // server-priced cart BEFORE the customer is sent to pay; the order only
  // exists once the money is confirmed (settlePaymentIntent), so an unpaid
  // checkout never reaches the kitchen board.
  // ──────────────────────────────────────────────────────────────────

  /**
   * Start an online payment for the current cart. Prices the basket against
   * the live menu (client prices are never trusted), freezes the quote in a
   * payment intent (30 min TTL), then either returns a Paystack
   * authorization URL (live key configured) or answers mode:"dev" so the
   * shop can show its built-in simulator (mirrors the OTP devCode pattern).
   *
   * Idempotent per checkout session: the same idempotencyKey reuses the open
   * intent instead of starting a second Paystack transaction.
   */
  initPayment: maybeCustomerProcedure
    .input(
      z.object({
        idempotencyKey: z.string().trim().min(8).max(64),
        customerName: z.string().trim().min(2).max(120),
        customerPhone: z.string().trim().min(7).max(40),
        notes: z.string().trim().max(500).optional(),
        items: z.array(cartLineSchema).min(1).max(100),
        fulfillment: z.enum(["pickup", "delivery"]).default("pickup"),
        deliveryAddress: z.string().trim().min(10).max(255).optional(),
        deliveryZoneId: z.number().int().positive().nullable().optional(),
        saveAddress: z.boolean().optional().default(false),
        addressLabel: z.string().trim().min(2).max(40).optional(),
        /** v49: map pin + rider notes saved alongside the address. */
        addressLat: z.number().min(-90).max(90).optional(),
        addressLng: z.number().min(-180).max(180).optional(),
        addressNotes: z.string().trim().max(255).optional(),
        addressIsDefault: z.boolean().optional().default(false),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (overLimit("initPayment", ctx.req, 20, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many attempts — please wait a moment",
        });
      }
      const db = getDb();
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const ordering = toOrderingSettings(rows);
      const channelOpen =
        input.fulfillment === "pickup" ? ordering.pickupEnabled : ordering.deliveryEnabled;
      if (!ordering.enabled || !channelOpen) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            input.fulfillment === "pickup"
              ? "Online ordering is currently closed"
              : "Delivery is currently unavailable — please choose pickup",
        });
      }
      const paystack = toPaystackSettings(rows);
      if (!paystack.enabled) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Online payment is not available — please pay at pickup",
        });
      }
      const live = paystackIsLive(paystack);
      const mode = live ? ("live" as const) : ("dev" as const);

      // Same identity rule as placeOrder: a signed-in customer's token wins.
      const phone = ctx.customer
        ? ctx.customer.phone
        : normalizePhone(input.customerPhone);
      if (phone.length < 7 || phone.length > 15) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Please enter a valid phone number",
        });
      }

      const { pricedLines, subtotalKobo } = await priceOrderLines(db, input.items);
      if (ordering.minOrderKobo > 0 && subtotalKobo < ordering.minOrderKobo) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Minimum order is ₦${(ordering.minOrderKobo / 100).toLocaleString("en-NG")}`,
        });
      }

      // Same server-side fee rule as placeOrder — the intent freezes the
      // delivery choice so the settled order can never disagree with the quote.
      let delivery: {
        address: string;
        zoneId: number | null;
        zoneName: string;
        feeKobo: number;
        etaMinutes: number;
        addressId?: number | null;
      } | null = null;
      if (input.fulfillment === "delivery") {
        if (!input.deliveryAddress) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Enter the delivery address",
          });
        }
        const quote = resolveDeliveryFee(ordering, input.deliveryZoneId ?? null);
        if (!quote) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Choose a valid delivery zone",
          });
        }
        delivery = { address: input.deliveryAddress, ...quote };
      }
      const feeKobo = delivery?.feeKobo ?? 0;
      const totalKobo = subtotalKobo + feeKobo;
      const linesJson = JSON.stringify(pricedLines);
      /** Stable comparison shape — addressId is set after the address-book save. */
      const canonicalDelivery = delivery
        ? {
            fulfillment: "delivery",
            address: delivery.address,
            zoneId: delivery.zoneId,
            zoneName: delivery.zoneName,
            feeKobo: delivery.feeKobo,
            etaMinutes: delivery.etaMinutes,
          }
        : null;
      /** Full ETA frozen with the quote (v57): prep notice + zone travel. */
      const totalEtaMinutes = delivery
        ? ordering.prepNoticeMinutes + delivery.etaMinutes
        : ordering.prepNoticeMinutes;
      let deliveryJson = delivery
        ? JSON.stringify({ fulfillment: "delivery", totalEtaMinutes, ...delivery })
        : null;

      const [existing] = await db
        .select()
        .from(paymentIntents)
        .where(eq(paymentIntents.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (existing) {
        if (existing.status === "paid") {
          // Already settled — the confirm page will show the order.
          return {
            ok: true as const,
            mode,
            status: "paid" as const,
            reference: existing.reference,
            amountKobo: existing.amountKobo,
            authorizationUrl: null,
          };
        }
        if (existing.status !== "pending") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "That checkout is closed — please start a new one",
          });
        }
        if (existing.expiresAt.getTime() > Date.now()) {
          // A live quote: the cart can't change under a fixed key (the shop
          // regenerates the key on any cart edit), so a mismatch means the
          // MENU moved mid-checkout — ask for a fresh review.
          const existingDelivery = (() => {
            if (!existing.deliveryJson) return null;
            try {
              const d = JSON.parse(existing.deliveryJson) as {
                fulfillment?: string;
                address?: string;
                zoneId?: number | null;
                zoneName?: string;
                feeKobo?: number;
                etaMinutes?: number;
              };
              return {
                fulfillment: d.fulfillment ?? "pickup",
                address: d.address ?? "",
                zoneId: d.zoneId ?? null,
                zoneName: d.zoneName ?? "",
                feeKobo: d.feeKobo ?? 0,
                etaMinutes: d.etaMinutes ?? null,
              };
            } catch {
              return null;
            }
          })();
          if (
            existing.amountKobo !== totalKobo ||
            JSON.stringify(existingDelivery) !== JSON.stringify(canonicalDelivery)
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Order details changed — please review your order",
            });
          }
          return {
            ok: true as const,
            mode,
            status: "pending" as const,
            reference: existing.reference,
            amountKobo: existing.amountKobo,
            authorizationUrl: live ? existing.authorizationUrl : null,
          };
        }
        // Expired quote: refresh the row with a NEW reference (never reuse a
        // reference Paystack may still settle) and a fresh 30-minute window.
        const reference = `RBKPAY-${String(existing.id).padStart(6, "0")}-${Date.now().toString(36).toUpperCase()}`;
        if (live) {
          const origin = new URL(ctx.req.url).origin;
          let init;
          try {
            init = await initializeTransaction(paystack.secretKey, {
              email: `${phone}@web.royalbitekitchen.ng`,
              amountKobo: totalKobo,
              reference,
              callbackUrl: `${origin}/order/pay/confirm`,
              metadata: { phone, customerName: input.customerName },
            });
          } catch (err) {
            log.warn("paystack re-init failed", { reference, err: String(err) });
            throw err;
          }
          await db
            .update(paymentIntents)
            .set({
              reference,
              authorizationUrl: init.authorizationUrl,
              linesJson,
              deliveryJson,
              amountKobo: totalKobo,
              expiresAt: new Date(Date.now() + PAY_INTENT_TTL_MS),
            })
            .where(eq(paymentIntents.id, existing.id));
          return {
            ok: true as const,
            mode,
            status: "pending" as const,
            reference,
            amountKobo: totalKobo,
            authorizationUrl: init.authorizationUrl,
          };
        }
        await db
          .update(paymentIntents)
          .set({
            reference,
            authorizationUrl: null,
            linesJson,
            deliveryJson,
            amountKobo: totalKobo,
            expiresAt: new Date(Date.now() + PAY_INTENT_TTL_MS),
          })
          .where(eq(paymentIntents.id, existing.id));
        return {
          ok: true as const,
          mode,
          status: "pending" as const,
          reference,
          amountKobo: totalKobo,
          authorizationUrl: null,
        };
      }

      // Address-book opt-in happens once per checkout — only on a FRESH intent
      // (a live/expired intent already saved it on its first pass). v49: dedupe
      // by exact address text so re-ordering never clones an entry.
      if (delivery && ctx.customer && input.saveAddress) {
        const [dupe] = await db
          .select()
          .from(customerAddresses)
          .where(
            and(
              eq(customerAddresses.customerId, ctx.customer.sub),
              eq(customerAddresses.address, delivery.address),
            ),
          )
          .limit(1);
        if (dupe) {
          await db
            .update(customerAddresses)
            .set({
              lat: input.addressLat ?? dupe.lat,
              lng: input.addressLng ?? dupe.lng,
              notes: input.addressNotes ?? dupe.notes,
            })
            .where(eq(customerAddresses.id, dupe.id));
          delivery.addressId = dupe.id;
        } else {
          if (input.addressIsDefault) {
            await db
              .update(customerAddresses)
              .set({ isDefault: false })
              .where(eq(customerAddresses.customerId, ctx.customer.sub));
          }
          const [addr] = await db
            .insert(customerAddresses)
            .values({
              customerId: ctx.customer.sub,
              label: input.addressLabel ?? "Home",
              address: delivery.address,
              area: delivery.zoneId === null ? null : delivery.zoneName,
              lat: input.addressLat ?? null,
              lng: input.addressLng ?? null,
              notes: input.addressNotes ?? null,
              isDefault: input.addressIsDefault,
            })
            .$returningId();
          delivery.addressId = addr.id;
        }
        deliveryJson = JSON.stringify({ fulfillment: "delivery", totalEtaMinutes, ...delivery });
      }

      // Fresh checkout: insert the intent, then derive its reference from
      // the row id (same PENDING→padded pattern as receipts/order numbers).
      const [intentRow] = await db
        .insert(paymentIntents)
        .values({
          reference: `TMP-${randomUUID()}`,
          idempotencyKey: input.idempotencyKey,
          phone,
          customerName: input.customerName,
          notes: input.notes || null,
          linesJson,
          deliveryJson,
          amountKobo: totalKobo,
          expiresAt: new Date(Date.now() + PAY_INTENT_TTL_MS),
        })
        .$returningId();
      const reference = `RBKPAY-${String(intentRow.id).padStart(6, "0")}`;

      if (live) {
        const origin = new URL(ctx.req.url).origin;
        try {
          const init = await initializeTransaction(paystack.secretKey, {
            email: `${phone}@web.royalbitekitchen.ng`,
            amountKobo: totalKobo,
            reference,
            callbackUrl: `${origin}/order/pay/confirm`,
            metadata: { phone, customerName: input.customerName },
          });
          await db
            .update(paymentIntents)
            .set({ reference, authorizationUrl: init.authorizationUrl })
            .where(eq(paymentIntents.id, intentRow.id));
          return {
            ok: true as const,
            mode,
            status: "pending" as const,
            reference,
            amountKobo: totalKobo,
            authorizationUrl: init.authorizationUrl,
          };
        } catch (err) {
          // Paystack is down/rejected us: drop the intent so a retry starts
          // completely fresh instead of reusing a session that may not exist.
          await db
            .delete(paymentIntents)
            .where(eq(paymentIntents.id, intentRow.id));
          log.warn("paystack init failed", { reference, err: String(err) });
          throw err;
        }
      }
      await db
        .update(paymentIntents)
        .set({ reference })
        .where(eq(paymentIntents.id, intentRow.id));
      return {
        ok: true as const,
        mode,
        status: "pending" as const,
        reference,
        amountKobo: totalKobo,
        authorizationUrl: null,
      };
    }),

  /**
   * Settle-check a payment after the customer returns from Paystack. In live
   * mode this verifies server-to-server (the webhook does the same — first
   * one wins, the other gets duplicate:true). In dev mode it only reports
   * the intent state; devSimulatePayment is what settles.
   */
  confirmPayment: publicQuery
    .input(z.object({ reference: z.string().trim().min(6).max(64) }))
    .mutation(async ({ ctx, input }) => {
      if (overLimit("confirmPayment", ctx.req, 30, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many attempts — please wait a moment",
        });
      }
      const db = getDb();
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const paystack = toPaystackSettings(rows);
      if (!paystack.enabled) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Online payment is not available",
        });
      }
      const [intent] = await db
        .select()
        .from(paymentIntents)
        .where(eq(paymentIntents.reference, input.reference))
        .limit(1);
      if (!intent) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Unknown payment reference",
        });
      }
      if (intent.status === "paid") {
        const settled = await settlePaymentIntent(db, intent);
        return {
          ok: true as const,
          status: "paid" as const,
          orderId: settled.orderId,
          orderNo: settled.orderNo,
          receiptNo: settled.receiptNo,
          totalKobo: intent.amountKobo,
        };
      }
      if (intent.status !== "pending") {
        return { ok: true as const, status: intent.status, totalKobo: intent.amountKobo };
      }
      if (!paystackIsLive(paystack)) {
        return { ok: true as const, status: "pending" as const, totalKobo: intent.amountKobo };
      }

      const v = await verifyTransaction(paystack.secretKey, intent.reference);
      if (v.status !== "success") {
        if (v.status === "failed") {
          await db
            .update(paymentIntents)
            .set({ status: "failed" })
            .where(eq(paymentIntents.id, intent.id));
        }
        return { ok: true as const, status: "pending" as const, totalKobo: intent.amountKobo };
      }
      if (v.amountKobo !== intent.amountKobo) {
        await db
          .update(paymentIntents)
          .set({ status: "failed" })
          .where(eq(paymentIntents.id, intent.id));
        void logEvent(db, {
          actor: { sub: await onlineStoreUserId(db), name: "Online Store" },
          action: "payment.amount_mismatch",
          entityType: "payment_intent",
          entityId: intent.id,
          detail: `${intent.reference} — expected ${intent.amountKobo}k, Paystack says ${v.amountKobo}k — needs a manual refund`,
        });
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "The paid amount did not match your order — please contact us for a refund",
        });
      }
      const settled = await settlePaymentIntent(db, intent);
      void logEvent(db, {
        actor: { sub: await onlineStoreUserId(db), name: "Online Store" },
        action: "payment.confirmed",
        entityType: "order",
        entityId: settled.orderId,
        detail: `Receipt ${settled.receiptNo} · ₦${(intent.amountKobo / 100).toLocaleString("en-NG")} · Paystack ${intent.reference}`,
      });
      // Bot checkouts (v58): tell the customer in the chat the order came from.
      void notifyPaymentSettled(db, intent, settled);
      return {
        ok: true as const,
        status: "paid" as const,
        orderId: settled.orderId,
        orderNo: settled.orderNo,
        receiptNo: settled.receiptNo,
        totalKobo: intent.amountKobo,
      };
    }),

  /**
   * DEV MODE ONLY (no live Paystack key configured): simulate the provider
   * callback so the whole payment flow is testable without credentials —
   * the exact mirror of the OTP devCode pattern. Hard-refuses in live mode.
   */
  devSimulatePayment: publicQuery
    .input(
      z.object({
        reference: z.string().trim().min(6).max(64),
        outcome: z.enum(["success", "failure"]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (overLimit("devSimulatePayment", ctx.req, 30, 60_000)) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Too many attempts — please wait a moment",
        });
      }
      const db = getDb();
      const rows = await db
        .select({ key: settings.key, value: settings.value })
        .from(settings);
      const paystack = toPaystackSettings(rows);
      if (!paystack.enabled) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Online payment is not available",
        });
      }
      if (paystackIsLive(paystack)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Payment simulation is disabled — a live Paystack key is configured",
        });
      }
      const [intent] = await db
        .select()
        .from(paymentIntents)
        .where(eq(paymentIntents.reference, input.reference))
        .limit(1);
      if (!intent) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Unknown payment reference" });
      }
      if (intent.status === "paid") {
        const settled = await settlePaymentIntent(db, intent);
        return {
          ok: true as const,
          status: "paid" as const,
          orderId: settled.orderId,
          orderNo: settled.orderNo,
          receiptNo: settled.receiptNo,
          totalKobo: intent.amountKobo,
        };
      }
      if (intent.status !== "pending") {
        return { ok: true as const, status: intent.status, totalKobo: intent.amountKobo };
      }
      if (intent.expiresAt.getTime() <= Date.now()) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This payment session expired — please start a new checkout",
        });
      }
      if (input.outcome === "failure") {
        await db
          .update(paymentIntents)
          .set({ status: "failed" })
          .where(eq(paymentIntents.id, intent.id));
        return { ok: true as const, status: "failed" as const, totalKobo: intent.amountKobo };
      }
      const settled = await settlePaymentIntent(db, intent);
      void logEvent(db, {
        actor: { sub: await onlineStoreUserId(db), name: "Online Store" },
        action: "payment.confirmed",
        entityType: "order",
        entityId: settled.orderId,
        detail: `Receipt ${settled.receiptNo} · ₦${(intent.amountKobo / 100).toLocaleString("en-NG")} · DEV-simulated ${intent.reference}`,
      });
      // Bot checkouts (v58): tell the customer in the chat the order came from.
      void notifyPaymentSettled(db, intent, settled);
      return {
        ok: true as const,
        status: "paid" as const,
        orderId: settled.orderId,
        orderNo: settled.orderNo,
        receiptNo: settled.receiptNo,
        totalKobo: intent.amountKobo,
      };
    }),
});
