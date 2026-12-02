// THROWAWAY (v38): apply migration 0020 — stock_movements.unit_cost_kobo
// snapshot column + backfill from the item's current cost.
// Run once: npx tsx db/_apply_v38.ts
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import "dotenv/config";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL missing");

const sql = readFileSync("db/migrations/0020_profit_cogs.sql", "utf8")
  .split("--> statement-breakpoint")
  .map((s) => s.trim())
  .filter(Boolean);

const conn = await mysql.createConnection({ uri: url, multipleStatements: false });

for (const stmt of sql) {
  try {
    const [res] = await conn.query(stmt);
    console.log("OK:", stmt.slice(0, 70).replace(/\n/g, " "), (res as any)?.affectedRows ?? "");
  } catch (e: any) {
    if (String(e.message).includes("already exists") || String(e.message).includes("Duplicate column"))
      console.log("SKIP (exists):", stmt.slice(0, 50));
    else throw e;
  }
}

const [cols] = await conn.query("SHOW COLUMNS FROM stock_movements LIKE 'unit_cost_kobo'");
console.log("stock_movements.unit_cost_kobo:", (cols as any[]).length ? "present" : "MISSING");
const [nulls] = await conn.query(
  "SELECT count(*) AS n FROM stock_movements WHERE unit_cost_kobo IS NULL",
);
console.log("rows still NULL:", (nulls as any[])[0]?.n);

await conn.end();
console.log("DONE v38 migration");
