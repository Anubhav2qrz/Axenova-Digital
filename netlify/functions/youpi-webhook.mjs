// Netlify Function: POST /api/youpi/webhook
// Verifies HMAC-SHA256 signature over the raw request body using YOUPI_WEBHOOK_SECRET
// and updates the matching order in Supabase following YouPI-PG V2 settlement invariants.

import crypto from "node:crypto";

const JSON_HEADERS = { "Content-Type": "application/json" };

const jsonResponse = (statusCode, body) => ({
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

const verifySignature = (rawBody, signatureHeader, secret) => {
  if (!signatureHeader || !secret) return false;
  const normalized = signatureHeader.startsWith("sha256=")
    ? signatureHeader
    : `sha256=${signatureHeader}`;
  const expected =
    "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

  const sigBuf = Buffer.from(normalized, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
};

async function findOrderByOrderIdOrPaymentId(supabaseUrl, serviceRoleKey, orderId, paymentId) {
  const base = supabaseUrl.replace(/\/+$/, "");
  const headers = {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
  };

  if (orderId) {
    const res = await fetch(
      `${base}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}&select=*&limit=1`,
      { headers }
    );
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length > 0) return rows[0];
    }
  }

  if (paymentId) {
    const res = await fetch(
      `${base}/rest/v1/orders?youpi_payment_id=eq.${encodeURIComponent(paymentId)}&select=*&limit=1`,
      { headers }
    );
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length > 0) return rows[0];
    }
  }

  return null;
}

async function patchOrder(supabaseUrl, serviceRoleKey, id, patch) {
  const base = supabaseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/rest/v1/orders?id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Prefer: "return=minimal",
    },
    body: JSON.stringify(patch),
  });
  return res.ok;
}

export const handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { error: "Method not allowed. Use POST." });
  }

  const webhookSecret = (process.env.YOUPI_WEBHOOK_SECRET || "").trim();
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
  const supabaseServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!webhookSecret) {
    return jsonResponse(503, { error: "YOUPI_WEBHOOK_SECRET is not configured." });
  }

  const rawBody = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64")
    : Buffer.from(event.body || "", "utf8");

  const signature = getHeader(event.headers, "x-gateway-signature");
  if (!verifySignature(rawBody, signature, webhookSecret)) {
    return jsonResponse(401, { error: "Invalid webhook signature." });
  }

  const deliveryId = getHeader(event.headers, "x-gateway-delivery-id");
  const headerEvent = getHeader(event.headers, "x-gateway-event");

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return jsonResponse(400, { error: "Invalid JSON payload." });
  }

  const gatewayEvent = String(payload.event || headerEvent || "").toUpperCase();
  const orderId = String(payload.orderId || "").trim();
  const paymentId = String(payload.paymentId || "").trim();
  const method = String(payload.method || "UPI").toUpperCase();
  const settlementState = String(payload.settlementState || "").toUpperCase();
  const utr = String(payload.utr || payload.bankRef || payload.reference || "").trim();

  if (!supabaseUrl || !supabaseServiceKey) {
    console.warn(
      "[youpi-webhook] Verified webhook received, but SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured."
    );
    return jsonResponse(200, { received: true, persisted: false });
  }

  const existingOrder = await findOrderByOrderIdOrPaymentId(
    supabaseUrl,
    supabaseServiceKey,
    orderId,
    paymentId
  );

  if (!existingOrder) {
    return jsonResponse(200, { received: true, matched: false });
  }

  // Deduplicate retried deliveries
  if (deliveryId && existingOrder.last_webhook_delivery_id === deliveryId) {
    return jsonResponse(200, { received: true, duplicate: true });
  }

  // Never downgrade an already verified/completed order
  const finalStatuses = new Set(["verified", "paid", "in_progress", "completed"]);
  const isAlreadyFinal = finalStatuses.has(String(existingOrder.status || "").toLowerCase());

  const patch = {
    payment_provider: "youpi",
    youpi_payment_id: paymentId || existingOrder.youpi_payment_id || null,
    last_webhook_event: gatewayEvent || existingOrder.last_webhook_event || null,
    last_webhook_delivery_id: deliveryId || existingOrder.last_webhook_delivery_id || null,
  };

  if (utr) {
    patch.upi_ref = utr;
  }

  switch (gatewayEvent) {
    case "OBSERVED_SUCCESS":
      // An observer alert is NOT bank settlement. Keep pending admin/statement reconciliation.
      patch.settlement_state = "NOT_RECONCILED";
      if (!isAlreadyFinal) {
        patch.status = "observed_success";
      }
      break;

    case "MANUAL_REVIEW":
      patch.settlement_state = "MANUAL_REVIEW";
      if (!isAlreadyFinal) {
        patch.status = "payment_submitted";
      }
      break;

    case "RECONCILED":
      // Only treat UPI as verified when statement reconciliation explicitly succeeded.
      if (settlementState === "RECONCILED") {
        patch.settlement_state = "RECONCILED";
        patch.status = "verified";
      }
      break;

    case "SUCCESS":
      // In YouPI-PG V2, SUCCESS is used for COD / counter orders (not UPI bank settlement).
      if (method === "COD" || method === "CASH_COUNTER" || method === "CARD_COUNTER") {
        patch.settlement_state = "NOT_BANK_SETTLEMENT";
        if (!isAlreadyFinal) {
          patch.status = "cod_placed";
        }
      } else {
        // Defensive: never mark UPI paid solely on a legacy SUCCESS webhook event.
        patch.settlement_state = settlementState || "NOT_RECONCILED";
        if (!isAlreadyFinal) {
          patch.status = "observed_success";
        }
      }
      break;

    case "FAILED":
    case "EXPIRED":
    case "CANCELLED":
      if (!isAlreadyFinal) {
        patch.status = gatewayEvent.toLowerCase();
      }
      break;

    default:
      break;
  }

  const ok = await patchOrder(supabaseUrl, supabaseServiceKey, existingOrder.id, patch);
  if (!ok) {
    return jsonResponse(500, { error: "Failed to persist webhook update to Supabase." });
  }

  return jsonResponse(200, {
    received: true,
    orderId: existingOrder.order_id,
    event: gatewayEvent,
    status: patch.status || existingOrder.status,
  });
};

