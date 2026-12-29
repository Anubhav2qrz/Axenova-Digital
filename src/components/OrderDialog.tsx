import { useState, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { CONTACT_INFO, getWhatsAppLink } from "@/config/contact";
import { YOUPI_CONFIG, type YoupiPaymentMethod } from "@/config/youpi";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  ShieldCheck,
  Loader2,
  Copy,
  CheckCircle2,
  QrCode,
  MessageCircle,
  ArrowRight,
  ExternalLink,
  Smartphone,
  Mail,
  HelpCircle,
  Sparkles,
  ArrowLeft,
  Clock,
  Download,
  FileText,
  Zap,
  Banknote,
  AlertTriangle,
} from "lucide-react";
import { supabase } from "@/lib/supabase";
import {
  generateInvoiceNumber,
  sendAdminOrderAlert,
  sendInvoiceEmail,
  downloadInvoicePDF,
  openPrintableInvoice,
  type InvoiceData,
} from "@/lib/invoice";
import {
  createYoupiPaymentSession,
  openYoupiCheckout,
  fetchYoupiPaymentStatus,
  type YoupiPaymentResult,
} from "@/lib/youpi";

interface OrderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  plan: { name: string; price: string; amount: number } | null;
}

type PaymentMode = "youpi" | "manual_upi";

const generateOrderId = () => {
  const date = new Date();
  const dateStr = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `AXN-${dateStr}-${rand}`;
};

