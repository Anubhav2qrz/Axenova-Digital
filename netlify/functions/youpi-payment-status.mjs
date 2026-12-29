// Netlify Function: GET /api/youpi/status?paymentId=<uuid>
// Server-side proxy to inspect public payment session status without CORS issues.

const CORS_HEADERS = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const jsonResponse = (statusCode, body) => ({
  statusCode,
  headers: CORS_HEADERS,
  body: JSON.stringify(body),
});

export const handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }

  if (event.httpMethod !== "GET") {
    return jsonResponse(405, { error: "Method not allowed. Use GET." });
  }

  const youpiApiUrl = (process.env.YOUPI_API_URL || "").trim().replace(/\/+$/, "");
  const paymentId = String(event.queryStringParameters?.paymentId || "").trim();

  if (!youpiApiUrl) {
    return jsonResponse(503, { configured: false, error: "YOUPI_API_URL is not configured." });
  }

  if (!paymentId) {
    return jsonResponse(400, { error: "paymentId query parameter is required." });
  }

  try {
    const res = await fetch(`${youpiApiUrl}/api/v1/payments/${encodeURIComponent(paymentId)}`);
    const data = await res.json().catch(() => ({}));
    return jsonResponse(res.status, data);
  } catch (err) {
    return jsonResponse(502, {
      error: "Could not reach YouPI-PG gateway.",
      details: err?.message || "Network error",
    });
  }
};

