import { TRPCError } from "@trpc/server";
import { asc, eq } from "drizzle-orm";
import { createRouter, publicQuery } from "../middleware";
import { getDb } from "../queries/connection";
import {
  categories,
  itemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
  settings,
} from "@db/schema";
import { toBusinessSettings, toOrderingSettings } from "@contracts/settings";
import { overLimit } from "../lib/ratelimit";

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
});
