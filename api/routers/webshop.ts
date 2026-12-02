import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, like, sql } from "drizzle-orm";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { createRouter, publicQuery } from "../middleware";
import { customerProcedure, maybeCustomerProcedure } from "../auth/guards";
import { signCustomerToken } from "../auth/jwt";
import { getDb } from "../queries/connection";
import {
  categories,
  customerOtps,
  customers,
  itemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
  orderItems,
  orders,
  paymentIntents,
  settings,
} from "@db/schema";
import {
  paystackIsLive,
  toBusinessSettings,
  toOrderingSettings,
  toPaystackSettings,
  toSmsSettings,
} from "@contracts/settings";
import { overLimit } from "../lib/ratelimit";
import { priceOrderLines } from "../pricing";
import { generateOtpCode, hashOtpCode, sendTermiiSms } from "../lib/sms";
import {
  PAY_INTENT_TTL_MS,
  onlineStoreUserId,
  settlePaymentIntent,
} from "../lib/payments";
import { initializeTransaction, verifyTransaction } from "../lib/paystack";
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

/** Walk the drizzle/driver cause chain for a unique-key violation. */
function isDuplicateKey(err: unknown): boolean {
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

    const base = {
      enabled: ordering.enabled,
      businessName: business.businessName,
      businessPhone: business.businessPhone,
      businessAddress: business.receiptShowAddress ? business.businessAddress : "",
      hours: ordering.hours,
      pickupEnabled: ordering.pickupEnabled,
      deliveryEnabled: ordering.deliveryEnabled,
      whatsappEnabled: ordering.whatsappEnabled,
      deliveryFeeKobo: ordering.deliveryFeeKobo,
      minOrderKobo: ordering.minOrderKobo,
      prepNoticeMinutes: ordering.prepNoticeMinutes,
      // Only the PUBLIC key is ever exposed — the secret never leaves the API.
      payments: {
        online: paystack.enabled,
        publicKey: paystack.publicKey,
      },
    };
    if (!ordering.enabled) {
      return { ...base, categories: [] as const };
    }

    const [cats, items, groups, options, links] = await Promise.all([
      db.query.categories.findMany({
        where: eq(categories.active, true),
        orderBy: [asc(categories.sortOrder), asc(categories.id)],
      }),
      db.query.menuItems.findMany({
        where: eq(menuItems.available, true),
        orderBy: [asc(menuItems.sortOrder), asc(menuItems.id)],
      }),
      db.query.modifierGroups.findMany({ orderBy: [asc(modifierGroups.id)] }),
      db.query.modifierOptions.findMany({
        where: eq(modifierOptions.active, true),
        orderBy: [asc(modifierOptions.id)],
      }),
      db.query.itemModifierGroups.findMany({
        orderBy: [asc(itemModifierGroups.sortOrder), asc(itemModifierGroups.id)],
      }),
    ]);

    const groupById = new Map(groups.map((g) => [g.id, g]));
    const optionsByGroup = new Map<number, typeof options>();
    for (const o of options) {
      const list = optionsByGroup.get(o.groupId) ?? [];
      list.push(o);
      optionsByGroup.set(o.groupId, list);
    }
    const linksByItem = new Map<number, typeof links>();
    for (const l of links) {
      const list = linksByItem.get(l.itemId) ?? [];
      list.push(l);
      linksByItem.set(l.itemId, list);
    }

    return {
      ...base,
      categories: cats
        .map((cat) => ({
          id: cat.id,
          name: cat.name,
          items: items
            .filter((it) => it.categoryId === cat.id)
            .map((it) => ({
              id: it.id,
              name: it.name,
              description: it.description ?? "",
              priceKobo: it.priceKobo,
              imageUrl: it.imageUrl ?? "",
              modifierGroups: (linksByItem.get(it.id) ?? [])
                .map((l) => groupById.get(l.groupId))
                .filter((g): g is NonNullable<typeof g> => Boolean(g))
                .map((g) => ({
                  id: g.id,
                  name: g.name,
                  selectionType: g.selectionType,
                  required: g.required,
                  options: (optionsByGroup.get(g.id) ?? []).map((o) => ({
                    id: o.id,
                    name: o.name,
                    priceDeltaKobo: o.priceDeltaKobo,
                  })),
                })),
            })),
        }))
        .filter((cat) => cat.items.length > 0),
    };
  }),

  /**
   * Place a pickup order as a guest. The server re-prices every line against
   * the live menu (shared priceOrderLines with the POS), so client-sent
   * prices are never trusted. Idempotent: the browser sends one
   * idempotencyKey per checkout; retries return the already-created order
   * (unique index on source+externalId) instead of double-firing the kitchen.
   *
   * Phase 2 is pickup-only — delivery zones/fees arrive with Phase 6.
   * Payment happens at pickup through the normal order-pay flow, so the
   * ledger is untouched here.
   */
  placeOrder: maybeCustomerProcedure
    .input(
      z.object({
        idempotencyKey: z.string().trim().min(8).max(64),
        customerName: z.string().trim().min(2).max(120),
        customerPhone: z.string().trim().min(7).max(40),
        notes: z.string().trim().max(500).optional(),
        items: z.array(cartLineSchema).min(1).max(100),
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
      if (!ordering.enabled || !ordering.pickupEnabled) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Online ordering is currently closed",
        });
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

      const { pricedLines, subtotalKobo } = await priceOrderLines(db, input.items);
      if (ordering.minOrderKobo > 0 && subtotalKobo < ordering.minOrderKobo) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Minimum order is ₦${(ordering.minOrderKobo / 100).toLocaleString("en-NG")}`,
        });
      }

      const label = input.customerName.slice(0, 64);
      try {
        const created = await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(orders)
            .values({
              orderNo: "PENDING",
              label,
              notes: input.notes || null,
              staffId: null,
              totalKobo: subtotalKobo,
              source: "web",
              externalId: input.idempotencyKey,
              customerName: input.customerName,
              customerPhone: phone,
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
              modifiersJson:
                line.modifiers.length > 0 ? JSON.stringify(line.modifiers) : null,
              quantity: line.quantity,
              lineTotalKobo: line.lineTotalKobo,
            });
          }
          return { orderId: row.id, orderNo };
        });
        log.info("web order placed", {
          orderId: created.orderId,
          orderNo: created.orderNo,
          totalKobo: subtotalKobo,
          phone: phone.slice(-4).padStart(phone.length, "*"),
        });
        return {
          ok: true as const,
          duplicate: false,
          orderId: created.orderId,
          orderNo: created.orderNo,
          totalKobo: subtotalKobo,
          prepNoticeMinutes: ordering.prepNoticeMinutes,
        };
      } catch (err) {
        if (isDuplicateKey(err)) {
          const [existing] = await db
            .select({ id: orders.id, orderNo: orders.orderNo, totalKobo: orders.totalKobo })
            .from(orders)
            .where(and(eq(orders.source, "web"), eq(orders.externalId, input.idempotencyKey)))
            .limit(1);
          if (existing) {
            return {
              ok: true as const,
              duplicate: true,
              orderId: existing.id,
              orderNo: existing.orderNo,
              totalKobo: existing.totalKobo,
              prepNoticeMinutes: ordering.prepNoticeMinutes,
            };
          }
        }
        throw err;
      }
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
      if (!order || (order.source !== "web" && order.source !== "whatsapp")) {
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

      return {
        orderNo: order.orderNo,
        status: order.status,
        customerName: order.customerName ?? order.label,
        placedAt: order.createdAt.toISOString(),
        updatedAt: order.updatedAt.toISOString(),
        totalKobo: order.totalKobo,
        /** True once an online payment settled the bill (saleId linked). */
        paid: order.saleId !== null,
        prepNoticeMinutes: ordering.prepNoticeMinutes,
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
          inArray(orders.source, ["web", "whatsapp"]),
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
    };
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
            inArray(orders.source, ["web", "whatsapp"]),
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
          totalKobo: o.totalKobo,
          placedAt: o.createdAt.toISOString(),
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
      if (!ordering.enabled || !ordering.pickupEnabled) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Online ordering is currently closed",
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
      const linesJson = JSON.stringify(pricedLines);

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
          if (existing.amountKobo !== subtotalKobo) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Menu prices changed — please review your order",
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
              amountKobo: subtotalKobo,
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
              amountKobo: subtotalKobo,
              expiresAt: new Date(Date.now() + PAY_INTENT_TTL_MS),
            })
            .where(eq(paymentIntents.id, existing.id));
          return {
            ok: true as const,
            mode,
            status: "pending" as const,
            reference,
            amountKobo: subtotalKobo,
            authorizationUrl: init.authorizationUrl,
          };
        }
        await db
          .update(paymentIntents)
          .set({
            reference,
            authorizationUrl: null,
            linesJson,
            amountKobo: subtotalKobo,
            expiresAt: new Date(Date.now() + PAY_INTENT_TTL_MS),
          })
          .where(eq(paymentIntents.id, existing.id));
        return {
          ok: true as const,
          mode,
          status: "pending" as const,
          reference,
          amountKobo: subtotalKobo,
          authorizationUrl: null,
        };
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
          amountKobo: subtotalKobo,
          expiresAt: new Date(Date.now() + PAY_INTENT_TTL_MS),
        })
        .$returningId();
      const reference = `RBKPAY-${String(intentRow.id).padStart(6, "0")}`;

      if (live) {
        const origin = new URL(ctx.req.url).origin;
        try {
          const init = await initializeTransaction(paystack.secretKey, {
            email: `${phone}@web.royalbitekitchen.ng`,
            amountKobo: subtotalKobo,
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
            amountKobo: subtotalKobo,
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
        amountKobo: subtotalKobo,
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
