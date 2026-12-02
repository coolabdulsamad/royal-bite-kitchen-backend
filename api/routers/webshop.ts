import { TRPCError } from "@trpc/server";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import { createRouter, publicQuery } from "../middleware";
import { getDb } from "../queries/connection";
import {
  categories,
  itemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
  orderItems,
  orders,
  settings,
} from "@db/schema";
import { toBusinessSettings, toOrderingSettings } from "@contracts/settings";
import { overLimit } from "../lib/ratelimit";
import { priceOrderLines } from "../pricing";
import { log } from "../lib/logger";

/** Keep digits only — customers type phones as "0803 111 2222" etc. */
function normalizePhone(raw: string): string {
  return raw.replace(/\D/g, "");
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
  placeOrder: publicQuery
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

      const phone = normalizePhone(input.customerPhone);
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
});
