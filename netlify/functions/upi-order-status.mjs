// Netlify Function: GET /api/upi/order-status?orderId=AXN-...
// Returns ONLY minimal non-PII payment status so the checkout modal can live-poll
// every few seconds for automated observer alerts or admin approval.

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const json = (statusCode, body) => ({
  statusCode,
  headers: CORS_HEADERS,
  body: JSON.stringify(body),
});

export const handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }
  if (event.httpMethod !== "GET") {
    return json(405, { error: "Method not allowed. Use GET." });
  }

  const orderId = String(event.queryStringParameters?.orderId || "").trim().slice(0, 64);
  if (!orderId) {
    return json(400, { error: "orderId query parameter is required." });
  }

  const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!supabaseUrl || !serviceKey) {
    return json(503, { error: "Database service credentials are not configured." });
  }

  try {
    const res = await fetch(
      `${supabaseUrl}/rest/v1/orders?order_id=eq.${encodeURIComponent(
        orderId
      )}&select=order_id,status,settlement_state,upi_ref,payment_provider&limit=1`,
      {
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
        },
      }
    );

    if (!res.ok) {
      return json(502, { error: "Could not read order status." });
    }

    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      return json(404, { error: "Order not found." });
    }

    const row = rows[0];
    return json(200, {
      orderId: row.order_id,
      status: row.status,
      settlementState: row.settlement_state || null,
      hasUtr: Boolean(row.upi_ref),
      utr: row.upi_ref ? `••••${String(row.upi_ref).slice(-4)}` : null,
      paymentProvider: row.payment_provider || "serverless_upi",
    });
  } catch (err) {
    console.error("[upi-order-status] Error:", err);
    return json(500, { error: "Failed to check order status." });
  }
};
