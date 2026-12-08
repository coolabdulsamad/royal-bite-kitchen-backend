import { desc, eq, gte, inArray, sql } from "drizzle-orm";
import { createRouter } from "../middleware";
import { authedProcedure } from "../auth/guards";
import { getDb } from "../queries/connection";
import {
  expenses,
  instagramSessions,
  orderItems,
  orders,
  stockItems,
  users,
  whatsappSessions,
} from "@db/schema";
import { roleHas } from "../permissions";
import type { StaffRole } from "@contracts/roles";

/**
 * Notification feed — one cheap poll for every open screen. Each section is
 * gated by the caller's own permissions instead of the whole feed 403ing, so
 * a cashier gets orders, an approver gets the expense queue, and nobody sees
 * what their role shouldn't. The client diffs consecutive feeds by id to pop
 * toasts + play the new-order chime.
 */
export const notificationsRouter = createRouter({
  feed: authedProcedure.query(async ({ ctx }) => {
    const db = getDb();
    const [canOrders, canApprovals, canStock] = await Promise.all([
      roleHas(db, ctx.staff.role as StaffRole, "orders", "view"),
      roleHas(db, ctx.staff.role as StaffRole, "expenseApprovals", "manage"),
      roleHas(db, ctx.staff.role as StaffRole, "stock", "view"),
    ]);

    // New-order radar: the last two hours is plenty for "just came in".
    const since = new Date(Date.now() - 2 * 60 * 60 * 1000);

    const orderRows = canOrders
      ? await db
          .select({
            id: orders.id,
            orderNo: orders.orderNo,
            status: orders.status,
            label: orders.label,
            source: orders.source,
            totalKobo: orders.totalKobo,
            staffId: orders.staffId,
            staffName: users.name,
            createdAt: orders.createdAt,
          })
          .from(orders)
          .leftJoin(users, eq(users.id, orders.staffId))
          .where(gte(orders.createdAt, since))
          .orderBy(desc(orders.id))
          .limit(30)
      : [];

    const ids = orderRows.map((r) => r.id);
    const lines = ids.length
      ? await db
          .select({
            orderId: orderItems.orderId,
            itemName: orderItems.itemName,
            quantity: orderItems.quantity,
          })
          .from(orderItems)
          .where(inArray(orderItems.orderId, ids))
      : [];

    const pendingRows = canApprovals
      ? await db
          .select({
            id: expenses.id,
            note: expenses.note,
            category: expenses.category,
            amountKobo: expenses.amountKobo,
            staffName: users.name,
            expenseAt: expenses.expenseAt,
          })
          .from(expenses)
          .leftJoin(users, eq(users.id, expenses.staffId))
          .where(eq(expenses.status, "pending"))
          .orderBy(desc(expenses.id))
          .limit(20)
      : [];

    // Low-stock radar: active items at/below their warning level, most
    // critical (furthest below threshold) first. State-based, not an event.
    const lowStockRows = canStock
      ? await db
          .select({
            id: stockItems.id,
            name: stockItems.name,
            unit: stockItems.unit,
            quantityMilli: stockItems.quantityMilli,
            lowStockAtMilli: stockItems.lowStockAtMilli,
          })
          .from(stockItems)
          .where(
            sql`${stockItems.active} AND ${stockItems.lowStockAtMilli} IS NOT NULL AND ${stockItems.quantityMilli} <= ${stockItems.lowStockAtMilli}`,
          )
          .orderBy(sql`${stockItems.quantityMilli} - ${stockItems.lowStockAtMilli}`)
          .limit(20)
      : [];

    // WhatsApp customers who tapped "talk to staff" (v44) — flagged sessions
    // stay here until someone marks them handled in Settings → WhatsApp.
    const whatsappHelpRows = canOrders
      ? await db
          .select({
            id: whatsappSessions.id,
            phone: whatsappSessions.phone,
            updatedAt: whatsappSessions.updatedAt,
          })
          .from(whatsappSessions)
          .where(sql`${whatsappSessions.needsStaff}`)
          .orderBy(desc(whatsappSessions.updatedAt))
          .limit(10)
      : [];

    // Instagram customers who asked for a person (v54) — same treatment.
    const instagramHelpRows = canOrders
      ? await db
          .select({
            id: instagramSessions.id,
            igSid: instagramSessions.igSid,
            phone: instagramSessions.phone,
            updatedAt: instagramSessions.updatedAt,
          })
          .from(instagramSessions)
          .where(sql`${instagramSessions.needsStaff}`)
          .orderBy(desc(instagramSessions.updatedAt))
          .limit(10)
      : [];

    return {
      now: new Date().toISOString(),
      orders: orderRows.map((r) => {
        const own = lines.filter((l) => l.orderId === r.id);
        return {
          orderId: r.id,
          orderNo: r.orderNo,
          status: r.status,
          label: r.label,
          source: r.source,
          totalKobo: r.totalKobo,
          staffId: r.staffId,
          staffName: r.staffName ?? null,
          createdAt: r.createdAt.toISOString(),
          itemCount: own.reduce((n, l) => n + l.quantity, 0),
          itemsPreview: own.slice(0, 2).map((l) => l.itemName),
        };
      }),
      pendingExpenses: pendingRows.map((r) => ({
        expenseId: r.id,
        note: r.note,
        category: r.category,
        amountKobo: r.amountKobo,
        staffName: r.staffName ?? null,
        expenseAt: r.expenseAt.toISOString(),
      })),
      lowStock: lowStockRows.map((r) => ({
        itemId: r.id,
        name: r.name,
        unit: r.unit,
        quantityMilli: r.quantityMilli,
        lowStockAtMilli: r.lowStockAtMilli ?? 0,
      })),
      whatsappHelp: whatsappHelpRows.map((r) => ({
        sessionId: r.id,
        phone: r.phone,
        updatedAt: r.updatedAt.toISOString(),
      })),
      instagramHelp: instagramHelpRows.map((r) => ({
        sessionId: r.id,
        igSid: r.igSid,
        phone: r.phone,
        updatedAt: r.updatedAt.toISOString(),
      })),
    };
  }),
});
