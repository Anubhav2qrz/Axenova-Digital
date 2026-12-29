import { useState, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { CONTACT_INFO, getWhatsAppLink } from "@/config/contact";
import {
  Dialog,
  DialogContent,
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
  Lock,
  Radio,
  BadgeCheck,
  X,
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

interface OrderDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  plan: { name: string; price: string; amount: number } | null;
}

type PaymentMethodChoice = "UPI" | "COD";

const ACTIVE_WINDOW_SECONDS = 5 * 60; // 5-minute checkout countdown

const generateOrderId = () => {
  const date = new Date();
  const dateStr = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `AXN-${dateStr}-${rand}`;
};

const formatCountdown = (totalSeconds: number) => {
  const safe = Math.max(0, totalSeconds);
  const m = String(Math.floor(safe / 60)).padStart(2, "0");
  const s = String(safe % 60).padStart(2, "0");
  return `${m}:${s}`;
};

const OrderDialog = ({ open, onOpenChange, plan }: OrderDialogProps) => {
  const { toast } = useToast();
  const [step, setStep] = useState<"form" | "payment" | "confirmed">("form");
  const [methodChoice, setMethodChoice] = useState<PaymentMethodChoice>("UPI");
  const [loading, setLoading] = useState(false);
  const [outcomeStatus, setOutcomeStatus] = useState<string>("payment_submitted");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [currentOrderId, setCurrentOrderId] = useState<string>("");
  const [currentInvoiceNo, setCurrentInvoiceNo] = useState<string>("");
  const [copiedUpi, setCopiedUpi] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [utrNumber, setUtrNumber] = useState("");
  const [utrError, setUtrError] = useState("");
  const [secondsLeft, setSecondsLeft] = useState(ACTIVE_WINDOW_SECONDS);
  const [liveObserverState, setLiveObserverState] = useState<"listening" | "observed" | "verified">("listening");
  const [form, setForm] = useState({
    name: "",
    email: "",
    phone: "",
    requirements: "",
  });

  const pollTimerRef = useRef<number | null>(null);

  // Live 5-minute countdown during the UPI payment step
  useEffect(() => {
    if (!open || step !== "payment") return;
    setSecondsLeft(ACTIVE_WINDOW_SECONDS);
    const interval = window.setInterval(() => {
      setSecondsLeft((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(interval);
  }, [open, step]);

  // Live 24/7 serverless status polling (detects Gmail/SMS observer alerts or admin approval automatically)
  useEffect(() => {
    if (!open || !currentOrderId || (step !== "payment" && step !== "confirmed")) return;
    if (outcomeStatus === "verified" || outcomeStatus === "paid") return;

    const poll = async () => {
      try {
        const res = await fetch(`/api/upi/order-status?orderId=${encodeURIComponent(currentOrderId)}`);
        if (!res.ok) return;
        const data = (await res.json()) as { status?: string; settlementState?: string };
        const st = String(data.status || "").toLowerCase();

        if (st === "verified" || st === "paid") {
          setLiveObserverState("verified");
          setOutcomeStatus("verified");
          setStatusMessage("Payment verified against bank records! Your official Tax Invoice is ready.");
          if (step === "payment") setStep("confirmed");
        } else if (st === "observed_success") {
          setLiveObserverState("observed");
          setOutcomeStatus("observed_success");
          setStatusMessage(
            "Payment alert automatically detected! Our team will complete final reconciliation against bank records."
          );
          if (step === "payment") {
            setStep("confirmed");
            toast({
              title: "Payment Alert Detected!",
              description: `Order ${currentOrderId} matched an incoming UPI credit alert.`,
            });
          }
        }
      } catch {
        // Silent retry on next interval
      }
    };

    pollTimerRef.current = window.setInterval(poll, 4500);
    return () => {
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    };
  }, [open, currentOrderId, step, outcomeStatus, toast]);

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

  const buildInvoiceData = (status: string, ref?: string): InvoiceData => ({
    invoiceNo: currentInvoiceNo || generateInvoiceNumber(currentOrderId),
    orderId: currentOrderId,
    date: new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }),
    customerName: form.name.trim(),
    customerEmail: form.email.trim(),
    customerPhone: form.phone.trim(),
    planName: plan?.name || "Custom",
    amount: plan?.amount || 0,
    upiRef: ref || utrNumber.trim() || (status === "cod_placed" ? "COD / Pay Later" : "Pending"),
    status,
    requirements: form.requirements.trim(),
  });

  const handleProceed = async (e: React.FormEvent) => {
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
    setUtrError("");
    setLiveObserverState("listening");

    const initialStatus = methodChoice === "COD" ? "cod_placed" : "pending_payment";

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
        payment_provider: "serverless_upi",
        settlement_state: methodChoice === "COD" ? "NOT_BANK_SETTLEMENT" : "NOT_RECONCILED",
        status: initialStatus,
      };

      const { error: insertErr } = await supabase.from("orders").insert([orderEntry]);
      if (insertErr) {
        await supabase.from("orders").insert([
          {
            order_id: friendlyOrderId,
            plan: plan.name,
            amount: plan.amount,
            name: form.name.trim(),
            email: form.email.trim(),
            phone: form.phone.trim(),
            requirements: form.requirements.trim(),
            status: initialStatus,
          },
        ]);
      }

      if (methodChoice === "COD") {
        setOutcomeStatus("cod_placed");
        setStatusMessage(
          `Your Pay Later / COD request for the ${plan.name} Plan is registered. Our team will contact you shortly on ${form.phone.trim()} to confirm and start.`
        );
        const invData: InvoiceData = {
          invoiceNo,
          orderId: friendlyOrderId,
          date: new Date().toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }),
          customerName: form.name.trim(),
          customerEmail: form.email.trim(),
          customerPhone: form.phone.trim(),
          planName: plan.name,
          amount: plan.amount,
          upiRef: "COD / Pay Later",
          status: "cod_placed",
          requirements: form.requirements.trim(),
        };
        sendInvoiceEmail(invData).catch(() => {});
        sendAdminOrderAlert(invData).catch(() => {});
        setStep("confirmed");
        toast({ title: "Order Request Placed!", description: `Order ${friendlyOrderId} saved.` });
      } else {
        setOutcomeStatus("pending_payment");
        setStatusMessage("");
        setStep("payment");
      }
    } catch (err) {
      console.warn("Order register notice:", err);
      if (methodChoice === "COD") {
        setOutcomeStatus("cod_placed");
        setStep("confirmed");
      } else {
        setStep("payment");
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmitUtr = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanUtr = utrNumber.trim().replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    setUtrError("");

    if (cleanUtr.length < 8) {
      const msg = "Enter a valid UPI Reference / UTR Number (usually 12 digits).";
      setUtrError(msg);
      toast({ title: msg, variant: "destructive" });
      return;
    }
    if (!plan) return;

    setLoading(true);

    try {
      // 1. Primary path: serverless Netlify function with duplicate-UTR protection
      let savedViaApi = false;
      try {
        const apiRes = await fetch("/api/upi/submit-utr", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            orderId: currentOrderId,
            invoiceNo: currentInvoiceNo,
            utr: cleanUtr,
            planName: plan.name,
            amount: plan.amount,
            name: form.name.trim(),
            email: form.email.trim(),
            phone: form.phone.trim(),
            requirements: form.requirements.trim(),
          }),
        });

        const ct = apiRes.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
          const data = await apiRes.json();
          if (apiRes.status === 409 && data.code === "DUPLICATE_UTR") {
            setUtrError(data.error);
            toast({ title: "Duplicate UTR Detected", description: data.error, variant: "destructive" });
            setLoading(false);
            return;
          }
          if (apiRes.ok) {
            savedViaApi = true;
            setOutcomeStatus(data.status || "payment_submitted");
          }
        }
      } catch {
        // Fallback directly to Supabase if running locally without Netlify dev server
      }

      // 2. Local dev fallback: direct Supabase update
      if (!savedViaApi) {
        const reqWithUtr = form.requirements.trim()
          ? `[UTR: ${cleanUtr}] ${form.requirements.trim()}`
          : `[UTR: ${cleanUtr}]`;

        let updateRes = await supabase
          .from("orders")
          .update({
            upi_ref: cleanUtr,
            razorpay_payment_id: cleanUtr,
            payment_provider: "serverless_upi",
            requirements: reqWithUtr,
            status: "payment_submitted",
            settlement_state: "MANUAL_REVIEW",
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

        if (!updateRes.data || updateRes.data.length === 0) {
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

        setOutcomeStatus("payment_submitted");
      }

      const invData = buildInvoiceData("payment_submitted", cleanUtr);
      sendInvoiceEmail(invData).catch(() => {});
      sendAdminOrderAlert(invData).catch(() => {});

      setUtrNumber(cleanUtr);
      setStatusMessage(
        `Your UPI reference (${cleanUtr}) has been recorded safely. We're verifying it against official bank records and will email your Tax Invoice to ${form.email.trim()}.`
      );
      toast({
        title: "Payment Reference Submitted!",
        description: `UTR ${cleanUtr} recorded for Order ${currentOrderId}.`,
      });
      setStep("confirmed");
    } catch (err) {
      console.error("UTR submit error:", err);
      toast({ title: "Could not submit UTR. Please try again.", variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  const handleCopyUpi = () => {
    navigator.clipboard.writeText(CONTACT_INFO.upi.id);
    setCopiedUpi(true);
    toast({ title: "UPI ID copied!" });
    setTimeout(() => setCopiedUpi(false), 2000);
  };

  const handleCopyOrderId = () => {
    navigator.clipboard.writeText(currentOrderId);
    setCopiedId(true);
    toast({ title: "Order ID copied!" });
    setTimeout(() => setCopiedId(false), 2000);
  };

  const handleClose = (val: boolean) => {
    if (!val) {
      setStep("form");
      setMethodChoice("UPI");
      setCopiedUpi(false);
      setCopiedId(false);
      setUtrNumber("");
      setUtrError("");
      setStatusMessage("");
      setOutcomeStatus("payment_submitted");
      setLiveObserverState("listening");
    }
    onOpenChange(val);
  };

  const upiIntentUrl = plan
    ? `upi://pay?pa=${CONTACT_INFO.upi.id}&pn=${encodeURIComponent(CONTACT_INFO.upi.name)}&am=${plan.amount.toFixed(
        2
      )}&tn=${encodeURIComponent(`Axenova ${currentOrderId}`)}&cu=INR`
    : "";

  const dynamicQrCodeUrl = upiIntentUrl
    ? `https://api.qrserver.com/v1/create-qr-code/?size=260x260&data=${encodeURIComponent(upiIntentUrl)}&margin=8`
    : "";

  const isCodOrder = outcomeStatus === "cod_placed";
  const isVerifiedOrder = outcomeStatus === "verified" || outcomeStatus === "paid";
  const isObservedOrder = outcomeStatus === "observed_success";

  const whatsappMessage = isCodOrder
    ? `Hi Axenova Digital! I placed a *Pay Later / COD Order* for the *${plan?.name} Plan* (${plan?.price}).\n\n*Order ID:* ${currentOrderId}\n*Name:* ${form.name.trim()}\n*Phone:* ${form.phone.trim()}\n*Email:* ${form.email.trim()}\n${form.requirements.trim() ? `*Requirements:* ${form.requirements.trim()}\n` : ""}\nPlease confirm my order.`
    : `Hi Axenova Digital! I have completed the UPI payment for the *${plan?.name} Plan* (${plan?.price}).\n\n*Order ID:* ${currentOrderId}\n*Name:* ${form.name.trim()}\n*Phone:* ${form.phone.trim()}\n*Email:* ${form.email.trim()}\n*UPI UTR / Ref No:* ${utrNumber.trim() || "Paid via UPI"}\n${form.requirements.trim() ? `*Requirements:* ${form.requirements.trim()}\n` : ""}\nHere is my payment confirmation screenshot. Please verify and send my tax invoice.`;

  const displayAmount = plan ? `₹${Number(plan.amount).toLocaleString("en-IN")}.00` : "₹0.00";

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="p-0 gap-0 overflow-hidden border border-border/70 bg-background sm:max-w-[780px] w-[96vw] max-h-[94vh] rounded-2xl shadow-2xl [&>button]:hidden">
        <div className="grid md:grid-cols-[270px_1fr] max-h-[94vh] overflow-y-auto md:overflow-hidden">
          {/* ========================================================== */}
          {/* LEFT BRANDED SIDEBAR (YouPI-PG style, 100% serverless!)    */}
          {/* ========================================================== */}
          <div className="relative bg-gradient-to-b from-[#6d28d9] via-[#5b21b6] to-[#4c1d95] text-white p-5 sm:p-6 flex flex-col justify-between overflow-hidden">
            {/* Subtle glow accents */}
            <div className="absolute -top-16 -right-16 w-44 h-44 rounded-full bg-white/10 blur-2xl pointer-events-none" />
            <div className="absolute -bottom-16 -left-16 w-44 h-44 rounded-full bg-fuchsia-400/20 blur-2xl pointer-events-none" />

            <div className="relative z-10 space-y-5">
              {/* Brand header */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-white/15 backdrop-blur border border-white/25 flex items-center justify-center font-extrabold text-lg shadow-inner">
                    A
                  </div>
                  <div>
                    <div className="font-bold text-sm leading-tight tracking-tight">Axenova Digital</div>
                    <div className="inline-flex items-center gap-1 mt-0.5 text-[10px] font-semibold bg-emerald-400/20 text-emerald-100 border border-emerald-300/30 px-2 py-0.5 rounded-full">
                      <BadgeCheck size={11} /> Verified UPI Checkout
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleClose(false)}
                  className="md:hidden w-8 h-8 rounded-full bg-white/15 hover:bg-white/25 flex items-center justify-center transition-colors"
                  aria-label="Close"
                >
                  <X size={16} />
                </button>
              </div>

              {/* Price Summary Card */}
              <div className="rounded-xl bg-white text-slate-900 p-4 shadow-lg">
                <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                  Price Summary
                </div>
                <div className="text-2xl font-extrabold mt-0.5 tracking-tight font-outfit">
                  {displayAmount}
                </div>
                <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-600 pt-1.5 border-t border-slate-100">
                  <span className="font-semibold truncate">{plan?.name} Plan</span>
                  <span className="text-emerald-600 font-bold shrink-0">0% Fee</span>
                </div>
              </div>

              {/* Order & Customer info chip */}
              {currentOrderId ? (
                <div className="rounded-xl bg-white/10 backdrop-blur border border-white/15 p-3 text-xs space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-white/70 text-[10px] uppercase tracking-wider font-semibold">Order ID</span>
                    <button
                      type="button"
                      onClick={handleCopyOrderId}
                      className="font-mono font-bold text-white flex items-center gap-1 hover:text-emerald-200 transition-colors"
                    >
                      {currentOrderId}
                      {copiedId ? <CheckCircle2 size={12} className="text-emerald-300" /> : <Copy size={12} />}
                    </button>
                  </div>
                  {form.name.trim() && (
                    <div className="flex items-center justify-between text-[11px] text-white/85 pt-1 border-t border-white/10">
                      <span className="truncate">{form.name.trim()}</span>
                      <span className="text-white/70 shrink-0 ml-2">{form.phone.trim()}</span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="rounded-xl bg-white/10 backdrop-blur border border-white/15 p-3 text-[11px] text-white/90 flex items-center gap-2">
                  <Zap size={15} className="text-amber-300 shrink-0" />
                  <span>Direct-to-bank UPI transfer with instant official Tax Invoice.</span>
                </div>
              )}

              {/* Live status indicator on payment step */}
              {step === "payment" && (
                <div className="rounded-xl bg-black/20 border border-white/15 p-3 text-[11px] flex items-center justify-between">
                  <span className="flex items-center gap-1.5 font-medium">
                    <Radio size={13} className="text-emerald-300 animate-pulse" />
                    {liveObserverState === "verified"
                      ? "Payment Verified"
                      : liveObserverState === "observed"
                      ? "Credit Alert Detected"
                      : "Awaiting UPI Payment"}
                  </span>
                  <span className="font-mono font-bold text-amber-200">{formatCountdown(secondsLeft)}</span>
                </div>
              )}
            </div>

            {/* Footer security line */}
            <div className="relative z-10 mt-6 pt-4 border-t border-white/15 flex items-center gap-1.5 text-[10px] text-white/75">
              <Lock size={11} />
              <span>Always-on Direct UPI · Official Tax Invoice</span>
            </div>
          </div>

          {/* ========================================================== */}
          {/* RIGHT INTERACTIVE CHECKOUT PANEL                           */}
          {/* ========================================================== */}
          <div className="p-5 sm:p-6 bg-card text-card-foreground relative flex flex-col max-h-[85vh] md:max-h-[92vh] overflow-y-auto">
            {/* Desktop close button */}
            <button
              type="button"
              onClick={() => handleClose(false)}
              className="hidden md:flex absolute top-4 right-4 w-8 h-8 rounded-full bg-secondary hover:bg-secondary/80 items-center justify-center text-muted-foreground hover:text-foreground transition-colors"
              aria-label="Close"
            >
              <X size={16} />
            </button>

            {/* Accessible titles */}
            <DialogTitle className="sr-only">Order {plan?.name} Plan</DialogTitle>
            <DialogDescription className="sr-only">
              Zero-fee direct UPI checkout for Axenova Digital
            </DialogDescription>

            {/* STEP 1: CUSTOMER DETAILS & METHOD */}
            {step === "form" && (
              <div className="space-y-4">
                <div className="pr-8">
                  <h3 className="text-lg font-extrabold font-outfit text-foreground">
                    Customer Details
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Enter your details to generate your dynamic UPI QR &amp; Tax Invoice
                  </p>
                </div>

                <form onSubmit={handleProceed} className="space-y-3">
                  <Input
                    placeholder="Full Name"
                    value={form.name}
                    onChange={(e) => handleChange("name", e.target.value)}
                    maxLength={100}
                    className="bg-secondary/40 border-border text-sm h-10"
                    required
                  />
                  <Input
                    type="email"
                    placeholder="Email Address (invoice delivery)"
                    value={form.email}
                    onChange={(e) => handleChange("email", e.target.value)}
                    maxLength={255}
                    className="bg-secondary/40 border-border text-sm h-10"
                    required
                  />
                  <Input
                    type="tel"
                    placeholder="10-Digit Mobile / WhatsApp Number"
                    value={form.phone}
                    onChange={(e) => handleChange("phone", e.target.value.replace(/\D/g, "").slice(0, 10))}
                    className="bg-secondary/40 border-border text-sm h-10"
                    required
                  />
                  <Textarea
                    placeholder="Project requirements or notes (optional)"
                    value={form.requirements}
                    onChange={(e) => handleChange("requirements", e.target.value)}
                    maxLength={1000}
                    rows={2}
                    className="bg-secondary/40 border-border resize-none text-sm"
                  />

                  {/* Payment Method Selector */}
                  <div className="pt-1">
                    <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider block mb-1.5">
                      Choose Payment Method
                    </span>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setMethodChoice("UPI")}
                        className={`flex items-center justify-center gap-1.5 rounded-xl border p-2.5 text-xs font-bold transition-all ${
                          methodChoice === "UPI"
                            ? "border-primary bg-primary/10 text-primary ring-1 ring-primary/30"
                            : "border-border bg-secondary/30 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <QrCode size={14} /> Instant UPI (0% Fee)
                      </button>
                      <button
                        type="button"
                        onClick={() => setMethodChoice("COD")}
                        className={`flex items-center justify-center gap-1.5 rounded-xl border p-2.5 text-xs font-bold transition-all ${
                          methodChoice === "COD"
                            ? "border-primary bg-primary/10 text-primary ring-1 ring-primary/30"
                            : "border-border bg-secondary/30 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <Banknote size={14} /> Pay Later / COD
                      </button>
                    </div>
                  </div>

                  <Button
                    variant="hero"
                    className="w-full h-11 font-bold shadow-lg mt-1"
                    type="submit"
                    disabled={loading}
                  >
                    {loading ? (
                      <>
                        <Loader2 size={16} className="mr-2 animate-spin" /> Generating Order...
                      </>
                    ) : methodChoice === "COD" ? (
                      <>
                        Place Pay Later Order <ArrowRight size={16} className="ml-1.5" />
                      </>
                    ) : (
                      <>
                        Continue to UPI QR <ArrowRight size={16} className="ml-1.5" />
                      </>
                    )}
                  </Button>

                  <p className="text-[11px] text-muted-foreground text-center flex items-center justify-center gap-1 pt-0.5">
                    <ShieldCheck size={13} className="text-accent" />
                    Direct bank transfer · Duplicate-UTR protected · Instant invoice
                  </p>
                </form>
              </div>
            )}

            {/* STEP 2: DYNAMIC UPI QR + APP LAUNCH + UTR CLAIM */}
            {step === "payment" && (
              <div className="space-y-3 animate-fade-in">
                <div className="pr-8">
                  <h3 className="text-lg font-extrabold font-outfit text-foreground">
                    Scan &amp; Pay with UPI
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Pay <strong>{displayAmount}</strong> using any UPI app, then enter your 12-digit UTR below
                  </p>
                </div>

                {/* QR + UPI ID Row */}
                <div className="flex flex-col sm:flex-row items-center gap-3.5 p-3.5 rounded-2xl bg-secondary/30 border border-border/70">
                  <div className="p-2 bg-white rounded-xl border shadow-sm shrink-0">
                    <img
                      src={dynamicQrCodeUrl}
                      alt="UPI Payment QR Code"
                      className="w-36 h-36 sm:w-32 sm:h-32 object-contain"
                      loading="eager"
                    />
                  </div>
                  <div className="flex-1 w-full space-y-2.5 text-center sm:text-left">
                    <div className="text-[11px] text-muted-foreground font-medium">
                      GPay · PhonePe · Paytm · BHIM · Cred
                    </div>

                    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-background border border-border/80">
                      <div className="text-left min-w-0">
                        <span className="text-[9px] uppercase tracking-wider text-muted-foreground block font-semibold">
                          UPI ID
                        </span>
                        <span className="font-mono font-bold text-xs text-foreground select-all truncate block">
                          {CONTACT_INFO.upi.id}
                        </span>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={handleCopyUpi}
                        className="h-7 px-2.5 text-[11px] font-semibold shrink-0 gap-1"
                      >
                        {copiedUpi ? (
                          <>
                            <CheckCircle2 size={12} className="text-accent" /> Copied
                          </>
                        ) : (
                          <>
                            <Copy size={12} /> Copy
                          </>
                        )}
                      </Button>
                    </div>

                    <a
                      href={upiIntentUrl}
                      className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-primary/15 hover:bg-primary/25 text-primary border border-primary/25 text-xs font-bold transition-colors"
                    >
                      <Smartphone size={14} />
                      Open UPI App ({plan?.price})
                    </a>
                  </div>
                </div>

                {/* UTR Verification Form */}
                <form
                  onSubmit={handleSubmitUtr}
                  className="space-y-2.5 p-3.5 rounded-2xl bg-secondary/40 border border-border/70"
                >
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-bold text-foreground flex items-center gap-1.5">
                      <Sparkles size={13} className="text-primary" />
                      Enter 12-Digit UPI Ref / UTR
                    </label>
                    <span className="text-[10px] text-accent font-semibold flex items-center gap-0.5">
                      <ShieldCheck size={12} /> Protected
                    </span>
                  </div>

                  <Input
                    type="text"
                    placeholder="e.g. 423984719283"
                    value={utrNumber}
                    onChange={(e) => {
                      setUtrError("");
                      setUtrNumber(e.target.value.replace(/[^a-zA-Z0-9]/g, "").slice(0, 22));
                    }}
                    className={`bg-background border-border text-sm font-mono tracking-wider h-10 ${
                      utrError ? "border-destructive ring-1 ring-destructive/40" : ""
                    }`}
                    required
                  />

                  {utrError && (
                    <p className="text-[11px] text-destructive font-medium">{utrError}</p>
                  )}

                  <p className="text-[11px] text-muted-foreground flex items-start gap-1">
                    <HelpCircle size={12} className="shrink-0 mt-0.5 text-primary" />
                    <span>
                      Found on your UPI payment receipt as <strong>UPI Ref No. / UTR / RRN</strong>.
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
                        <Loader2 size={14} className="animate-spin" /> Submitting Reference...
                      </>
                    ) : (
                      <>
                        <ShieldCheck size={15} /> I Have Paid — Submit UTR
                      </>
                    )}
                  </Button>
                </form>

                <div className="flex items-center justify-between pt-0.5">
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
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {/* STEP 3: CONFIRMED / VERIFYING */}
            {step === "confirmed" && (
              <div className="flex flex-col items-center text-center py-2 space-y-3.5 animate-fade-in">
                <div
                  className={`w-14 h-14 rounded-full border-2 flex items-center justify-center shadow-lg ${
                    isVerifiedOrder
                      ? "bg-emerald-500/15 border-emerald-500/40 text-emerald-400"
                      : isObservedOrder
                      ? "bg-sky-500/15 border-sky-500/40 text-sky-400"
                      : isCodOrder
                      ? "bg-indigo-500/15 border-indigo-500/40 text-indigo-400"
                      : "bg-amber-500/15 border-amber-500/40 text-amber-400"
                  }`}
                >
                  {isVerifiedOrder ? (
                    <CheckCircle2 size={32} />
                  ) : isCodOrder ? (
                    <Banknote size={30} />
                  ) : (
                    <Clock size={30} />
                  )}
                </div>

                <div>
                  <h3 className="text-lg font-extrabold text-foreground font-outfit">
                    {isVerifiedOrder
                      ? "Payment Verified!"
                      : isObservedOrder
                      ? "Payment Alert Detected"
                      : isCodOrder
                      ? "Pay Later Order Placed"
                      : "Payment Under Verification"}
                  </h3>
                  <p className="text-xs text-muted-foreground mt-1 max-w-sm mx-auto leading-relaxed">
                    {statusMessage ||
                      `Thank you, ${form.name}! Your order for the ${plan?.name} Plan has been recorded.`}
                  </p>
                </div>

                {/* Summary Box */}
                <div className="w-full p-3.5 rounded-2xl bg-secondary/40 border border-border/70 text-left space-y-2 text-xs">
                  <div className="flex justify-between items-center pb-1.5 border-b border-border/50">
                    <span className="text-muted-foreground">Order ID</span>
                    <span className="font-mono font-bold text-primary">{currentOrderId}</span>
                  </div>
                  <div className="flex justify-between items-center pb-1.5 border-b border-border/50">
                    <span className="text-muted-foreground">Amount</span>
                    <span className="font-bold text-foreground">{plan?.price}</span>
                  </div>
                  {utrNumber && !isCodOrder && (
                    <div className="flex justify-between items-center pb-1.5 border-b border-border/50">
                      <span className="text-muted-foreground">UTR Reference</span>
                      <span className="font-mono font-bold text-foreground">{utrNumber}</span>
                    </div>
                  )}
                  <div className="flex justify-between items-center">
                    <span className="text-muted-foreground">Status</span>
                    <span
                      className={`font-semibold px-2 py-0.5 rounded-full border text-[11px] ${
                        isVerifiedOrder
                          ? "text-emerald-400 bg-emerald-500/10 border-emerald-500/30"
                          : isObservedOrder
                          ? "text-sky-400 bg-sky-500/10 border-sky-500/30"
                          : isCodOrder
                          ? "text-indigo-400 bg-indigo-500/10 border-indigo-500/30"
                          : "text-amber-400 bg-amber-500/10 border-amber-500/30"
                      }`}
                    >
                      {isVerifiedOrder
                        ? "● Verified & Paid"
                        : isObservedOrder
                        ? "● Alert Observed (Reconciling)"
                        : isCodOrder
                        ? "● Pay Later / COD"
                        : "● Verification Pending"}
                    </span>
                  </div>
                </div>

                {/* Email Notice */}
                <div className="w-full p-3 rounded-xl bg-primary/10 border border-primary/20 text-[11px] text-primary flex items-start gap-2 text-left leading-relaxed">
                  <Mail size={15} className="shrink-0 mt-0.5" />
                  <span>
                    {isVerifiedOrder ? (
                      <>
                        Your payment is confirmed! Download your official <strong>Tax Invoice PDF</strong> below anytime.
                      </>
                    ) : isCodOrder ? (
                      <>
                        We received your request and will reach out shortly on <strong>{form.phone}</strong>.
                      </>
                    ) : (
                      <>
                        Your official <strong>Tax Invoice PDF</strong> will be emailed to{" "}
                        <strong className="underline">{form.email}</strong> after bank verification. You can also download a copy now.
                      </>
                    )}
                  </span>
                </div>

                {/* Actions */}
                <div className="w-full space-y-2 pt-0.5">
                  <div className="grid grid-cols-2 gap-2">
                    <Button
                      type="button"
                      variant="hero"
                      size="sm"
                      className="w-full text-xs font-bold gap-1.5 shadow-md"
                      onClick={() => {
                        if (!plan) return;
                        downloadInvoicePDF(buildInvoiceData(outcomeStatus));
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
                      className="w-full text-xs font-semibold gap-1.5"
                      onClick={() => {
                        if (!plan) return;
                        openPrintableInvoice(buildInvoiceData(outcomeStatus));
                      }}
                    >
                      <FileText size={14} /> View Invoice
                    </Button>
                  </div>

                  <a
                    href={getWhatsAppLink(whatsappMessage)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="w-full flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-[#25D366] hover:bg-[#20bd5a] text-white text-xs font-bold shadow-md shadow-[#25D366]/20 transition-all"
                  >
                    <MessageCircle size={15} />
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
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default OrderDialog;
