// Netlify Function: POST /api/upi/observer
// 24/7 serverless webhook for automated UPI credit alerts from:
//   - Free Google Apps Script (Gmail bank alert watcher: scripts/gmail-upi-observer.gs)
//   - Android SMS Forwarder / MacroDroid / Tasker
//
// Security: Requires UPI_OBSERVER_SECRET via `Authorization: Bearer <secret>` or
// `X-Observer-Secret: <secret>` verified with constant-time comparison.
//
// Settlement invariant: Observer alerts move matching orders to `observed_success`
// with `settlement_state: "NOT_RECONCILED"` — never final bank settlement!

import crypto from "node:crypto";

const JSON_HEADERS = { "Content-Type": "application/json" };

const json = (statusCode, body) => ({
  statusCode,
  headers: JSON_HEADERS,
  body: JSON.stringify(body),
});

const getHeader = (headers, name) => {
  if (!headers) return "";
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return String(v || "");
  }
  return "";
};

const safeEqual = (a, b) => {
  if (!a || !b) return false;
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

// Extract 12-digit UPI UTR / Ref No and INR credit amount from raw bank SMS/email text
function parseCreditAlert(text) {
  const clean = String(text || "").replace(/\s+/g, " ");
  const looksLikeCredit = /\b(credited|received|deposited|credit alert|payment of)\b/i.test(clean);
  if (!looksLikeCredit) return { isCredit: false, amount: null, utr: null };

  // Match ₹ / Rs. / INR amounts
  let amount = null;
  const amountMatch = clean.match(/(?:rs\.?|inr|₹)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i);
  if (amountMatch) {
    const parsed = Number(amountMatch[1].replace(/,/g, ""));
    if (Number.isFinite(parsed) && parsed > 0) amount = parsed;
  }

  // Match 12-digit UPI Ref / UTR / RRN
  let utr = null;
  const refMatch = clean.match(
    /(?:utr|upi\s*ref(?:\s*no\.?)?|ref(?:\s*no\.?|\s*id)?|rrn|txn(?:\s*id)?)\s*[:#\-]?\s*([0-9]{12})\b/i
  );
  if (refMatch) {
    utr = refMatch[1];
  } else {
    const fallback12 = clean.match(/\b([0-9]{12})\b/);
    if (fallback12) utr = fallback12[1];
  }

  return { isCredit: true, amount, utr };
}

export const handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed. Use POST." });
  }

  const secret = (process.env.UPI_OBSERVER_SECRET || "").trim();
  if (!secret) {
    return json(503, { error: "UPI_OBSERVER_SECRET is not configured in Netlify." });
  }

  const authHeader = getHeader(event.headers, "authorization");
  const customHeader = getHeader(event.headers, "x-observer-secret");
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : customHeader.trim();

  if (!safeEqual(token, secret)) {
    return json(401, { error: "Unauthorized observer request." });
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return json(400, { error: "Invalid JSON payload." });
  }

  const source = String(body.source || "observer").toUpperCase().slice(0, 32);
  const parsedFromText = body.text ? parseCreditAlert(body.text) : { isCredit: true, amount: null, utr: null };

  if (body.text && !parsedFromText.isCredit && !body.utr) {
    return json(200, { received: true, matched: false, reason: "Not a credit alert." });
  }

  const amount = Number(body.amount) > 0 ? Number(body.amount) : parsedFromText.amount;
  const utr = String(body.utr || parsedFromText.utr || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase()
    .slice(0, 22);

  if (!utr && !amount) {
    return json(200, { received: true, matched: false, reason: "No UTR or amount found." });
  }

  const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!supabaseUrl || !serviceKey) {
    return json(503, { error: "Supabase service credentials are not configured." });
  }

  const headers = {
    "Content-Type": "application/json",
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
  };

  try {
    // Strategy 1: Exact UTR match first (highest precision)
    let matchedOrder = null;
    if (utr) {
      const byUtrRes = await fetch(
        `${supabaseUrl}/rest/v1/orders?upi_ref=eq.${encodeURIComponent(utr)}&select=*&limit=1`,
        { headers }
      );
      if (byUtrRes.ok) {
        const rows = await byUtrRes.json();
        if (Array.isArray(rows) && rows.length === 1) {
          matchedOrder = rows[0];
        }
      }
    }

    // Strategy 2: Unique pending order with exact INR amount created in the last 30 minutes
    if (!matchedOrder && amount) {
      const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const byAmtRes = await fetch(
        `${supabaseUrl}/rest/v1/orders?status=in.(pending_payment,payment_submitted)&amount=eq.${encodeURIComponent(
          amount
        )}&created_at=gte.${encodeURIComponent(thirtyMinAgo)}&select=*&limit=3`,
        { headers }
      );
      if (byAmtRes.ok) {
        const rows = await byAmtRes.json();
        if (Array.isArray(rows) && rows.length === 1) {
          matchedOrder = rows[0];
        } else if (Array.isArray(rows) && rows.length > 1) {
          // Ambiguous match — do NOT auto-attribute! Require manual review.
          return json(200, {
            received: true,
            matched: false,
            ambiguous: true,
            candidates: rows.length,
            reason: "Multiple pending orders share this amount; held for manual review.",
          });
        }
      }
    }

    if (!matchedOrder) {
      return json(200, {
        received: true,
        matched: false,
        amount,
        utr: utr || null,
      });
    }

    const finalStatuses = new Set(["verified", "paid", "in_progress", "completed"]);
    if (finalStatuses.has(String(matchedOrder.status || "").toLowerCase())) {
      return json(200, { received: true, matched: true, orderId: matchedOrder.order_id, alreadyFinal: true });
    }

    const patch = {
      status: "observed_success",
      settlement_state: "NOT_RECONCILED",
      last_webhook_event: `OBSERVED_${source}`,
      ...(utr ? { upi_ref: utr, razorpay_payment_id: utr } : {}),
    };

    await fetch(`${supabaseUrl}/rest/v1/orders?id=eq.${encodeURIComponent(matchedOrder.id)}`, {
      method: "PATCH",
      headers: { ...headers, Prefer: "return=minimal" },
      body: JSON.stringify(patch),
    });

    return json(200, {
      received: true,
      matched: true,
      orderId: matchedOrder.order_id,
      status: "observed_success",
      settlementState: "NOT_RECONCILED",
      utr: utr || matchedOrder.upi_ref || null,
    });
  } catch (err) {
    console.error("[upi-observer] Error:", err);
    return json(500, { error: "Failed to process observer alert." });
  }
};
