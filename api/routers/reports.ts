import { z } from "zod";
import { and, desc, eq, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { createRouter } from "../middleware";
import { permProcedure } from "../auth/guards";
import { getDb } from "../queries/connection";
import {
  categories,
  expenses,
  menuItems,
  payrollRuns,
  saleItems,
  salePayments,
  sales,
  stockItems,
  stockMovements,
  users,
} from "@db/schema";

const rangeInput = z.object({
  from: z.coerce.date(),
  to: z.coerce.date(),
});

/** [fromStart, toExclusive) using server-local midnights (app convention). */
export function rangeBounds(input: { from: Date; to: Date }) {
  const fromStart = new Date(input.from);
  fromStart.setHours(0, 0, 0, 0);
  const toEnd = new Date(input.to);
  toEnd.setHours(0, 0, 0, 0);
  toEnd.setDate(toEnd.getDate() + 1);
  return { fromStart, toEnd };
}

/** Completed, non-returned sales inside the range. */
export function salesInRange(fromStart: Date, toEnd: Date) {
  return and(
    eq(sales.status, "completed"),
    isNull(sales.returnedAt),
    gte(sales.soldAt, fromStart),
    lt(sales.soldAt, toEnd),
  );
}

/**
 * Sales & expense analytics. Manager+ only — every endpoint is scoped to a
 * [from, to] business-date range (inclusive both ends, server-local days).
 */
export const reportsRouter = createRouter({
  overview: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);

    const [saleRow] = await db
      .select({
        revenueKobo: sql<number>`coalesce(sum(${sales.totalKobo}), 0)`,
        salesCount: sql<number>`count(*)`,
        discountKobo: sql<number>`coalesce(sum(${sales.discountKobo}), 0)`,
      })
      .from(sales)
      .where(salesInRange(fromStart, toEnd));

    const [itemRow] = await db
      .select({ itemsSold: sql<number>`coalesce(sum(${saleItems.quantity}), 0)` })
      .from(saleItems)
      .innerJoin(sales, eq(sales.id, saleItems.saleId))
      .where(salesInRange(fromStart, toEnd));

    const [returnRow] = await db
      .select({ n: sql<number>`count(*)` })
      .from(sales)
      .where(
        and(
          sql`${sales.returnedAt} is not null`,
          gte(sales.soldAt, fromStart),
          lt(sales.soldAt, toEnd),
        ),
      );

    const [expenseRow] = await db
      .select({ expensesKobo: sql<number>`coalesce(sum(${expenses.amountKobo}), 0)` })
      .from(expenses)
      .where(
        and(
          isNull(expenses.voidedAt),
          eq(expenses.status, "approved"),
          gte(expenses.expenseAt, fromStart),
          lt(expenses.expenseAt, toEnd),
        ),
      );

    const revenueKobo = Number(saleRow?.revenueKobo ?? 0);
    const salesCount = Number(saleRow?.salesCount ?? 0);
    const expensesKobo = Number(expenseRow?.expensesKobo ?? 0);
    return {
      revenueKobo,
      salesCount,
      avgTicketKobo: salesCount > 0 ? Math.round(revenueKobo / salesCount) : 0,
      itemsSold: Number(itemRow?.itemsSold ?? 0),
      discountKobo: Number(saleRow?.discountKobo ?? 0),
      returnsCount: Number(returnRow?.n ?? 0),
      expensesKobo,
      netKobo: revenueKobo - expensesKobo,
    };
  }),

  daily: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const day = sql<string>`date_format(${sales.soldAt}, '%Y-%m-%d')`.as("day");
    const rows = await db
      .select({
        day,
        revenueKobo: sql<number>`coalesce(sum(${sales.totalKobo}), 0)`,
        salesCount: sql<number>`count(*)`,
      })
      .from(sales)
      .where(salesInRange(fromStart, toEnd))
      .groupBy(sql`day`)
      .orderBy(sql`day`);
    return {
      days: rows.map((r) => ({
        date: String(r.day),
        revenueKobo: Number(r.revenueKobo),
        salesCount: Number(r.salesCount),
      })),
    };
  }),

  topItems: permProcedure("reports", "view")
    .input(rangeInput.extend({ limit: z.number().int().min(1).max(50).default(10) }))
    .query(async ({ input }) => {
      const db = getDb();
      const { fromStart, toEnd } = rangeBounds(input);
      const rows = await db
        .select({
          itemName: saleItems.itemName,
          quantity: sql<number>`coalesce(sum(${saleItems.quantity}), 0)`,
          revenueKobo: sql<number>`coalesce(sum(${saleItems.lineTotalKobo}), 0)`,
        })
        .from(saleItems)
        .innerJoin(sales, eq(sales.id, saleItems.saleId))
        .where(salesInRange(fromStart, toEnd))
        .groupBy(saleItems.itemName)
        .orderBy(desc(sql`sum(${saleItems.lineTotalKobo})`))
        .limit(input.limit);
      return {
        items: rows.map((r) => ({
          itemName: r.itemName,
          quantity: Number(r.quantity),
          revenueKobo: Number(r.revenueKobo),
        })),
      };
    }),

  paymentMethods: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const rows = await db
      .select({
        method: salePayments.method,
        totalKobo: sql<number>`coalesce(sum(${salePayments.amountKobo}), 0)`,
        payments: sql<number>`count(*)`,
      })
      .from(salePayments)
      .innerJoin(sales, eq(sales.id, salePayments.saleId))
      .where(salesInRange(fromStart, toEnd))
      .groupBy(salePayments.method)
      .orderBy(desc(sql`sum(${salePayments.amountKobo})`));
    return {
      methods: rows.map((r) => ({
        method: r.method,
        totalKobo: Number(r.totalKobo),
        payments: Number(r.payments),
      })),
    };
  }),

  categories: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const rows = await db
      .select({
        categoryName: categories.name,
        revenueKobo: sql<number>`coalesce(sum(${saleItems.lineTotalKobo}), 0)`,
        quantity: sql<number>`coalesce(sum(${saleItems.quantity}), 0)`,
      })
      .from(saleItems)
      .innerJoin(sales, eq(sales.id, saleItems.saleId))
      .innerJoin(menuItems, eq(menuItems.id, saleItems.itemId))
      .innerJoin(categories, eq(categories.id, menuItems.categoryId))
      .where(salesInRange(fromStart, toEnd))
      .groupBy(categories.name)
      .orderBy(desc(sql`sum(${saleItems.lineTotalKobo})`));
    return {
      categories: rows.map((r) => ({
        categoryName: r.categoryName,
        revenueKobo: Number(r.revenueKobo),
        quantity: Number(r.quantity),
      })),
    };
  }),

  staff: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const rows = await db
      .select({
        staffName: users.name,
        staffCode: users.staffCode,
        salesCount: sql<number>`count(*)`,
        revenueKobo: sql<number>`coalesce(sum(${sales.totalKobo}), 0)`,
      })
      .from(sales)
      .innerJoin(users, eq(users.id, sales.staffId))
      .where(salesInRange(fromStart, toEnd))
      .groupBy(users.id, users.name, users.staffCode)
      .orderBy(desc(sql`sum(${sales.totalKobo})`));
    return {
      staff: rows.map((r) => ({
        staffName: r.staffName,
        staffCode: r.staffCode,
        salesCount: Number(r.salesCount),
        revenueKobo: Number(r.revenueKobo),
      })),
    };
  }),

  hours: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const hour = sql<number>`hour(${sales.soldAt})`.as("hour");
    const rows = await db
      .select({
        hour,
        salesCount: sql<number>`count(*)`,
        revenueKobo: sql<number>`coalesce(sum(${sales.totalKobo}), 0)`,
      })
      .from(sales)
      .where(salesInRange(fromStart, toEnd))
      .groupBy(sql`hour`)
      .orderBy(sql`hour`);
    return {
      hours: rows.map((r) => ({
        hour: Number(r.hour),
        salesCount: Number(r.salesCount),
        revenueKobo: Number(r.revenueKobo),
      })),
    };
  }),

  expenseCategories: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const rows = await db
      .select({
        category: expenses.category,
        totalKobo: sql<number>`coalesce(sum(${expenses.amountKobo}), 0)`,
        count: sql<number>`count(*)`,
      })
      .from(expenses)
      .where(
        and(
          isNull(expenses.voidedAt),
          eq(expenses.status, "approved"),
          gte(expenses.expenseAt, fromStart),
          lt(expenses.expenseAt, toEnd),
        ),
      )
      .groupBy(expenses.category)
      .orderBy(desc(sql`sum(${expenses.amountKobo})`));
    return {
      categories: rows.map((r) => ({
        category: r.category,
        totalKobo: Number(r.totalKobo),
        count: Number(r.count),
      })),
    };
  }),

  /**
   * COGS — cost of the stock the kitchen actually consumed (usage) plus what
   * was lost (waste), valued at each movement's unit-cost SNAPSHOT. Without
   * recipes, consumption is the honest COGS proxy: food used = food sold.
   */
  cogs: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const inRange = and(
      gte(stockMovements.createdAt, fromStart),
      lt(stockMovements.createdAt, toEnd),
    );
    const rows = await db
      .select({
        itemId: stockItems.id,
        itemName: stockItems.name,
        unit: stockItems.unit,
        usageMilli: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'usage' THEN -${stockMovements.deltaMilli} ELSE 0 END), 0)`,
        wasteMilli: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'waste' THEN -${stockMovements.deltaMilli} ELSE 0 END), 0)`,
        usageCostKobo: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'usage' THEN -${stockMovements.deltaMilli} * coalesce(${stockMovements.unitCostKobo}, 0) / 1000 ELSE 0 END), 0)`,
        wasteCostKobo: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'waste' THEN -${stockMovements.deltaMilli} * coalesce(${stockMovements.unitCostKobo}, 0) / 1000 ELSE 0 END), 0)`,
        unpricedMilli: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} IN ('usage','waste') AND ${stockMovements.unitCostKobo} IS NULL THEN -${stockMovements.deltaMilli} ELSE 0 END), 0)`,
      })
      .from(stockMovements)
      .innerJoin(stockItems, eq(stockItems.id, stockMovements.itemId))
      .where(and(inRange, sql`${stockMovements.type} IN ('usage','waste')`))
      .groupBy(stockItems.id, stockItems.name, stockItems.unit)
      .orderBy(
        desc(sql`coalesce(sum(CASE WHEN ${stockMovements.type} IN ('usage','waste') THEN -${stockMovements.deltaMilli} * coalesce(${stockMovements.unitCostKobo}, 0) / 1000 ELSE 0 END), 0)`),
        desc(stockItems.name),
      );
    const items = rows.map((r) => ({
      itemId: r.itemId,
      itemName: r.itemName,
      unit: r.unit,
      usageMilli: Number(r.usageMilli),
      wasteMilli: Number(r.wasteMilli),
      usageCostKobo: Math.round(Number(r.usageCostKobo)),
      wasteCostKobo: Math.round(Number(r.wasteCostKobo)),
      unpricedMilli: Number(r.unpricedMilli),
    }));
    return {
      items,
      usageCostKobo: items.reduce((s, r) => s + r.usageCostKobo, 0),
      wasteCostKobo: items.reduce((s, r) => s + r.wasteCostKobo, 0),
      cogsKobo: items.reduce((s, r) => s + r.usageCostKobo + r.wasteCostKobo, 0),
    };
  }),

  /**
   * Profit & loss for the range: net sales − COGS − waste − expenses −
   * payroll (paid runs whose paidAt falls in the range).
   */
  profitAndLoss: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);

    const [[saleRow], [returnRow], expenseRows, [payrollRow], [cogsRow]] = await Promise.all([
      db
        .select({
          revenueKobo: sql<number>`coalesce(sum(${sales.totalKobo}), 0)`,
          salesCount: sql<number>`count(*)`,
        })
        .from(sales)
        .where(salesInRange(fromStart, toEnd)),
      db
        .select({ returnsKobo: sql<number>`coalesce(sum(${sales.totalKobo}), 0)`, n: sql<number>`count(*)` })
        .from(sales)
        .where(
          and(
            isNotNull(sales.returnedAt),
            gte(sales.soldAt, fromStart),
            lt(sales.soldAt, toEnd),
          ),
        ),
      db
        .select({
          category: expenses.category,
          totalKobo: sql<number>`coalesce(sum(${expenses.amountKobo}), 0)`,
          count: sql<number>`count(*)`,
        })
        .from(expenses)
        .where(
          and(
            isNull(expenses.voidedAt),
            eq(expenses.status, "approved"),
            gte(expenses.expenseAt, fromStart),
            lt(expenses.expenseAt, toEnd),
          ),
        )
        .groupBy(expenses.category)
        .orderBy(desc(sql`sum(${expenses.amountKobo})`)),
      db
        .select({ payrollKobo: sql<number>`coalesce(sum(${payrollRuns.totalKobo}), 0)`, runs: sql<number>`count(*)` })
        .from(payrollRuns)
        .where(
          and(
            eq(payrollRuns.status, "paid"),
            gte(payrollRuns.paidAt, fromStart),
            lt(payrollRuns.paidAt, toEnd),
          ),
        ),
      db
        .select({
          usageCostKobo: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'usage' THEN -${stockMovements.deltaMilli} * coalesce(${stockMovements.unitCostKobo}, 0) / 1000 ELSE 0 END), 0)`,
          wasteCostKobo: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'waste' THEN -${stockMovements.deltaMilli} * coalesce(${stockMovements.unitCostKobo}, 0) / 1000 ELSE 0 END), 0)`,
        })
        .from(stockMovements)
        .where(
          and(
            gte(stockMovements.createdAt, fromStart),
            lt(stockMovements.createdAt, toEnd),
            sql`${stockMovements.type} IN ('usage','waste')`,
          ),
        ),
    ]);

    const revenueKobo = Number(saleRow?.revenueKobo ?? 0);
    const salesCount = Number(saleRow?.salesCount ?? 0);
    const returnsKobo = Number(returnRow?.returnsKobo ?? 0);
    const cogsKobo = Math.round(Number(cogsRow?.usageCostKobo ?? 0));
    const wasteKobo = Math.round(Number(cogsRow?.wasteCostKobo ?? 0));
    const expenseCategories = expenseRows.map((r) => ({
      category: r.category,
      totalKobo: Number(r.totalKobo),
      count: Number(r.count),
    }));
    const expensesKobo = expenseCategories.reduce((s, r) => s + r.totalKobo, 0);
    const payrollKobo = Number(payrollRow?.payrollKobo ?? 0);
    const grossProfitKobo = revenueKobo - cogsKobo;
    const netProfitKobo = grossProfitKobo - wasteKobo - expensesKobo - payrollKobo;
    return {
      revenueKobo,
      salesCount,
      returnsKobo,
      returnsCount: Number(returnRow?.n ?? 0),
      cogsKobo,
      grossProfitKobo,
      grossMarginPct: revenueKobo > 0 ? Math.round((grossProfitKobo / revenueKobo) * 1000) / 10 : 0,
      wasteKobo,
      expenseCategories,
      expensesKobo,
      payrollKobo,
      payrollRuns: Number(payrollRow?.runs ?? 0),
      netProfitKobo,
      netMarginPct: revenueKobo > 0 ? Math.round((netProfitKobo / revenueKobo) * 1000) / 10 : 0,
    };
  }),

  /** Current stock on hand valued at each item's last known unit cost. */
  stockValuation: permProcedure("reports", "view").query(async () => {
    const db = getDb();
    const rows = await db
      .select({
        id: stockItems.id,
        name: stockItems.name,
        unit: stockItems.unit,
        quantityMilli: stockItems.quantityMilli,
        costPerUnitKobo: stockItems.costPerUnitKobo,
      })
      .from(stockItems)
      .where(eq(stockItems.active, true))
      .orderBy(stockItems.name);
    const items = rows.map((r) => ({
      ...r,
      valueKobo:
        r.costPerUnitKobo !== null && r.quantityMilli > 0
          ? Math.round((r.quantityMilli * r.costPerUnitKobo) / 1000)
          : 0,
    }));
    return {
      items,
      totalValueKobo: items.reduce((s, r) => s + r.valueKobo, 0),
      unpricedCount: items.filter((r) => r.costPerUnitKobo === null && r.quantityMilli > 0).length,
    };
  }),
});