const OrderDialog = ({ open, onOpenChange, plan }: OrderDialogProps) => {
  const { toast } = useToast();
  const [step, setStep] = useState<"form" | "payment" | "confirmed">("form");
  const [paymentMode, setPaymentMode] = useState<PaymentMode>("youpi");
  const [youpiMethod, setYoupiMethod] = useState<YoupiPaymentMethod>(YOUPI_CONFIG.defaultMethod);
  const [loading, setLoading] = useState(false);
  const [launchingYoupi, setLaunchingYoupi] = useState(false);
  const [youpiModalOpen, setYoupiModalOpen] = useState(false);
  const [youpiCheckoutUrl, setYoupiCheckoutUrl] = useState<string>("");
  const [youpiPaymentId, setYoupiPaymentId] = useState<string>("");
  const [youpiConfigured, setYoupiConfigured] = useState<boolean | null>(null);
  const [youpiStatusMessage, setYoupiStatusMessage] = useState<string>("");
  const [outcomeStatus, setOutcomeStatus] = useState<string>("payment_submitted");
  const [currentOrderId, setCurrentOrderId] = useState<string>("");
  const [currentInvoiceNo, setCurrentInvoiceNo] = useState<string>("");
  const [copiedUpi, setCopiedUpi] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [utrNumber, setUtrNumber] = useState("");
  const [form, setForm] = useState({
    name: "",
    email: "",
    phone: "",
    requirements: "",
  });

  // Track whether YouPI callback already moved us to "confirmed" so onClose doesn't override state
  const handledOutcomeRef = useRef(false);

  const handleChange = (field: string, value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  const validateForm = () => {
    if (!form.name.trim() || form.name.trim().length > 100) return "Please enter your full name";
    if (!form.email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email))
      return "Please enter a valid email address";
    if (!form.phone.trim() || !/^\d{10}$/.test(form.phone.trim()))
      return "Please enter a valid 10-digit phone number";
    if (form.requirements.length > 1000) return "Requirements must be under 1000 characters";
    return null;
  };

  const handleYoupiOutcome = async (result: YoupiPaymentResult, orderId: string, invoiceNo: string) => {
    if (!plan) return;
    const refUtr = (result.utr || "").trim();
    if (refUtr) setUtrNumber(refUtr);

    let uiStatus = "payment_submitted";
    let statusBanner = "Payment reference submitted and awaiting bank verification.";

    if (result.status === "RECONCILED") {
      // Final bank statement match is still confirmed server-side via signed webhook
      uiStatus = "observed_success";
      statusBanner =
        "YouPI-PG reported this payment as reconciled. Your order status will sync automatically via our verified server webhook.";
    } else if (result.status === "OBSERVED_SUCCESS") {
      uiStatus = "observed_success";
      statusBanner =
        "Payment alert detected by YouPI-PG! Our team will finalize verification against bank records (not yet statement-reconciled).";
    } else if (result.status === "MANUAL_REVIEW") {
      uiStatus = "payment_submitted";
      statusBanner =
        "Your UTR / payment claim has been submitted for manual bank review. Our team will verify and send your official Tax Invoice.";
    } else if (result.status === "SUCCESS" && (result.payment_mode === "COD" || youpiMethod === "COD")) {
      uiStatus = "cod_placed";
      statusBanner =
        "Your Cash on Delivery (COD) order has been placed! Our team will contact you shortly to confirm and kick off your project.";
    } else if (result.status === "SUCCESS") {
      // Defensive: never treat client-side UPI SUCCESS as settled
      uiStatus = "observed_success";
      statusBanner =
        "Payment response received. Verification is finalized strictly via our server webhook and bank records.";
    }

    handledOutcomeRef.current = true;
    setOutcomeStatus(uiStatus);
    setYoupiStatusMessage(statusBanner);
    setYoupiModalOpen(false);
    setStep("confirmed");

    // Dispatch notification emails (UI confirmation; authoritative status updates come from webhook)
    const invData: InvoiceData = {
      invoiceNo,
      orderId,
      date: new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }),
      customerName: form.name.trim(),
      customerEmail: form.email.trim(),
      customerPhone: form.phone.trim(),
      planName: plan.name,
      amount: plan.amount,
      upiRef: refUtr || result.payment_mode || "YouPI-PG",
      status: uiStatus,
      requirements: form.requirements.trim(),
    };

    sendInvoiceEmail(invData).catch((e) => console.error("Client invoice email error:", e));
    sendAdminOrderAlert(invData).catch((e) => console.error("Admin alert error:", e));

    toast({
      title: uiStatus === "cod_placed" ? "COD Order Placed!" : "Payment Session Updated",
      description: statusBanner,
    });
  };

  const launchYoupiSession = async (
    orderId: string,
    invoiceNo: string,
    method: YoupiPaymentMethod = youpiMethod
  ) => {
    if (!plan) return false;
    setLaunchingYoupi(true);
    handledOutcomeRef.current = false;

    const session = await createYoupiPaymentSession({
      orderId,
      amount: plan.amount,
      planName: plan.name,
      method,
      customer: {
        name: form.name.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
      },
      requirements: form.requirements.trim(),
    });

    setLaunchingYoupi(false);

    if (!session.configured || !session.checkoutUrl) {
      setYoupiConfigured(Boolean(session.configured));
      setPaymentMode("manual_upi");
      if (session.error && session.configured) {
        toast({
          title: "YouPI-PG Checkout Unavailable",
          description: `${session.error} You can still pay using Direct UPI QR below.`,
          variant: "destructive",
        });
      }
      return false;
    }

    setYoupiConfigured(true);
    setYoupiCheckoutUrl(session.checkoutUrl);
    setYoupiPaymentId(session.paymentId || "");
    setPaymentMode("youpi");

    // Open responsive YouPI-PG modal iframe via official youpi.js SDK
    setYoupiModalOpen(true);
    const opened = await openYoupiCheckout({
      checkoutUrl: session.checkoutUrl,
      paymentId: session.paymentId,
      orderId,
      amount: plan.amount,
      name: "Axenova Digital",
      description: `${plan.name} Plan Website Package`,
      customer: {
        name: form.name.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
      },
      handler: (result) => {
        void handleYoupiOutcome(result, orderId, invoiceNo);
      },
      onSuccess: (result) => {
        if (!handledOutcomeRef.current) {
          void handleYoupiOutcome(result, orderId, invoiceNo);
        }
      },
      onFailed: (result) => {
        setYoupiModalOpen(false);
        toast({
          title: "Payment Failed",
          description: result.reason || "The payment verification window ended without a match. You can retry below.",
          variant: "destructive",
        });
      },
      onSuspicious: (result) => {
        handledOutcomeRef.current = true;
        setYoupiModalOpen(false);
        setOutcomeStatus("payment_submitted");
        setYoupiStatusMessage(
          `Your session (${result.order_id || orderId}) has been placed under security review. Please contact us on WhatsApp if money was deducted.`
        );
        setStep("confirmed");
        toast({
          title: "Payment Under Review",
          description: "Our team will manually verify this transaction against bank records.",
        });
      },
      onExpired: () => {
        setYoupiModalOpen(false);
        toast({
          title: "Checkout Session Expired",
          description: "Please re-open YouPI-PG checkout to start a fresh payment window.",
          variant: "destructive",
        });
      },
      onCancelled: () => {
        setYoupiModalOpen(false);
        if (!handledOutcomeRef.current) {
          toast({
            title: "Checkout Closed",
            description: "You can re-open YouPI-PG checkout or pay via Direct UPI QR anytime.",
          });
        }
      },
      onClose: () => {
        setYoupiModalOpen(false);
      },
    });

    if (!opened) {
      setYoupiModalOpen(false);
      toast({
        title: "Use Hosted YouPI-PG Checkout",
        description: "Tap 'Open YouPI-PG Checkout' below to complete payment in a secure tab.",
      });
    }

    return true;
  };

  const handleProceedToPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    const error = validateForm();
    if (error) {
      toast({ title: error, variant: "destructive" });
      return;
    }
    if (!plan) return;

    setLoading(true);

    const friendlyOrderId = generateOrderId();
    const invoiceNo = generateInvoiceNumber(friendlyOrderId);
    setCurrentOrderId(friendlyOrderId);
    setCurrentInvoiceNo(invoiceNo);
    setYoupiCheckoutUrl("");
    setYoupiPaymentId("");
    setYoupiStatusMessage("");
    setOutcomeStatus("payment_submitted");

    try {
      const orderEntry = {
        order_id: friendlyOrderId,
        invoice_no: invoiceNo,
        plan: plan.name,
        amount: plan.amount,
        name: form.name.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
        requirements: form.requirements.trim(),
        status: "pending_payment",
      };

      // 1. Register order in Supabase (retry without optional YouPI columns if schema not migrated yet)
      const { error: insertErr } = await supabase.from("orders").insert([orderEntry]);
      if (insertErr) {
        const { invoice_no: _inv, ...legacyEntry } = orderEntry;
        await supabase.from("orders").insert([legacyEntry]);
      }
    } catch (err) {
      console.warn("Initial order register:", err);
    } finally {
      setLoading(false);
      setStep("payment");
    }

    // Attempt to launch YouPI-PG automatically; gracefully falls back to Direct UPI QR if not configured
    await launchYoupiSession(friendlyOrderId, invoiceNo, youpiMethod);
  };

  const handleRefreshYoupiStatus = async () => {
    if (!youpiPaymentId) return;
    setLoading(true);
    const status = await fetchYoupiPaymentStatus(youpiPaymentId);
    setLoading(false);
    if (!status) {
      toast({ title: "Could not fetch status", description: "Try again in a moment.", variant: "destructive" });
      return;
    }
    toast({
      title: `Gateway Status: ${status.status || "PENDING"}`,
      description: status.settlementState
        ? `Settlement state: ${status.settlementState}`
        : "Waiting for payment confirmation.",
    });
  };

  const handleVerifyAndSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUtr = utrNumber.trim();
    if (!cleanUtr || cleanUtr.length < 8) {
      toast({
        title: "Please enter a valid UPI Reference / UTR Number",
        description: "Usually 12 digits (found on Google Pay, PhonePe, Paytm, BHIM receipt)",
        variant: "destructive",
      });
      return;
    }

    if (!plan) return;

    setLoading(true);

    try {
      const orderInvoiceData: InvoiceData = {
        invoiceNo: currentInvoiceNo || generateInvoiceNumber(currentOrderId),
        orderId: currentOrderId,
        date: new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }),
        customerName: form.name.trim(),
        customerEmail: form.email.trim(),
        customerPhone: form.phone.trim(),
        planName: plan.name,
        amount: plan.amount,
        upiRef: cleanUtr,
        status: "payment_submitted",
        requirements: form.requirements.trim(),
      };

      const reqWithUtr = form.requirements.trim()
        ? `[UTR: ${cleanUtr}] ${form.requirements.trim()}`
        : `[UTR: ${cleanUtr}]`;

      // 1. Update order in Supabase with UTR & status (fallback if new columns not yet migrated)
      let updateRes = await supabase
        .from("orders")
        .update({
          upi_ref: cleanUtr,
          razorpay_payment_id: cleanUtr,
          payment_provider: "direct_upi",
          requirements: reqWithUtr,
          status: "payment_submitted",
        })
        .eq("order_id", currentOrderId)
        .select();

      if (updateRes.error) {
        updateRes = await supabase
          .from("orders")
          .update({
            razorpay_payment_id: cleanUtr,
            requirements: reqWithUtr,
            status: "payment_submitted",
          })
          .eq("order_id", currentOrderId)
          .select();
      }

      // 2. If record was not in Supabase yet, insert immediately
      if (!updateRes.data || updateRes.data.length === 0) {
        const { error: fallbackInsertErr } = await supabase.from("orders").insert([
          {
            order_id: currentOrderId,
            invoice_no: orderInvoiceData.invoiceNo,
            plan: plan.name,
            amount: plan.amount,
            name: form.name.trim(),
            email: form.email.trim(),
            phone: form.phone.trim(),
            requirements: reqWithUtr,
            upi_ref: cleanUtr,
            razorpay_payment_id: cleanUtr,
            payment_provider: "direct_upi",
            status: "payment_submitted",
          },
        ]);
        if (fallbackInsertErr) {
          await supabase.from("orders").insert([
            {
              order_id: currentOrderId,
              plan: plan.name,
              amount: plan.amount,
              name: form.name.trim(),
              email: form.email.trim(),
              phone: form.phone.trim(),
              requirements: reqWithUtr,
              razorpay_payment_id: cleanUtr,
              status: "payment_submitted",
            },
          ]);
        }
      }

      // 3. Dispatch instant confirmation email to Client and alert email to Admin
      sendInvoiceEmail(orderInvoiceData).catch((e) => console.error("Client invoice email error:", e));
      sendAdminOrderAlert(orderInvoiceData).catch((e) => console.error("Admin alert error:", e));

      setOutcomeStatus("payment_submitted");
      setYoupiStatusMessage("");

      toast({
        title: "Payment Reference Submitted!",
        description: `UTR ${cleanUtr} recorded. We will verify and email your official invoice to ${form.email}.`,
      });

      setStep("confirmed");
    } catch (err) {
      console.error("Error submitting payment reference:", err);
      setStep("confirmed");
    } finally {
      setLoading(false);
    }
  };

  const handleCopyUpi = () => {
    navigator.clipboard.writeText(CONTACT_INFO.upi.id);
    setCopiedUpi(true);
    toast({ title: "UPI ID copied to clipboard!" });
    setTimeout(() => setCopiedUpi(false), 2000);
  };

  const handleCopyOrderId = () => {
    navigator.clipboard.writeText(currentOrderId);
    setCopiedId(true);
    toast({ title: "Order ID copied to clipboard!" });
    setTimeout(() => setCopiedId(false), 2000);
  };

  const handleClose = (val: boolean) => {
    // Prevent accidental dialog teardown while YouPI-PG modal iframe is open
    if (!val && youpiModalOpen) return;
    if (!val) {
      setStep("form");
      setCopiedUpi(false);
      setCopiedId(false);
      setUtrNumber("");
      setYoupiCheckoutUrl("");
      setYoupiPaymentId("");
      setYoupiStatusMessage("");
      setOutcomeStatus("payment_submitted");
      setYoupiModalOpen(false);
      handledOutcomeRef.current = false;
    }
    onOpenChange(val);
  };

  // UPI intent link with exact amount, payee, and order note (manual fallback)
  const upiIntentUrl = plan
    ? `upi://pay?pa=${CONTACT_INFO.upi.id}&pn=${encodeURIComponent(CONTACT_INFO.upi.name)}&am=${plan.amount}&tn=${encodeURIComponent(`Axenova Order ${currentOrderId}`)}&cu=INR`
    : "";

  // Dynamic QR code generated with exact amount and order reference (manual fallback)
  const dynamicQrCodeUrl = upiIntentUrl
    ? `https://api.qrserver.com/v1/create-qr-code/?size=260x260&data=${encodeURIComponent(upiIntentUrl)}&margin=8`
    : "";

  const isCodOrder = outcomeStatus === "cod_placed";
  const whatsappMessage = isCodOrder
    ? `Hi Axenova Digital! I placed a *COD Order* for the *${plan?.name} Plan* (${plan?.price}).

*Order Details:*
• Order ID: ${currentOrderId}
• Name: ${form.name.trim()}
• Phone: ${form.phone.trim()}
• Email: ${form.email.trim()}
${form.requirements.trim() ? `• Requirements: ${form.requirements.trim()}` : ""}

Please confirm my order and let me know the next steps.`
    : `Hi Axenova Digital! I have completed the UPI payment for the *${plan?.name} Plan* (${plan?.price}).

*Order Details:*
• Order ID: ${currentOrderId}
${youpiPaymentId ? `• YouPI Payment ID: ${youpiPaymentId}` : ""}
• Name: ${form.name.trim()}
• Phone: ${form.phone.trim()}
• Email: ${form.email.trim()}
• UPI UTR / Ref No: ${utrNumber.trim() || "Paid via YouPI-PG"}
${form.requirements.trim() ? `• Requirements: ${form.requirements.trim()}` : ""}

Here is my payment confirmation screenshot. Please verify and send my tax invoice.`;

  const statusBadgeLabel =
    outcomeStatus === "cod_placed"
      ? "● COD Order Placed"
      : outcomeStatus === "observed_success"
      ? "● Alert Observed (Reconciling)"
      : "● Verification in Progress";

  return (
    <Dialog open={open} onOpenChange={handleClose} modal={!youpiModalOpen}>
      <DialogContent
        className={`glass border-border sm:max-w-md max-h-[92vh] overflow-y-auto ${
          youpiModalOpen ? "hidden" : ""
        }`}
        onPointerDownOutside={(e) => {
          if (youpiModalOpen) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (youpiModalOpen) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (youpiModalOpen) e.preventDefault();
        }}
      >
        {step === "form" && (
          <>
            <DialogHeader>
              <DialogTitle className="text-xl">Order {plan?.name} Plan</DialogTitle>
              <DialogDescription className="text-muted-foreground">
                {plan?.price} • Zero-fee UPI checkout powered by YouPI-PG
              </DialogDescription>
            </DialogHeader>

            <form onSubmit={handleProceedToPayment} className="space-y-3.5 mt-2">
              <Input
                placeholder="Full Name"
                value={form.name}
                onChange={(e) => handleChange("name", e.target.value)}
                maxLength={100}
                className="bg-secondary/50 border-border text-base sm:text-sm h-11"
                required
              />
              <Input
                type="email"
                placeholder="Email Address (Official invoice will be sent here)"
                value={form.email}
                onChange={(e) => handleChange("email", e.target.value)}
                maxLength={255}
                className="bg-secondary/50 border-border text-base sm:text-sm h-11"
                required
              />
              <Input
                type="tel"
                placeholder="Phone Number (10 digits)"
                value={form.phone}
                onChange={(e) => handleChange("phone", e.target.value.replace(/\D/g, "").slice(0, 10))}
                className="bg-secondary/50 border-border text-base sm:text-sm h-11"
                required
              />
              <Textarea
                placeholder="Project Requirements / Any specific notes (optional)"
                value={form.requirements}
                onChange={(e) => handleChange("requirements", e.target.value)}
                maxLength={1000}
                rows={3}
                className="bg-secondary/50 border-border resize-none text-base sm:text-sm"
              />

              {YOUPI_CONFIG.enableCod && (
                <div className="grid grid-cols-2 gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => setYoupiMethod(YOUPI_CONFIG.defaultMethod === "COD" ? "UPI" : YOUPI_CONFIG.defaultMethod)}
                    className={`flex items-center justify-center gap-1.5 rounded-xl border p-2.5 text-xs font-semibold transition-all ${
                      youpiMethod !== "COD"
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border/60 bg-secondary/40 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Zap size={14} /> Instant UPI
                  </button>
                  <button
                    type="button"
                    onClick={() => setYoupiMethod("COD")}
                    className={`flex items-center justify-center gap-1.5 rounded-xl border p-2.5 text-xs font-semibold transition-all ${
                      youpiMethod === "COD"
                        ? "border-primary bg-primary/10 text-primary"
                        : "border-border/60 bg-secondary/40 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Banknote size={14} /> Cash on Delivery
                  </button>
                </div>
              )}

              <Button variant="hero" className="w-full h-11 font-bold shadow-lg" type="submit" disabled={loading}>
                {loading ? (
                  <>
                    <Loader2 size={16} className="mr-2 animate-spin" /> Creating Order...
                  </>
                ) : (
                  <>
                    Proceed to Payment <ArrowRight size={16} className="ml-1.5" />
                  </>
                )}
              </Button>

              <p className="text-xs text-muted-foreground text-center flex items-center justify-center gap-1 pt-1">
                <ShieldCheck size={14} className="text-accent" />
                0% Gateway Fee • YouPI-PG &amp; Direct UPI • Tax Invoice
              </p>
            </form>
          </>
        )}

        {step === "payment" && (
          <div className="flex flex-col items-center text-center py-1 animate-fade-in">
            {/* Header / Order ID */}
            <div className="w-full pb-3 border-b border-border/50 mb-3 flex items-center justify-between text-left">
              <div>
                <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">
                  Your Order ID
                </span>
                <div className="flex items-center gap-1.5">
                  <span className="font-mono font-bold text-sm text-primary">{currentOrderId}</span>
                  <button
                    type="button"
                    onClick={handleCopyOrderId}
                    className="text-muted-foreground hover:text-foreground transition-colors p-1"
                    title="Copy Order ID"
                  >
                    {copiedId ? <CheckCircle2 size={13} className="text-accent" /> : <Copy size={13} />}
                  </button>
                </div>
              </div>
              <div className="text-right">
                <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">
                  Amount to Pay
                </span>
                <div className="font-extrabold text-base text-foreground font-outfit">{plan?.price}</div>
              </div>
            </div>

            {/* Mode Switcher */}
            <div className="w-full grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-secondary/50 border border-border/60 mb-3">
              <button
                type="button"
                onClick={() => setPaymentMode("youpi")}
                className={`py-1.5 px-2.5 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-all ${
                  paymentMode === "youpi"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Zap size={13} /> YouPI-PG
              </button>
              <button
                type="button"
                onClick={() => setPaymentMode("manual_upi")}
                className={`py-1.5 px-2.5 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition-all ${
                  paymentMode === "manual_upi"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <QrCode size={13} /> Direct UPI QR
              </button>
            </div>

            {paymentMode === "youpi" ? (
              <div className="w-full space-y-3 py-2">
                <div className="p-4 rounded-2xl bg-secondary/40 border border-border/70 text-left space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-foreground flex items-center gap-1.5">
                      <Zap size={14} className="text-primary" />
                      YouPI-PG Secure Checkout
                    </span>
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-accent/15 text-accent border border-accent/25">
                      0% Fee
                    </span>
                  </div>
                  <p className="text-[11px] text-muted-foreground leading-relaxed">
                    Opens the self-hosted YouPI-PG checkout modal with dynamic UPI QR, WhatsApp OTP auth, and automated payment observation.
                  </p>
                  {youpiPaymentId && (
                    <div className="text-[10px] font-mono text-muted-foreground pt-1 border-t border-border/40 break-all">
                      Session ID: {youpiPaymentId}
                    </div>
                  )}
                </div>

                {youpiConfigured === false && (
                  <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-amber-300 text-[11px] flex items-start gap-2 text-left">
                    <AlertTriangle size={15} className="shrink-0 mt-0.5" />
                    <span>
                      YouPI-PG server credentials are not configured yet on this deployment. Switch to{" "}
                      <button
                        type="button"
                        onClick={() => setPaymentMode("manual_upi")}
                        className="underline font-bold"
                      >
                        Direct UPI QR
                      </button>{" "}
                      to pay right now, or set <code className="font-mono">YOUPI_API_URL</code>,{" "}
                      <code className="font-mono">YOUPI_MERCHANT_ID</code>, and{" "}
                      <code className="font-mono">YOUPI_MERCHANT_API_KEY</code> in Netlify.
                    </span>
                  </div>
                )}

                <Button
                  type="button"
                  variant="hero"
                  className="w-full h-11 font-bold shadow-lg gap-2"
                  disabled={launchingYoupi}
                  onClick={() => launchYoupiSession(currentOrderId, currentInvoiceNo, youpiMethod)}
                >
                  {launchingYoupi ? (
                    <>
                      <Loader2 size={16} className="animate-spin" /> Launching YouPI-PG...
                    </>
                  ) : (
                    <>
                      <Zap size={16} />
                      {youpiCheckoutUrl ? "Re-open YouPI-PG Checkout" : `Pay ${plan?.price} via YouPI-PG`}
                    </>
                  )}
                </Button>

                {youpiCheckoutUrl && (
                  <div className="grid grid-cols-2 gap-2">
                    <a
                      href={youpiCheckoutUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-xl bg-secondary/70 hover:bg-secondary border border-border/70 text-xs font-semibold text-foreground transition-colors"
                    >
                      <ExternalLink size={13} /> Open Tab
                    </a>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-auto py-2.5 text-xs font-semibold"
                      onClick={handleRefreshYoupiStatus}
                      disabled={loading}
                    >
                      {loading ? <Loader2 size={13} className="animate-spin mr-1" /> : null}
                      Check Status
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <>
                {/* Dynamic QR Code Card */}
                <div className="relative p-3 bg-white rounded-2xl border shadow-md flex flex-col items-center mb-3">
                  <img
                    src={dynamicQrCodeUrl}
                    alt="UPI Payment QR Code"
                    className="w-44 h-44 sm:w-48 sm:h-48 object-contain"
                    loading="eager"
                  />
                  <span className="text-[11px] font-semibold text-gray-700 mt-1.5 flex items-center gap-1">
                    <QrCode size={13} className="text-blue-600" /> Scan with GPay, PhonePe, Paytm, BHIM
                  </span>
                </div>

                {/* UPI ID Copy Bar */}
                <div className="w-full flex items-center justify-between p-2.5 px-3 rounded-xl bg-secondary/60 border border-border/70 mb-2.5 text-xs">
                  <div className="flex flex-col text-left">
                    <span className="text-[10px] text-muted-foreground">UPI ID:</span>
                    <span className="font-mono font-bold text-foreground select-all">{CONTACT_INFO.upi.id}</span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleCopyUpi}
                    className="h-8 text-xs font-semibold shrink-0 gap-1"
                  >
                    {copiedUpi ? (
                      <>
                        <CheckCircle2 size={13} className="text-accent" /> Copied
                      </>
                    ) : (
                      <>
                        <Copy size={13} /> Copy ID
                      </>
                    )}
                  </Button>
                </div>

                {/* Mobile direct UPI App launcher */}
                <a
                  href={upiIntentUrl}
                  className="w-full flex items-center justify-center gap-2 p-2.5 rounded-xl bg-primary/10 hover:bg-primary/20 text-primary border border-primary/25 text-xs font-bold mb-3.5 transition-colors active:scale-98"
                >
                  <Smartphone size={15} />
                  Tap to Pay ₹{plan?.amount} via UPI App
                </a>

                {/* UTR / UPI Reference Submission Form */}
                <form
                  onSubmit={handleVerifyAndSubmit}
                  className="w-full space-y-2.5 p-3.5 rounded-2xl bg-secondary/40 border border-border/70 text-left mb-3"
                >
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold text-foreground flex items-center gap-1.5">
                      <Sparkles size={14} className="text-primary" />
                      Enter 12-Digit UPI Reference (UTR)
                    </label>
                    <span className="text-[10px] text-accent font-semibold flex items-center gap-0.5">
                      <ShieldCheck size={12} /> Secure Verification
                    </span>
                  </div>

                  <Input
                    type="text"
                    placeholder="e.g. 423984719283 (12-digit UTR)"
                    value={utrNumber}
                    onChange={(e) => setUtrNumber(e.target.value.replace(/[^a-zA-Z0-9]/g, "").slice(0, 20))}
                    className="bg-background border-border text-sm font-mono tracking-wider h-10"
                    required
                  />

                  <p className="text-[11px] text-muted-foreground flex items-start gap-1">
                    <HelpCircle size={13} className="shrink-0 mt-0.5 text-primary" />
                    <span>
                      Found in your UPI app transaction receipt as <strong>UPI Ref No. / UTR / Txn ID</strong>.
                    </span>
                  </p>

                  <Button
                    type="submit"
                    variant="hero"
                    className="w-full h-10 font-bold shadow-md gap-1.5 text-xs"
                    disabled={loading}
                  >
                    {loading ? (
                      <>
                        <Loader2 size={14} className="animate-spin" /> Submitting Payment Reference...
                      </>
                    ) : (
                      <>
                        <ShieldCheck size={15} /> Submit for Verification
                      </>
                    )}
                  </Button>
                </form>
              </>
            )}

            <div className="flex items-center justify-between w-full mt-2">
              <button
                type="button"
                onClick={() => setStep("form")}
                className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1 transition-colors"
              >
                <ArrowLeft size={13} /> Edit Details
              </button>
              <button
                type="button"
                onClick={() => handleClose(false)}
                className="text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        )}

        {step === "confirmed" && (
          <div className="flex flex-col items-center text-center py-3 animate-fade-in space-y-4">
            <div className="w-16 h-16 rounded-full bg-amber-500/15 border-2 border-amber-500/30 flex items-center justify-center text-amber-400 shadow-lg shadow-amber-500/10">
              {isCodOrder ? <Banknote size={34} /> : <Clock size={36} />}
            </div>

            <div>
              <h3 className="text-xl font-extrabold text-foreground font-outfit">
                {isCodOrder ? "COD Order Placed!" : "Payment Under Verification"}
              </h3>
              <p className="text-xs text-muted-foreground mt-1 max-w-xs mx-auto">
                {youpiStatusMessage || (
                  <>
                    Thank you, <strong>{form.name}</strong>! Your payment reference for the{" "}
                    <strong>{plan?.name} Plan</strong> has been received.
                  </>
                )}
              </p>
            </div>

            {/* Order Summary Box */}
            <div className="w-full p-3.5 rounded-2xl bg-secondary/50 border border-border/70 text-left space-y-2 text-xs">
              <div className="flex justify-between items-center pb-2 border-b border-border/50">
                <span className="text-muted-foreground">Order ID:</span>
                <span className="font-mono font-bold text-primary">{currentOrderId}</span>
              </div>
              {youpiPaymentId && (
                <div className="flex justify-between items-center pb-2 border-b border-border/50">
                  <span className="text-muted-foreground">YouPI Session:</span>
                  <span className="font-mono text-[11px] text-foreground truncate max-w-[180px]" title={youpiPaymentId}>
                    {youpiPaymentId}
                  </span>
                </div>
              )}
              <div className="flex justify-between items-center pb-2 border-b border-border/50">
                <span className="text-muted-foreground">Amount:</span>
                <span className="font-bold text-foreground">{plan?.price}</span>
              </div>
              {utrNumber && (
                <div className="flex justify-between items-center pb-2 border-b border-border/50">
                  <span className="text-muted-foreground">Submitted UTR:</span>
                  <span className="font-mono font-bold text-foreground">{utrNumber}</span>
                </div>
              )}
              <div className="flex justify-between items-center">
                <span className="text-muted-foreground">Status:</span>
                <span className="font-semibold text-amber-400 bg-amber-500/10 px-2 py-0.5 rounded-full border border-amber-500/20 text-[11px]">
                  {statusBadgeLabel}
                </span>
              </div>
            </div>

            {/* Invoice Delivery Information Note */}
            <div className="w-full p-3 rounded-xl bg-primary/10 border border-primary/20 text-[11px] text-primary flex items-start gap-2 text-left leading-relaxed">
              <Mail size={16} className="shrink-0 mt-0.5" />
              <span>
                {isCodOrder ? (
                  <>
                    Your order acknowledgement has been sent to <strong className="underline">{form.email}</strong>. Our team will reach out shortly to confirm your project.
                  </>
                ) : (
                  <>
                    Our team is reconciling your payment against official bank records. Your official{" "}
                    <strong>Tax Invoice PDF</strong> and project onboarding details will be emailed to{" "}
                    <strong className="underline">{form.email}</strong> right after confirmation.
                  </>
                )}
              </span>
            </div>

            {/* Actions */}
            <div className="w-full space-y-2 pt-1">
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant="hero"
                  size="sm"
                  className="w-full text-xs font-bold gap-1.5 shadow-md"
                  onClick={() => {
                    if (!plan) return;
                    const invData: InvoiceData = {
                      invoiceNo: currentInvoiceNo || generateInvoiceNumber(currentOrderId),
                      orderId: currentOrderId,
                      date: new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }),
                      customerName: form.name.trim(),
                      customerEmail: form.email.trim(),
                      customerPhone: form.phone.trim(),
                      planName: plan.name,
                      amount: plan.amount,
                      upiRef: utrNumber || (isCodOrder ? "COD" : "YouPI-PG"),
                      status: outcomeStatus,
                      requirements: form.requirements.trim(),
                    };
                    downloadInvoicePDF(invData);
                    toast({
                      title: "Invoice Downloaded!",
                      description: `Saved as Axenova_Invoice_${currentOrderId}.pdf`,
                    });
                  }}
                >
                  <Download size={14} /> Download PDF
                </Button>

                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full text-xs font-semibold gap-1.5 border-border/80"
                  onClick={() => {
                    if (!plan) return;
                    const invData: InvoiceData = {
                      invoiceNo: currentInvoiceNo || generateInvoiceNumber(currentOrderId),
                      orderId: currentOrderId,
                      date: new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }),
                      customerName: form.name.trim(),
                      customerEmail: form.email.trim(),
                      customerPhone: form.phone.trim(),
                      planName: plan.name,
                      amount: plan.amount,
                      upiRef: utrNumber || (isCodOrder ? "COD" : "YouPI-PG"),
                      status: outcomeStatus,
                      requirements: form.requirements.trim(),
                    };
                    openPrintableInvoice(invData);
                  }}
                >
                  <FileText size={14} /> View Invoice
                </Button>
              </div>

              <a
                href={getWhatsAppLink(whatsappMessage)}
                target="_blank"
                rel="noopener noreferrer"
                className="w-full flex items-center justify-center gap-2 py-3 px-4 rounded-xl bg-[#25D366] hover:bg-[#20bd5a] text-white text-xs font-bold shadow-md shadow-[#25D366]/20 transition-all active:scale-98"
              >
                <MessageCircle size={16} />
                Send Confirmation on WhatsApp
                <ExternalLink size={13} className="opacity-80" />
              </a>

              <Button
                variant="ghost"
                size="sm"
                className="w-full text-xs text-muted-foreground hover:text-foreground"
                onClick={() => handleClose(false)}
              >
                Done / Close
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default OrderDialog;
