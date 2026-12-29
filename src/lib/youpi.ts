import { YOUPI_CONFIG, type YoupiPaymentMethod } from "@/config/youpi";

export type YoupiBrowserStatus =
  | "SUCCESS"
  | "OBSERVED_SUCCESS"
  | "RECONCILED"
  | "MANUAL_REVIEW"
  | "FAILED"
  | "SUSPICIOUS"
  | "EXPIRED"
  | "CANCELLED";

export interface YoupiPaymentResult {
  status: YoupiBrowserStatus;
  order_id: string;
  payment_mode?: string;
  amount_received?: number;
  utr?: string;
  reason?: string;
  settlement_state?: string;
  timestamp?: string;
  metadata?: Record<string, unknown>;
  raw?: unknown;
}

export interface YoupiCreateSessionResponse {
  configured: boolean;
  paymentId?: string;
  orderId?: string;
  amount?: string;
  amountPaise?: string;
  currency?: string;
  method?: YoupiPaymentMethod;
  status?: string;
  checkoutUrl?: string;
  queuePosition?: number;
  error?: string;
  code?: string;
}

export interface YoupiCheckoutOpenOptions {
  checkoutUrl: string;
  paymentId?: string;
  orderId: string;
  amount: number;
  name?: string;
  description?: string;
  customer?: {
    name?: string;
    email?: string;
    phone?: string;
  };
  metadata?: Record<string, unknown>;
  handler?: (result: YoupiPaymentResult) => void;
  onSuccess?: (result: YoupiPaymentResult) => void;
  onFailed?: (result: YoupiPaymentResult) => void;
  onSuspicious?: (result: YoupiPaymentResult) => void;
  onExpired?: (result: YoupiPaymentResult) => void;
  onCancelled?: (result: YoupiPaymentResult) => void;
  onClose?: () => void;
}

interface YoupiGlobalSDK {
  pay: (options: YoupiCheckoutOpenOptions) => Promise<unknown>;
}

declare global {
  interface Window {
    Youpi?: YoupiGlobalSDK;
    YoupiCheckout?: YoupiGlobalSDK;
  }
}

let sdkLoadPromise: Promise<boolean> | null = null;
let loadedPortalUrl = "";

/**
 * Dynamically loads the official `youpi.js` universal checkout script from the
 * configured self-hosted YouPI-PG Checkout Portal.
 */
export function loadYoupiSdk(portalUrl = YOUPI_CONFIG.portalUrl): Promise<boolean> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Promise.resolve(false);
  }

  const cleanUrl = (portalUrl || "").trim().replace(/\/+$/, "");
  if (window.Youpi && typeof window.Youpi.pay === "function") {
    return Promise.resolve(true);
  }

  if (!cleanUrl) {
    return Promise.resolve(false);
  }

  if (sdkLoadPromise && loadedPortalUrl === cleanUrl) {
    return sdkLoadPromise;
  }

  loadedPortalUrl = cleanUrl;
  sdkLoadPromise = new Promise((resolve) => {
    const existing = document.querySelector<HTMLScriptElement>(
      'script[data-youpi-sdk="true"], script[src*="/youpi.js"]'
    );
    if (existing) {
      existing.addEventListener("load", () => resolve(Boolean(window.Youpi?.pay)), { once: true });
      existing.addEventListener("error", () => resolve(false), { once: true });
      setTimeout(() => resolve(Boolean(window.Youpi?.pay)), 5000);
      return;
    }

    const script = document.createElement("script");
    script.src = `${cleanUrl}/youpi.js`;
    script.async = true;
    script.setAttribute("data-youpi-sdk", "true");
    script.setAttribute("data-portal-url", cleanUrl);
    script.setAttribute("data-name", "Axenova Digital");
    script.setAttribute("data-currency", "INR");

    const timeout = window.setTimeout(() => {
      resolve(Boolean(window.Youpi?.pay));
    }, 6000);

    script.onload = () => {
      window.clearTimeout(timeout);
      resolve(Boolean(window.Youpi?.pay));
    };
    script.onerror = () => {
      window.clearTimeout(timeout);
      sdkLoadPromise = null;
      resolve(false);
    };

    document.head.appendChild(script);
  });

  return sdkLoadPromise;
}

/**
 * Calls our server-side endpoint (`/.netlify/functions/youpi-create-payment`)
 * so the YouPI-PG merchant API key is never exposed in client code.
 */
export async function createYoupiPaymentSession(params: {
  orderId: string;
  amount: number;
  planName: string;
  method?: YoupiPaymentMethod;
  customer: { name: string; email: string; phone: string };
  requirements?: string;
}): Promise<YoupiCreateSessionResponse> {
  try {
    const res = await fetch(YOUPI_CONFIG.createPaymentUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        orderId: params.orderId,
        amount: params.amount,
        planName: params.planName,
        method: params.method || YOUPI_CONFIG.defaultMethod,
        description: `Axenova Digital — ${params.planName} Plan`,
        customer: params.customer,
        returnUrl: typeof window !== "undefined" ? `${window.location.origin}/` : undefined,
        metadata: {
          requirements: (params.requirements || "").slice(0, 500),
        },
      }),
    });

    const contentType = res.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      return {
        configured: false,
        error: "YouPI-PG backend endpoint is not deployed on this host.",
      };
    }

    const data = (await res.json()) as YoupiCreateSessionResponse;

    if (!res.ok) {
      return {
        configured: data.configured ?? res.status !== 503,
        error: data.error || `Failed to create payment session (${res.status}).`,
        code: data.code,
      };
    }

    return {
      ...data,
      configured: true,
    };
  } catch (err) {
    return {
      configured: false,
      error: err instanceof Error ? err.message : "Could not reach payment endpoint.",
    };
  }
}

/**
 * Opens the YouPI-PG responsive iframe checkout modal using `youpi.js`.
 * Returns `true` if the modal launched successfully, or `false` if the SDK script
 * could not be loaded (caller may fall back to opening `checkoutUrl` in a new tab).
 */
export async function openYoupiCheckout(
  options: YoupiCheckoutOpenOptions
): Promise<boolean> {
  let portalUrl = YOUPI_CONFIG.portalUrl;
  if (!portalUrl && options.checkoutUrl) {
    try {
      portalUrl = new URL(options.checkoutUrl).origin;
    } catch {
      portalUrl = "";
    }
  }

  const ready = await loadYoupiSdk(portalUrl);
  if (!ready || !window.Youpi?.pay) {
    return false;
  }

  await window.Youpi.pay({
    ...options,
    name: options.name || "Axenova Digital",
    description: options.description || "Website Development Order",
  });
  return true;
}

/**
 * Fetches current payment session status via our server-side status proxy.
 * Useful after returning from hosted checkout or for live UI polling.
 */
export async function fetchYoupiPaymentStatus(paymentId: string): Promise<{
  status?: string;
  settlementState?: string;
  method?: string;
  orderId?: string;
} | null> {
  if (!paymentId) return null;
  try {
    const res = await fetch(
      `${YOUPI_CONFIG.statusUrl}?paymentId=${encodeURIComponent(paymentId)}`
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

