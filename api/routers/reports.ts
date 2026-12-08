import { z } from "zod";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lt, sql } from "drizzle-orm";
import { createRouter } from "../middleware";
import { permProcedure } from "../auth/guards";
import { getDb } from "../queries/connection";
import {
  accountTransactions,
  accounts,
  categories,
  customers,
  expenses,
  menuItems,
  orders,
  payrollItems,
  payrollRuns,
  saleItems,
  salePayments,
  sales,
  settlementInvoices,
  stockItems,
  stockMovements,
  users,
} from "@db/schema";

const rangeInput = z.object({
  from: z.coerce.date(),
  to: z.coerce.date(),
});

/** Shared Reports Center filters: who took the sale / how it was paid. */
const salesFilterInput = rangeInput.extend({
  staffId: z.number().int().positive().nullish(),
  method: z.enum(["cash", "bank_pos", "transfer"]).nullish(),
  /** Order channel: pos / glovo / chowdeck / web / whatsapp / instagram. */
  channel: z.enum(["pos", "glovo", "chowdeck", "web", "whatsapp", "instagram"]).nullish(),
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
 * salesInRange + optional narrowing by the staff member who took the sale
 * and/or a payment method used on it (EXISTS on sale_payments).
 */
function salesFiltered(
  fromStart: Date,
  toEnd: Date,
  staffId?: number | null,
  method?: "cash" | "bank_pos" | "transfer" | null,
  channel?: "pos" | "glovo" | "chowdeck" | "web" | "whatsapp" | "instagram" | null,
) {
  const conds = [salesInRange(fromStart, toEnd)];
  if (staffId) conds.push(eq(sales.staffId, staffId));
  if (method) {
    conds.push(
      sql`exists (select 1 from sale_payments sp where sp.sale_id = ${sales.id} and sp.method = ${method})`,
    );
  }
  if (channel) {
    conds.push(
      sql`exists (select 1 from orders o where o.sale_id = ${sales.id} and o.source = ${channel})`,
    );
  }
  return and(...conds);
}

/**
 * Sales & expense analytics. Manager+ only — every endpoint is scoped to a
 * [from, to] business-date range (inclusive both ends, server-local days).
 */
export const reportsRouter = createRouter({
  overview: permProcedure("reports", "view").input(salesFilterInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const filtered = salesFiltered(fromStart, toEnd, input.staffId, input.method, input.channel);

    const [saleRow] = await db
      .select({
        revenueKobo: sql<number>`coalesce(sum(${sales.totalKobo}), 0)`,
        salesCount: sql<number>`count(*)`,
        discountKobo: sql<number>`coalesce(sum(${sales.discountKobo}), 0)`,
      })
      .from(sales)
      .where(filtered);

    const [itemRow] = await db
      .select({ itemsSold: sql<number>`coalesce(sum(${saleItems.quantity}), 0)` })
      .from(saleItems)
      .innerJoin(sales, eq(sales.id, saleItems.saleId))
      .where(filtered);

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

  daily: permProcedure("reports", "view").input(salesFilterInput).query(async ({ input }) => {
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
      .where(salesFiltered(fromStart, toEnd, input.staffId, input.method, input.channel))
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
    .input(salesFilterInput.extend({ limit: z.number().int().min(1).max(50).default(10) }))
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
        .where(salesFiltered(fromStart, toEnd, input.staffId, input.method, input.channel))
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

  paymentMethods: permProcedure("reports", "view").input(salesFilterInput).query(async ({ input }) => {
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
      .where(salesFiltered(fromStart, toEnd, input.staffId, null, input.channel))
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

  categories: permProcedure("reports", "view").input(salesFilterInput).query(async ({ input }) => {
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
      .where(salesFiltered(fromStart, toEnd, input.staffId, input.method, input.channel))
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

  staff: permProcedure("reports", "view").input(salesFilterInput).query(async ({ input }) => {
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
      .where(salesFiltered(fromStart, toEnd, input.staffId, input.method, input.channel))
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

  hours: permProcedure("reports", "view").input(salesFilterInput).query(async ({ input }) => {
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
      .where(salesFiltered(fromStart, toEnd, input.staffId, input.method, input.channel))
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

  /** Active staff list for the Reports Center staff filter (id + name + code). */
  staffList: permProcedure("reports", "view").query(async () => {
    const db = getDb();
    const rows = await db
      .select({ id: users.id, name: users.name, staffCode: users.staffCode, role: users.role })
      .from(users)
      .where(eq(users.active, true))
      .orderBy(users.name);
    return { staff: rows };
  }),

  /**
   * Full stock-movement ledger for the range — every restock / usage / waste /
   * adjustment with its unit-cost snapshot, filterable by item, type, staff
   * and free-text item name.
   */
  stockMovements: permProcedure("reports", "view")
    .input(
      rangeInput.extend({
        itemId: z.number().int().positive().nullish(),
        type: z.enum(["restock", "usage", "waste", "adjustment"]).nullish(),
        staffId: z.number().int().positive().nullish(),
        q: z.string().trim().max(80).nullish(),
        limit: z.number().int().min(10).max(1000).default(300),
      }),
    )
    .query(async ({ input }) => {
      const db = getDb();
      const { fromStart, toEnd } = rangeBounds(input);
      const conds = [
        gte(stockMovements.createdAt, fromStart),
        lt(stockMovements.createdAt, toEnd),
      ];
      if (input.itemId) conds.push(eq(stockMovements.itemId, input.itemId));
      if (input.type) conds.push(eq(stockMovements.type, input.type));
      if (input.staffId) conds.push(eq(stockMovements.staffId, input.staffId));
      const term = (input.q ?? "").replace(/[%_]/g, "");
      if (term) conds.push(like(stockItems.name, `%${term}%`));
      const where = and(...conds);

      const [rows, totalsRows] = await Promise.all([
        db
          .select({
            id: stockMovements.id,
            createdAt: stockMovements.createdAt,
            itemId: stockItems.id,
            itemName: stockItems.name,
            unit: stockItems.unit,
            type: stockMovements.type,
            deltaMilli: stockMovements.deltaMilli,
            balanceAfterMilli: stockMovements.balanceAfterMilli,
            unitCostKobo: stockMovements.unitCostKobo,
            totalCostKobo: stockMovements.totalCostKobo,
            note: stockMovements.note,
            staffName: users.name,
          })
          .from(stockMovements)
          .innerJoin(stockItems, eq(stockItems.id, stockMovements.itemId))
          .leftJoin(users, eq(users.id, stockMovements.staffId))
          .where(where)
          .orderBy(desc(stockMovements.createdAt), desc(stockMovements.id))
          .limit(input.limit),
        db
          .select({
            count: sql<number>`count(*)`,
            restockMilli: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'restock' THEN ${stockMovements.deltaMilli} ELSE 0 END), 0)`,
            usageMilli: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'usage' THEN -${stockMovements.deltaMilli} ELSE 0 END), 0)`,
            wasteMilli: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'waste' THEN -${stockMovements.deltaMilli} ELSE 0 END), 0)`,
            restockSpendKobo: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'restock' THEN ${stockMovements.totalCostKobo} ELSE 0 END), 0)`,
            usageCostKobo: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'usage' THEN -${stockMovements.deltaMilli} * coalesce(${stockMovements.unitCostKobo}, 0) / 1000 ELSE 0 END), 0)`,
            wasteCostKobo: sql<number>`coalesce(sum(CASE WHEN ${stockMovements.type} = 'waste' THEN -${stockMovements.deltaMilli} * coalesce(${stockMovements.unitCostKobo}, 0) / 1000 ELSE 0 END), 0)`,
          })
          .from(stockMovements)
          .innerJoin(stockItems, eq(stockItems.id, stockMovements.itemId))
          .where(where),
      ]);
      const t = totalsRows[0];
      return {
        rows: rows.map((r) => ({
          ...r,
          createdAt: r.createdAt.toISOString(),
          staffName: r.staffName ?? null,
        })),
        truncated: Number(t?.count ?? 0) > rows.length,
        totals: {
          count: Number(t?.count ?? 0),
          restockMilli: Number(t?.restockMilli ?? 0),
          usageMilli: Number(t?.usageMilli ?? 0),
          wasteMilli: Number(t?.wasteMilli ?? 0),
          restockSpendKobo: Number(t?.restockSpendKobo ?? 0),
          usageCostKobo: Math.round(Number(t?.usageCostKobo ?? 0)),
          wasteCostKobo: Math.round(Number(t?.wasteCostKobo ?? 0)),
        },
      };
    }),

  /**
   * Cash flow — money in and out of every account in the range, broken down
   * by account and by ledger kind (sales, expenses, payroll, transfers, …).
   */
  cashFlow: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const inRange = and(
      gte(accountTransactions.createdAt, fromStart),
      lt(accountTransactions.createdAt, toEnd),
    );

    const IN_EXPR = sql`CASE WHEN ${accountTransactions.direction} = 'in' THEN ${accountTransactions.amountKobo} ELSE 0 END`;
    const OUT_EXPR = sql`CASE WHEN ${accountTransactions.direction} = 'out' THEN ${accountTransactions.amountKobo} ELSE 0 END`;

    const [accountRows, kindRows] = await Promise.all([
      db
        .select({
          accountId: accounts.id,
          code: accounts.code,
          name: accounts.name,
          inKobo: sql<number>`coalesce(sum(${IN_EXPR}), 0)`,
          outKobo: sql<number>`coalesce(sum(${OUT_EXPR}), 0)`,
        })
        .from(accountTransactions)
        .innerJoin(accounts, eq(accounts.id, accountTransactions.accountId))
        .where(inRange)
        .groupBy(accounts.id, accounts.code, accounts.name)
        .orderBy(accounts.code),
      db
        .select({
          kind: accountTransactions.kind,
          inKobo: sql<number>`coalesce(sum(${IN_EXPR}), 0)`,
          outKobo: sql<number>`coalesce(sum(${OUT_EXPR}), 0)`,
        })
        .from(accountTransactions)
        .where(inRange)
        .groupBy(accountTransactions.kind)
        .orderBy(desc(sql`sum(${OUT_EXPR})`), desc(sql`sum(${IN_EXPR})`)),
    ]);

    const accountsOut = accountRows.map((r) => ({
      accountId: r.accountId,
      code: r.code,
      name: r.name,
      inKobo: Number(r.inKobo),
      outKobo: Number(r.outKobo),
      netKobo: Number(r.inKobo) - Number(r.outKobo),
    }));
    const kindsOut = kindRows.map((r) => ({
      kind: r.kind,
      inKobo: Number(r.inKobo),
      outKobo: Number(r.outKobo),
    }));
    return {
      accounts: accountsOut,
      kinds: kindsOut,
      totalInKobo: accountsOut.reduce((s, a) => s + a.inKobo, 0),
      totalOutKobo: accountsOut.reduce((s, a) => s + a.outKobo, 0),
      netKobo: accountsOut.reduce((s, a) => s + a.netKobo, 0),
    };
  }),

  /** Payroll runs paid in the range (by paidAt), with per-run staff counts. */
  payrollSummary: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const rows = await db
      .select({
        id: payrollRuns.id,
        period: payrollRuns.period,
        totalKobo: payrollRuns.totalKobo,
        paidAt: payrollRuns.paidAt,
        accountName: accounts.name,
        staffCount: sql<number>`count(${payrollItems.id})`,
        baseKobo: sql<number>`coalesce(sum(${payrollItems.baseKobo}), 0)`,
        bonusKobo: sql<number>`coalesce(sum(${payrollItems.bonusKobo}), 0)`,
        deductionKobo: sql<number>`coalesce(sum(${payrollItems.deductionKobo}), 0)`,
      })
      .from(payrollRuns)
      .leftJoin(accounts, eq(accounts.id, payrollRuns.accountId))
      .leftJoin(payrollItems, eq(payrollItems.runId, payrollRuns.id))
      .where(
        and(
          eq(payrollRuns.status, "paid"),
          gte(payrollRuns.paidAt, fromStart),
          lt(payrollRuns.paidAt, toEnd),
        ),
      )
      .groupBy(payrollRuns.id, payrollRuns.period, payrollRuns.totalKobo, payrollRuns.paidAt, accounts.name)
      .orderBy(desc(payrollRuns.paidAt));
    const runs = rows.map((r) => ({
      id: r.id,
      period: r.period,
      totalKobo: r.totalKobo,
      paidAt: r.paidAt ? r.paidAt.toISOString() : null,
      accountName: r.accountName ?? null,
      staffCount: Number(r.staffCount),
      baseKobo: Number(r.baseKobo),
      bonusKobo: Number(r.bonusKobo),
      deductionKobo: Number(r.deductionKobo),
    }));
    return {
      runs,
      totalKobo: runs.reduce((s, r) => s + r.totalKobo, 0),
      runCount: runs.length,
      staffPaid: runs.reduce((s, r) => s + r.staffCount, 0),
    };
  }),

  /** Customers with outstanding credit balances (goods taken, not yet paid). */
  customerDebtors: permProcedure("reports", "view").query(async () => {
    const db = getDb();
    const rows = await db
      .select({
        id: customers.id,
        name: customers.name,
        phone: customers.phone,
        creditBalanceKobo: customers.creditBalanceKobo,
      })
      .from(customers)
      .where(and(eq(customers.active, true), gt(customers.creditBalanceKobo, 0)))
      .orderBy(desc(customers.creditBalanceKobo), customers.name);
    return {
      debtors: rows,
      totalKobo: rows.reduce((s, r) => s + r.creditBalanceKobo, 0),
      count: rows.length,
    };
  }),

  /**
   * Own-delivery analytics (v45 / Phase 6): web/WhatsApp delivery orders by
   * zone, status and rider. Order fees are quoted at placement time; the
   * recognised fee column only counts completed sales in the range so it
   * reconciles with the revenue reports.
   */
  deliverySummary: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const ownDelivery = and(
      inArray(orders.source, ["web", "whatsapp", "instagram"]),
      eq(orders.fulfillment, "delivery"),
      gte(orders.createdAt, fromStart),
      lt(orders.createdAt, toEnd),
    );
    const liveDelivery = and(ownDelivery, sql`${orders.status} <> 'cancelled'`);

    const [totals] = await db
      .select({
        orderCount: sql<number>`count(*)`,
        feesKobo: sql<number>`coalesce(sum(${orders.deliveryFeeKobo}), 0)`,
        deliveredCount: sql<number>`coalesce(sum(CASE WHEN ${orders.status} IN ('delivered','completed') THEN 1 ELSE 0 END), 0)`,
        cancelledCount: sql<number>`coalesce(sum(CASE WHEN ${orders.status} = 'cancelled' THEN 1 ELSE 0 END), 0)`,
      })
      .from(orders)
      .where(ownDelivery);

    const zones = await db
      .select({
        zoneName: sql<string>`coalesce(${orders.deliveryZone}, 'Other areas')`,
        orderCount: sql<number>`count(*)`,
        feesKobo: sql<number>`coalesce(sum(${orders.deliveryFeeKobo}), 0)`,
        deliveredCount: sql<number>`coalesce(sum(CASE WHEN ${orders.status} IN ('delivered','completed') THEN 1 ELSE 0 END), 0)`,
      })
      .from(orders)
      .where(liveDelivery)
      // Group by the raw column: NULL becomes the "Other areas" label via the
      // coalesce in the SELECT — and only_full_group_by accepts it because the
      // label is a plain function of the grouped column.
      .groupBy(orders.deliveryZone)
      .orderBy(desc(sql`sum(${orders.deliveryFeeKobo})`), orders.deliveryZone);

    const byStatus = await db
      .select({
        status: orders.status,
        count: sql<number>`count(*)`,
      })
      .from(orders)
      .where(ownDelivery)
      .groupBy(orders.status)
      .orderBy(orders.status);

    const riders = await db
      .select({
        riderId: orders.riderId,
        riderName: sql<string | null>`(select ru.name from users ru where ru.id = ${orders.riderId} limit 1)`,
        orderCount: sql<number>`count(*)`,
        deliveredCount: sql<number>`coalesce(sum(CASE WHEN ${orders.status} IN ('delivered','completed') THEN 1 ELSE 0 END), 0)`,
        feesKobo: sql<number>`coalesce(sum(${orders.deliveryFeeKobo}), 0)`,
      })
      .from(orders)
      .where(and(liveDelivery, sql`${orders.riderId} is not null`))
      .groupBy(orders.riderId)
      .orderBy(desc(sql`count(*)`));

    // Recognised delivery-fee revenue: completed sales in the same range.
    // This is the number that ties to Sales / P&L — order fees above are the
    // operational pipeline (includes tickets not yet paid).
    const [recognised] = await db
      .select({ feesKobo: sql<number>`coalesce(sum(${sales.deliveryFeeKobo}), 0)` })
      .from(sales)
      .where(and(salesInRange(fromStart, toEnd), gt(sales.deliveryFeeKobo, 0)));

    return {
      orderCount: Number(totals?.orderCount ?? 0),
      cancelledCount: Number(totals?.cancelledCount ?? 0),
      deliveredCount: Number(totals?.deliveredCount ?? 0),
      feesKobo: Number(totals?.feesKobo ?? 0),
      recognisedFeesKobo: Number(recognised?.feesKobo ?? 0),
      zones: zones.map((z) => ({
        zoneName: String(z.zoneName),
        orderCount: Number(z.orderCount),
        deliveredCount: Number(z.deliveredCount),
        feesKobo: Number(z.feesKobo),
      })),
      byStatus: byStatus.map((s) => ({ status: s.status, count: Number(s.count) })),
      riders: riders.map((r) => ({
        riderId: r.riderId,
        riderName: r.riderName ?? "Unknown rider",
        orderCount: Number(r.orderCount),
        deliveredCount: Number(r.deliveredCount),
        feesKobo: Number(r.feesKobo),
      })),
    };
  }),

  /** Delivery-partner settlement invoices in the range, grouped per partner. */
  partnerSettlements: permProcedure("reports", "view").input(rangeInput).query(async ({ input }) => {
    const db = getDb();
    const { fromStart, toEnd } = rangeBounds(input);
    const rows = await db
      .select({
        partnerName: settlementInvoices.partnerName,
        provider: settlementInvoices.provider,
        invoices: sql<number>`count(*)`,
        orderCount: sql<number>`coalesce(sum(${settlementInvoices.orderCount}), 0)`,
        grossKobo: sql<number>`coalesce(sum(${settlementInvoices.grossKobo}), 0)`,
        commissionKobo: sql<number>`coalesce(sum(${settlementInvoices.commissionKobo}), 0)`,
        netKobo: sql<number>`coalesce(sum(${settlementInvoices.netKobo}), 0)`,
        openCount: sql<number>`coalesce(sum(CASE WHEN ${settlementInvoices.status} = 'open' THEN 1 ELSE 0 END), 0)`,
        outstandingKobo: sql<number>`coalesce(sum(CASE WHEN ${settlementInvoices.status} = 'open' THEN ${settlementInvoices.netKobo} ELSE 0 END), 0)`,
        paidCount: sql<number>`coalesce(sum(CASE WHEN ${settlementInvoices.status} = 'paid' THEN 1 ELSE 0 END), 0)`,
        cancelledCount: sql<number>`coalesce(sum(CASE WHEN ${settlementInvoices.status} = 'cancelled' THEN 1 ELSE 0 END), 0)`,
      })
      .from(settlementInvoices)
      .where(
        and(
          gte(settlementInvoices.createdAt, fromStart),
          lt(settlementInvoices.createdAt, toEnd),
        ),
      )
      .groupBy(settlementInvoices.partnerName, settlementInvoices.provider)
      .orderBy(desc(sql`sum(${settlementInvoices.grossKobo})`));
    const partners = rows.map((r) => ({
      partnerName: r.partnerName,
      provider: r.provider,
      invoices: Number(r.invoices),
      orderCount: Number(r.orderCount),
      grossKobo: Number(r.grossKobo),
      commissionKobo: Number(r.commissionKobo),
      netKobo: Number(r.netKobo),
      openCount: Number(r.openCount),
      outstandingKobo: Number(r.outstandingKobo),
      paidCount: Number(r.paidCount),
      cancelledCount: Number(r.cancelledCount),
    }));
    return {
      partners,
      totals: {
        invoices: partners.reduce((s, p) => s + p.invoices, 0),
        grossKobo: partners.reduce((s, p) => s + p.grossKobo, 0),
        commissionKobo: partners.reduce((s, p) => s + p.commissionKobo, 0),
        netKobo: partners.reduce((s, p) => s + p.netKobo, 0),
        outstandingKobo: partners.reduce((s, p) => s + p.outstandingKobo, 0),
      },
    };
  }),

  /**
   * Detailed expense register for the range — filterable by category, staff
   * and note text, with approved/pending totals.
   */
  expenseDetail: permProcedure("reports", "view")
    .input(
      rangeInput.extend({
        category: z
          .enum(["supplies", "utilities", "wages", "rent", "transport", "equipment", "other"])
          .nullish(),
        staffId: z.number().int().positive().nullish(),
        q: z.string().trim().max(80).nullish(),
        limit: z.number().int().min(10).max(1000).default(300),
      }),
    )
    .query(async ({ input }) => {
      const db = getDb();
      const { fromStart, toEnd } = rangeBounds(input);
      const conds = [gte(expenses.expenseAt, fromStart), lt(expenses.expenseAt, toEnd)];
      if (input.category) conds.push(eq(expenses.category, input.category));
      if (input.staffId) conds.push(eq(expenses.staffId, input.staffId));
      const term = (input.q ?? "").replace(/[%_]/g, "");
      if (term) conds.push(like(expenses.note, `%${term}%`));
      const where = and(...conds);

      const [rows, totalsRows] = await Promise.all([
        db
          .select({
            id: expenses.id,
            expenseAt: expenses.expenseAt,
            category: expenses.category,
            amountKobo: expenses.amountKobo,
            note: expenses.note,
            method: expenses.method,
            status: expenses.status,
            voided: sql<boolean>`${expenses.voidedAt} is not null`,
            staffName: users.name,
          })
          .from(expenses)
          .leftJoin(users, eq(users.id, expenses.staffId))
          .where(where)
          .orderBy(desc(expenses.expenseAt), desc(expenses.id))
          .limit(input.limit),
        db
          .select({
            count: sql<number>`count(*)`,
            approvedKobo: sql<number>`coalesce(sum(CASE WHEN ${expenses.status} = 'approved' AND ${expenses.voidedAt} IS NULL THEN ${expenses.amountKobo} ELSE 0 END), 0)`,
            pendingKobo: sql<number>`coalesce(sum(CASE WHEN ${expenses.status} = 'pending' AND ${expenses.voidedAt} IS NULL THEN ${expenses.amountKobo} ELSE 0 END), 0)`,
            voidedCount: sql<number>`coalesce(sum(CASE WHEN ${expenses.voidedAt} IS NOT NULL THEN 1 ELSE 0 END), 0)`,
          })
          .from(expenses)
          .where(where),
      ]);
      const t = totalsRows[0];
      return {
        rows: rows.map((r) => ({
          ...r,
          expenseAt: r.expenseAt.toISOString(),
          staffName: r.staffName ?? null,
        })),
        truncated: Number(t?.count ?? 0) > rows.length,
        totals: {
          count: Number(t?.count ?? 0),
          approvedKobo: Number(t?.approvedKobo ?? 0),
          pendingKobo: Number(t?.pendingKobo ?? 0),
          voidedCount: Number(t?.voidedCount ?? 0),
        },
      };
    }),
});
