// Paystack integration (v43) — initialize / verify / refund plus the
// webhook HMAC check. The secret key never leaves this module: routers pass
// it in from settings and only ever receive back safe, shaped results.
//
// Dev mode: when no live secret is configured (paystackIsLive false) the
// routers short-circuit BEFORE calling anything here — these functions are
// only ever invoked with a real key, so failures are loud, never silent.

import { createHmac, timingSafeEqual } from "node:crypto";
import { log } from "./logger";

const BASE = "https://api.paystack.co";
const TIMEOUT_MS = 10_000;

export class PaystackError extends Error {
  readonly httpStatus?: number;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "PaystackError";
    this.httpStatus = httpStatus;
  }
}

async function call<T>(
  secretKey: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${secretKey}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    log.warn("paystack unreachable", { path, err: String(err) });
    throw new PaystackError("Could not reach the payment provider — try again");
  }
  const data = (await res.json().catch(() => null)) as {
    status?: boolean;
    message?: string;
  } | null;
  if (!res.ok || data?.status !== true) {
    log.warn("paystack call failed", { path, httpStatus: res.status, message: data?.message });
    throw new PaystackError(
      data?.message || "The payment provider rejected the request",
      res.status,
    );
  }
  return data as T;
}

export interface InitializeResult {
  authorizationUrl: string;
  accessCode: string;
  reference: string;
}

/**
 * Create a Paystack transaction. Amount is kobo (Paystack's smallest unit
 * matches ours). The callback URL brings the customer back to our
 * return page, which then verifies server-to-server before fulfilling.
 */
export async function initializeTransaction(
  secretKey: string,
  args: {
    email: string;
    amountKobo: number;
    reference: string;
    callbackUrl: string;
    metadata?: Record<string, unknown>;
  },
): Promise<InitializeResult> {
  const res = await call<{
    data: { authorization_url: string; access_code: string; reference: string };
  }>(secretKey, "POST", "/transaction/initialize", {
    email: args.email,
    amount: args.amountKobo,
    reference: args.reference,
    callback_url: args.callbackUrl,
    metadata: args.metadata ?? {},
  });
  return {
    authorizationUrl: res.data.authorization_url,
    accessCode: res.data.access_code,
    reference: res.data.reference,
  };
}

export interface VerifyResult {
  /** Exact Paystack transaction status string ("success", "failed", …). */
  status: string;
  amountKobo: number;
  paidAt: string | null;
  channel: string | null;
}

/** Server-to-server verification — the ONLY thing that settles an order. */
export async function verifyTransaction(
  secretKey: string,
  reference: string,
): Promise<VerifyResult> {
  const res = await call<{
    data: {
      status: string;
      amount: number;
      paid_at: string | null;
      channel: string | null;
    };
  }>(secretKey, "GET", `/transaction/verify/${encodeURIComponent(reference)}`);
  return {
    status: res.data.status,
    amountKobo: res.data.amount,
    paidAt: res.data.paid_at,
    channel: res.data.channel,
  };
}

/** Full refund of a settled transaction. */
export async function refundTransaction(
  secretKey: string,
  reference: string,
): Promise<void> {
  await call(secretKey, "POST", "/refund", { transaction: reference });
}

/**
 * Verify the x-paystack-signature header against the RAW request body.
 * Constant-time compare; a missing/short signature just fails.
 */
export function verifyWebhookSignature(
  secretKey: string,
  rawBody: string,
  signature: string | undefined,
): boolean {
  if (!signature || !/^[a-f0-9]{128}$/i.test(signature)) return false;
  const expected = createHmac("sha512", secretKey).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(signature.toLowerCase(), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
