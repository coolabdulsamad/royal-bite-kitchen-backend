/**
 * Shared public-menu assembly — the exact category/item/modifier tree the
 * customer-facing surfaces (web shop catalog, WhatsApp bot) are allowed to
 * see. Extracted from webshop.catalog so both channels always show the same
 * availability and prices (single source of truth; no per-row query loops).
 */
import { asc, eq } from "drizzle-orm";
import {
  categories,
  itemModifierGroups,
  menuItems,
  modifierGroups,
  modifierOptions,
} from "@db/schema";
import type { getDb } from "../queries/connection";

type Db = ReturnType<typeof getDb>;

export interface PublicMenuOption {
  id: number;
  name: string;
  priceDeltaKobo: number;
}

export interface PublicMenuGroup {
  id: number;
  name: string;
  selectionType: string;
  required: boolean;
  options: PublicMenuOption[];
}

export interface PublicMenuItem {
  id: number;
  name: string;
  description: string;
  priceKobo: number;
  imageUrl: string;
  modifierGroups: PublicMenuGroup[];
}

export interface PublicMenuCategory {
  id: number;
  name: string;
  items: PublicMenuItem[];
}

/** Active categories with ≥1 available item; inactive options dropped. */
export async function loadPublicMenu(db: Db): Promise<PublicMenuCategory[]> {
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

  return cats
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
    .filter((cat) => cat.items.length > 0);
}
