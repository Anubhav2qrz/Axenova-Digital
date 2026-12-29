// Netlify Function: POST /api/youpi/create-payment
// Creates a YouPI-PG payment session server-side so YOUPI_MERCHANT_API_KEY
// is never exposed to the browser.

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const jsonResponse = (statusCode, body) => ({
  statusCode,
  headers: CORS_HEADERS,
  body: JSON.stringify(body),
});

const sanitizeAmount = (raw) => {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || num > 10000000) return null;
  return num;
};

const sanitizeReturnUrl = (raw) => {
  if (!raw || typeof raw !== "string") return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.href;
    }
  } catch {
    // ignore invalid URL
  }
  return undefined;
};

async function fetchTrustedPlanAmount(supabaseUrl, serviceRoleKey, planName) {
  if (!supabaseUrl || !serviceRoleKey || !planName) return null;
  try {
    const url = `${supabaseUrl.replace(/\/+$/, "")}/rest/v1/plans?name=eq.${encodeURIComponent(
      planName
    )}&select=amount&limit=1`;
    const res = await fetch(url, {
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
      },
    });
    if (!res.ok) return null;
    const rows = await res.json();
    if (Array.isArray(rows) && rows.length > 0) {
      return sanitizeAmount(rows[0].amount);
    }
  } catch {
    // fall through
  }
  return null;
}

async function updateOrderWithYoupiSession(supabaseUrl, serviceRoleKey, orderId, patch) {
  if (!supabaseUrl || !serviceRoleKey || !orderId) return;
  try {
    const url = `${supabaseUrl.replace(/\/+$/, "")}/rest/v1/orders?order_id=eq.${encodeURIComponent(
      orderId
    )}`;
    await fetch(url, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        Prefer: "return=minimal",
      },
      body: JSON.stringify(patch),
    });
  } catch (err) {
    console.warn("[youpi-create-payment] Supabase order patch failed:", err?.message || err);
  }
}

export const handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }

  if (event.httpMethod !== "POST") {
    return jsonResponse(405, { error: "Method not allowed. Use POST." });
  }

  const youpiApiUrl = (process.env.YOUPI_API_URL || "").trim().replace(/\/+$/, "");
  const merchantId = (process.env.YOUPI_MERCHANT_ID || "").trim();
  const merchantApiKey = (process.env.YOUPI_MERCHANT_API_KEY || "").trim();
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
  const supabaseServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!youpiApiUrl || !merchantId || !merchantApiKey) {
    return jsonResponse(503, {
      configured: false,
      error:
        "YouPI-PG gateway is not configured on the server. Set YOUPI_API_URL, YOUPI_MERCHANT_ID, and YOUPI_MERCHANT_API_KEY.",
    });
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return jsonResponse(400, { error: "Invalid JSON request body." });
  }

  const orderId = String(body.orderId || "").trim();
  if (!orderId || orderId.length > 64) {
    return jsonResponse(400, { error: "A valid orderId is required." });
  }

  const planName = String(body.planName || "").trim();
  const trustedPlanAmount = await fetchTrustedPlanAmount(
    supabaseUrl,
    supabaseServiceKey,
    planName
  );
  const clientAmount = sanitizeAmount(body.amount);
  const finalAmount = trustedPlanAmount ?? clientAmount;

  if (!finalAmount) {
    return jsonResponse(400, { error: "A valid positive INR amount is required." });
  }

  const allowedMethods = new Set(["UPI", "MANUAL_UPI", "COD"]);
  const requestedMethod = String(
    body.method || process.env.YOUPI_PAYMENT_METHOD || "UPI"
  ).toUpperCase();
  const method = allowedMethods.has(requestedMethod) ? requestedMethod : "UPI";

  const configuredReturnUrl = sanitizeReturnUrl(process.env.CUSTOMER_RETURN_URL);
  const returnUrl = configuredReturnUrl || sanitizeReturnUrl(body.returnUrl);

  const customer = body.customer && typeof body.customer === "object"
    ? {
        name: String(body.customer.name || "").trim().slice(0, 100),
        email: String(body.customer.email || "").trim().slice(0, 255),
        phoneNumber: String(body.customer.phone || body.customer.phoneNumber || "")
          .replace(/\D/g, "")
          .slice(0, 15),
      }
    : undefined;

  const payload = {
    orderId,
    amount: finalAmount.toFixed(2),
    currency: "INR",
    method,
    description: String(body.description || `Axenova Digital — ${planName || "Order"} Plan`).slice(0, 200),
    ...(customer && (customer.name || customer.email || customer.phoneNumber) ? { customer } : {}),
    ...(returnUrl ? { returnUrl } : {}),
    metadata: {
      source: "axenova-digital",
      planName,
      ...(body.metadata && typeof body.metadata === "object" ? body.metadata : {}),
    },
  };

  try {
    const response = await fetch(`${youpiApiUrl}/api/v1/payments`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Merchant-Id": merchantId,
        "X-Merchant-Key": merchantApiKey,
        "Idempotency-Key": `${orderId}-${method}`,
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return jsonResponse(response.status, {
        configured: true,
        error: data.error || data.message || "Failed to create YouPI-PG payment session.",
        code: data.code || "YOUPI_CREATE_FAILED",
      });
    }

    await updateOrderWithYoupiSession(supabaseUrl, supabaseServiceKey, orderId, {
      payment_provider: "youpi",
      youpi_payment_id: data.paymentId || null,
      settlement_state: method === "COD" ? "NOT_BANK_SETTLEMENT" : "NOT_RECONCILED",
      status: method === "COD" ? "pending_cod" : "pending_payment",
    });

    return jsonResponse(response.status === 200 ? 200 : 201, {
      configured: true,
      paymentId: data.paymentId,
      orderId: data.orderId || orderId,
      amount: data.amount || finalAmount.toFixed(2),
      amountPaise: data.amountPaise,
      currency: data.currency || "INR",
      method,
      status: data.status,
      checkoutUrl: data.checkoutUrl,
      queuePosition: data.queuePosition ?? 0,
    });
  } catch (err) {
    console.error("[youpi-create-payment] Gateway request error:", err);
    return jsonResponse(502, {
      configured: true,
      error: "Could not reach the YouPI-PG gateway server.",
      details: err?.message || "Network error",
    });
  }
};

