// THROWAWAY (v43): one-off ALTER — authorization_url was added to 0023's
// CREATE TABLE after the table was already applied to the live DB.
import mysql from "mysql2/promise";
import "dotenv/config";
const conn = await mysql.createConnection({ uri: process.env.DATABASE_URL! });
try {
  await conn.query("ALTER TABLE payment_intents ADD COLUMN authorization_url varchar(255) NULL AFTER amount_kobo");
  console.log("ALTER OK");
} catch (e: any) {
  if (String(e.message).includes("Duplicate column")) console.log("SKIP (exists)");
  else throw e;
}
const [cols] = await conn.query("SHOW COLUMNS FROM payment_intents");
console.log((cols as any[]).map((c) => c.Field).join(", "));
await conn.end();
