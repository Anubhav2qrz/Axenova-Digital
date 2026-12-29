export type YoupiPaymentMethod = "UPI" | "MANUAL_UPI" | "COD";

export const YOUPI_CONFIG = {
  /** Public base URL of your self-hosted YouPI-PG Checkout Portal (no trailing slash). */
  portalUrl: (import.meta.env.VITE_YOUPI_PORTAL_URL || "").trim().replace(/\/+$/, ""),
  /** Server-side endpoint that calls POST /api/v1/payments with X-Merchant-Key. */
  createPaymentUrl:
    (import.meta.env.VITE_YOUPI_CREATE_PAYMENT_URL || "/api/youpi/create-payment").trim(),
  /** Server-side status proxy endpoint. */
  statusUrl: (import.meta.env.VITE_YOUPI_STATUS_URL || "/api/youpi/status").trim(),
  /** Default YouPI-PG payment method. */
  defaultMethod: (
    ["UPI", "MANUAL_UPI", "COD"].includes(
      String(import.meta.env.VITE_YOUPI_PAYMENT_METHOD || "UPI").toUpperCase()
    )
      ? String(import.meta.env.VITE_YOUPI_PAYMENT_METHOD || "UPI").toUpperCase()
      : "UPI"
  ) as YoupiPaymentMethod,
  /** Whether to show Cash on Delivery / Pay Later option when using YouPI-PG. */
  enableCod: String(import.meta.env.VITE_YOUPI_ENABLE_COD || "false").toLowerCase() === "true",
};

export const isYoupiConfigured = () => Boolean(YOUPI_CONFIG.portalUrl);

