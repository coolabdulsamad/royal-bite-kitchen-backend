// THROWAWAY (v40): apply migration 0021 — orders.source enum gains 'web' and
// 'whatsapp' channels. Run once: npx tsx db/_apply_v40.ts
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import "dotenv/config";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL missing");

const sql = readFileSync("db/migrations/0021_ordering_channels.sql", "utf8")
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

const [cols] = await conn.query("SHOW COLUMNS FROM orders LIKE 'source'");
console.log("orders.source type:", (cols as any[])[0]?.Type);

await conn.end();
console.log("DONE v40 migration");
