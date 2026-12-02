// THROWAWAY (v42): apply migration 0022 — customer_otps table for phone+OTP
// sign-in on the public web shop. Run once: npx tsx db/_apply_v42.ts
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import "dotenv/config";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL missing");

const sql = readFileSync("db/migrations/0022_customer_otps.sql", "utf8")
  .split("--> statement-breakpoint")
  .map((s) => s.trim())
  .filter(Boolean);

const conn = await mysql.createConnection({ uri: url, multipleStatements: false });

for (const stmt of sql) {
  try {
    const [res] = await conn.query(stmt);
    console.log("OK:", stmt.slice(0, 70).replace(/\n/g, " "), (res as any)?.affectedRows ?? "");
  } catch (e: any) {
    if (String(e.message).includes("already exists") || String(e.message).includes("Duplicate"))
      console.log("SKIP (exists):", stmt.slice(0, 50));
    else throw e;
  }
}

const [cols] = await conn.query("SHOW COLUMNS FROM customer_otps");
console.log("customer_otps columns:", (cols as any[]).map((c) => c.Field).join(", "));

await conn.end();
console.log("DONE v42 migration");
