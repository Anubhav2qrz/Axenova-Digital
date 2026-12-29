// Netlify Function: POST /api/upi/submit-utr
// Records a customer's 12-digit UPI UTR claim in Supabase with duplicate-UTR protection.
// Works 24/7 on Netlify with zero external server required.

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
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
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed. Use POST." });
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return json(400, { error: "Invalid JSON request body." });
  }

  const orderId = String(body.orderId || "").trim().slice(0, 64);
  const utr = String(body.utr || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase()
    .slice(0, 22);

  if (!orderId) {
    return json(400, { error: "orderId is required." });
  }
  if (utr.length < 8) {
    return json(400, {
      error: "Please enter a valid UPI Reference / UTR Number (at least 8 characters, usually 12 digits).",
    });
  }

  const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!supabaseUrl || !serviceKey) {
    return json(503, { error: "Database service credentials are not configured." });
  }

  const headers = {
    "Content-Type": "application/json",
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
  };

  try {
    // 1. Duplicate-UTR check across all other orders (anti-replay protection)
    const dupRes = await fetch(
      `${supabaseUrl}/rest/v1/orders?upi_ref=eq.${encodeURIComponent(utr)}&order_id=neq.${encodeURIComponent(
        orderId
      )}&select=order_id,status&limit=1`,
      { headers }
    );
    if (dupRes.ok) {
      const dups = await dupRes.json();
      if (Array.isArray(dups) && dups.length > 0) {
        return json(409, {
          error: `This UTR (${utr}) was already submitted for another order. Please check your receipt or contact support.`,
          code: "DUPLICATE_UTR",
        });
      }
    }

    // Also check legacy razorpay_payment_id column for older orders
    const legacyDupRes = await fetch(
      `${supabaseUrl}/rest/v1/orders?razorpay_payment_id=eq.${encodeURIComponent(utr)}&order_id=neq.${encodeURIComponent(
        orderId
      )}&select=order_id&limit=1`,
      { headers }
    );
    if (legacyDupRes.ok) {
      const legacyDups = await legacyDupRes.json();
      if (Array.isArray(legacyDups) && legacyDups.length > 0) {
        return json(409, {
          error: `This UTR (${utr}) was already submitted for another order. Please check your receipt or contact support.`,
          code: "DUPLICATE_UTR",
        });
      }
    }

    // 2. Fetch existing order if present
    const existingRes = await fetch(
      `${supabaseUrl}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}&select=id,status,requirements&limit=1`,
      { headers }
    );
    const existingRows = existingRes.ok ? await existingRes.json() : [];
    const existing = Array.isArray(existingRows) && existingRows.length > 0 ? existingRows[0] : null;

    const cleanReq = String(body.requirements || existing?.requirements || "")
      .replace(/\[UTR:\s*[^\]]+\]\s*/g, "")
      .trim()
      .slice(0, 900);
    const reqWithUtr = cleanReq ? `[UTR: ${utr}] ${cleanReq}` : `[UTR: ${utr}]`;

    // Do not downgrade an already verified/completed order
    const protectedStatuses = new Set(["verified", "paid", "in_progress", "completed"]);
    const nextStatus =
      existing && protectedStatuses.has(String(existing.status || "").toLowerCase())
        ? existing.status
        : "payment_submitted";

    const nextSettlement =
      nextStatus === "verified" || nextStatus === "paid" ? "RECONCILED" : "MANUAL_REVIEW";

    if (existing) {
      const patchRes = await fetch(
        `${supabaseUrl}/rest/v1/orders?order_id=eq.${encodeURIComponent(orderId)}`,
        {
          method: "PATCH",
          headers: { ...headers, Prefer: "return=representation" },
          body: JSON.stringify({
            upi_ref: utr,
            razorpay_payment_id: utr,
            payment_provider: "serverless_upi",
            requirements: reqWithUtr,
            status: nextStatus,
            settlement_state: nextSettlement,
          }),
        }
      );

      if (!patchRes.ok) {
        const errText = await patchRes.text();
        return json(500, { error: "Could not update order in database.", details: errText.slice(0, 200) });
      }
    } else {
      const planName = String(body.planName || "Custom").trim().slice(0, 100);
      const amount = Number(body.amount);
      const name = String(body.name || "").trim().slice(0, 100);
      const email = String(body.email || "").trim().slice(0, 255);
      const phone = String(body.phone || "").replace(/\D/g, "").slice(0, 15);
      const invoiceNo = String(body.invoiceNo || "").trim().slice(0, 64) || null;

      if (!Number.isFinite(amount) || amount <= 0 || !name || !email || !phone) {
        return json(400, { error: "Order details are missing to create a new order record." });
      }

      const insRes = await fetch(`${supabaseUrl}/rest/v1/orders`, {
        method: "POST",
        headers: { ...headers, Prefer: "return=representation" },
        body: JSON.stringify({
          order_id: orderId,
          invoice_no: invoiceNo,
          plan: planName,
          amount,
          name,
          email,
          phone,
          requirements: reqWithUtr,
          upi_ref: utr,
          razorpay_payment_id: utr,
          payment_provider: "serverless_upi",
          status: "payment_submitted",
          settlement_state: "MANUAL_REVIEW",
        }),
      });

      if (!insRes.ok) {
        const errText = await insRes.text();
        return json(500, { error: "Could not save order in database.", details: errText.slice(0, 200) });
      }
    }

    return json(200, {
      success: true,
      orderId,
      utr,
      status: nextStatus,
      settlementState: nextSettlement,
    });
  } catch (err) {
    console.error("[upi-submit-utr] Error:", err);
    return json(500, { error: "Server error while recording UTR." });
  }
};
