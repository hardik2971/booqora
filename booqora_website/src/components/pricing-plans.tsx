"use client";

import { useEffect, useState } from "react";
import { Check, Minus, Sparkles } from "lucide-react";
import { PrimaryButton, GhostButton } from "@/components/ui-kit";
import { site } from "@/lib/site";
import { cn } from "@/lib/utils";

// Plans are read live from the platform's public plan list (Firestore `plans`, readable by
// anyone; written only by the platform owner in Platform admin). Nothing here is hard-coded.
const FIRESTORE = "https://firestore.googleapis.com/v1/projects/booqora-infidec/databases/(default)/documents";

type Plan = {
  id: string;
  name: string;
  description: string;
  sort: number;
  free: boolean;
  currency: string;
  prices: { month: number; year: number };
  limits: { members: number; products: number };
  features: { onlineStore: boolean; onlinePayments: boolean };
  highlights: string[];
};
type Config = { enabled: boolean; trialDays: number; trialPlanId: string; currency: string };
type Interval = "month" | "year";

// ------------------------------------------------------------------ Firestore REST decoding
type FsValue = Record<string, unknown>;
function decode(v: FsValue | undefined): unknown {
  if (!v) return undefined;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return v.timestampValue;
  if ("arrayValue" in v) return (((v.arrayValue as { values?: FsValue[] }).values) ?? []).map(decode);
  if ("mapValue" in v) return decodeFields((v.mapValue as { fields?: Record<string, FsValue> }).fields);
  return undefined;
}
function decodeFields(f: Record<string, FsValue> | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(f ?? {}).map(([k, v]) => [k, decode(v)]));
}
const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

function toPlan(id: string, d: Record<string, unknown>, currency: string): Plan | null {
  if (d.active === false || typeof d.name !== "string" || !d.name) return null;
  const prices = obj(d.prices), limits = obj(d.limits), features = obj(d.features);
  return {
    id,
    name: d.name,
    description: typeof d.description === "string" ? d.description : "",
    sort: num(d.sort),
    free: d.free === true,
    currency: typeof d.currency === "string" && d.currency ? d.currency : currency,
    prices: { month: num(prices.month), year: num(prices.year) },
    limits: { members: num(limits.members, -1), products: num(limits.products, -1) },
    features: { onlineStore: features.onlineStore !== false, onlinePayments: features.onlinePayments !== false },
    highlights: Array.isArray(d.highlights) ? d.highlights.filter((h): h is string => typeof h === "string" && !!h) : [],
  };
}

async function loadPricing(): Promise<{ plans: Plan[]; config: Config }> {
  // batchGet reports a missing settings document as "missing" instead of a 404 in the console.
  const [plansRes, cfgRes] = await Promise.all([
    fetch(`${FIRESTORE}/plans?pageSize=100`),
    fetch(`${FIRESTORE}:batchGet`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ documents: [`${FIRESTORE.replace("https://firestore.googleapis.com/v1/", "")}/platform/billing`] }),
    }),
  ]);
  if (!plansRes.ok) throw new Error(`plans ${plansRes.status}`);
  const found = cfgRes.ok ? ((await cfgRes.json()) as { found?: { fields?: Record<string, FsValue> } }[])[0]?.found : undefined;
  const c = decodeFields(found?.fields);
  const config: Config = {
    enabled: c.enabled === true,
    trialDays: num(c.trialDays),
    trialPlanId: typeof c.trialPlanId === "string" ? c.trialPlanId : "",
    currency: typeof c.currency === "string" && c.currency ? c.currency : "INR",
  };
  const docs = (((await plansRes.json()) as { documents?: { name: string; fields?: Record<string, FsValue> }[] }).documents) ?? [];
  const plans = docs
    .map((doc) => toPlan(doc.name.split("/").pop() ?? "", decodeFields(doc.fields), config.currency))
    .filter((p): p is Plan => p !== null)
    .sort((a, b) => a.sort - b.sort || a.prices.month - b.prices.month);
  return { plans, config };
}

// ------------------------------------------------------------------ formatting
function money(amount: number, currency: string) {
  const whole = Math.abs(amount % 1) < 0.005;
  try {
    return new Intl.NumberFormat(currency === "INR" ? "en-IN" : "en", {
      style: "currency",
      currency,
      maximumFractionDigits: whole ? 0 : 2,
      minimumFractionDigits: whole ? 0 : 2,
    }).format(amount);
  } catch {
    return `${currency} ${amount}`;
  }
}
const limitText = (n: number, noun: string) => (n < 0 ? `Unlimited ${noun}s` : `${n} ${noun}${n === 1 ? "" : "s"}`);
const yearlySaving = (p: Plan) =>
  p.prices.month > 0 && p.prices.year > 0 ? Math.round((1 - p.prices.year / (p.prices.month * 12)) * 100) : 0;

// ------------------------------------------------------------------ component
export function PricingPlans() {
  const [state, setState] = useState<{ status: "loading" } | { status: "error" } | { status: "ready"; plans: Plan[]; config: Config }>({
    status: "loading",
  });
  const [interval, setPeriod] = useState<Interval>("month");

  useEffect(() => {
    let alive = true;
    loadPricing()
      .then((r) => alive && setState({ status: "ready", ...r }))
      .catch(() => alive && setState({ status: "error" }));
    return () => {
      alive = false;
    };
  }, []);

  const plans = state.status === "ready" ? state.plans : [];
  const hasYearly = plans.some((p) => p.prices.year > 0);
  const hasMonthly = plans.some((p) => p.prices.month > 0);
  const bestSaving = Math.max(0, ...plans.map(yearlySaving));
  // A price list with only yearly prices starts on yearly.
  const shown: Interval = !hasMonthly && hasYearly ? "year" : interval;

  if (state.status === "loading") {
    return (
      <div className="grid gap-6 md:grid-cols-3" aria-busy="true" aria-label="Loading plans">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-[30rem] animate-pulse rounded-[2rem] bg-white/70 ring-1 ring-line" />
        ))}
      </div>
    );
  }

  if (state.status === "error" || plans.length === 0) {
    return (
      <div className="mx-auto max-w-2xl rounded-[2rem] bg-white p-10 text-center shadow-[0_30px_70px_-40px_rgba(28,9,56,0.4)] ring-1 ring-line">
        <h2 className="text-2xl font-extrabold text-ink">{state.status === "error" ? "Plans could not be loaded" : "Plans are coming soon"}</h2>
        <p className="mt-4 text-lg leading-8 text-ink-soft">
          {state.status === "error"
            ? "Please refresh the page in a moment. You can also create your workspace now or ask us about pricing."
            : "You can create your workspace today. Get in touch and we will tell you about pricing for your business."}
        </p>
        <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
          <PrimaryButton href={site.signupUrl}>Create your workspace</PrimaryButton>
          <GhostButton href="/contact">Contact us</GhostButton>
        </div>
      </div>
    );
  }

  const { config } = state;
  const trialPlan = config.enabled && config.trialDays > 0 ? plans.find((p) => p.id === config.trialPlanId) : undefined;
  const cols = plans.length >= 3 ? "lg:grid-cols-3" : plans.length === 2 ? "md:grid-cols-2 max-w-4xl mx-auto" : "max-w-md mx-auto";
  const featured = plans.length >= 2 ? (trialPlan ?? plans.filter((p) => !p.free)[0])?.id : undefined;

  return (
    <div>
      <div className="flex flex-col items-center gap-4">
        {trialPlan && (
          <p className="inline-flex items-center gap-2 rounded-full bg-haze px-4 py-2 text-sm font-semibold text-violet ring-1 ring-lavender/50">
            <Sparkles className="size-4" aria-hidden />
            Every new workspace starts with a {config.trialDays}-day free trial of {trialPlan.name}. No card needed to start.
          </p>
        )}
        {hasMonthly && hasYearly && (
          <div role="radiogroup" aria-label="Billing period" className="inline-flex rounded-full bg-white p-1 shadow-sm ring-1 ring-line">
            {(["month", "year"] as const).map((iv) => (
              <button
                key={iv}
                type="button"
                role="radio"
                aria-checked={shown === iv}
                onClick={() => setPeriod(iv)}
                className={cn(
                  "rounded-full px-5 py-2 text-sm font-bold transition",
                  shown === iv ? "bg-gradient-to-br from-violet-bright to-indigo text-white shadow" : "text-ink-soft hover:text-ink",
                )}
              >
                {iv === "month" ? "Monthly" : "Yearly"}
                {iv === "year" && bestSaving > 0 && <span className={cn("ml-1.5", shown === iv ? "text-white/80" : "text-violet")}>save up to {bestSaving}%</span>}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className={cn("mt-10 grid items-stretch gap-6", cols)}>
        {plans.map((p) => (
          <PlanCard key={p.id} plan={p} interval={shown} featured={p.id === featured} trial={trialPlan?.id === p.id ? config.trialDays : 0} />
        ))}
      </div>
      <p className="mt-6 text-center text-sm text-mute">Prices in {plans[0].currency}. Taxes may apply.</p>
    </div>
  );
}

function PlanCard({ plan: p, interval, featured, trial }: { plan: Plan; interval: Interval; featured: boolean; trial: number }) {
  // Use the chosen period when the plan has a price for it, otherwise its other price.
  const iv: Interval = p.free ? interval : p.prices[interval] > 0 ? interval : interval === "month" ? "year" : "month";
  const price = p.prices[iv];
  const saving = yearlySaving(p);
  const rows: { on: boolean; text: string }[] = [
    { on: true, text: limitText(p.limits.members, "team member") },
    { on: true, text: limitText(p.limits.products, "product") },
    { on: p.features.onlineStore, text: p.features.onlineStore ? "Online store bookings" : "No online store bookings" },
    { on: p.features.onlinePayments, text: p.features.onlinePayments ? "Online payments from customers" : "No online payments" },
    ...p.highlights.map((h) => ({ on: true, text: h })),
  ];
  return (
    <div
      className={cn(
        "relative flex flex-col rounded-[2rem] p-8",
        featured
          ? "bg-night text-white shadow-[0_40px_80px_-40px_rgba(100,49,221,0.9)] ring-2 ring-violet-bright"
          : "bg-white text-ink shadow-[0_30px_70px_-40px_rgba(28,9,56,0.35)] ring-1 ring-line",
      )}
    >
      {featured && (
        <span className="absolute -top-3.5 left-8 rounded-full bg-gradient-to-br from-violet-bright to-rose px-3.5 py-1 text-xs font-bold tracking-wider text-white uppercase">
          Most popular
        </span>
      )}
      <h3 className="text-xl font-extrabold">{p.name}</h3>
      {p.description && <p className={cn("mt-2 text-[0.95rem] leading-6", featured ? "text-white/70" : "text-ink-soft")}>{p.description}</p>}
      <div className="mt-6 flex items-baseline gap-2">
        <span className="text-4xl font-extrabold tracking-tight">{p.free ? "Free" : money(price, p.currency)}</span>
        {!p.free && <span className={featured ? "text-white/60" : "text-mute"}>/ {iv}</span>}
      </div>
      <p className={cn("mt-1 h-5 text-sm", featured ? "text-white/60" : "text-mute")}>
        {p.free
          ? "Free forever"
          : iv === "year"
            ? `about ${money(Math.round(price / 12), p.currency)} a month, billed yearly${saving > 0 ? ` · save ${saving}%` : ""}`
            : interval === "year" && p.prices.year <= 0
              ? "Billed monthly only"
              : interval === "month" && iv === "month"
                ? "Billed monthly"
                : ""}
      </p>
      <ul className="mt-7 flex-1 space-y-3">
        {rows.map((r, i) => (
          <li key={i} className={cn("flex items-start gap-3 text-[0.97rem]", !r.on && (featured ? "text-white/45" : "text-mute"))}>
            {r.on ? (
              <Check className={cn("mt-0.5 size-5 shrink-0", featured ? "text-lavender" : "text-violet")} aria-hidden />
            ) : (
              <Minus className="mt-0.5 size-5 shrink-0" aria-hidden />
            )}
            {r.text}
          </li>
        ))}
      </ul>
      <div className="mt-8">
        {featured ? (
          <PrimaryButton href={site.signupUrl} className="w-full justify-center">
            {trial > 0 ? `Start ${trial}-day free trial` : "Create your workspace"}
          </PrimaryButton>
        ) : (
          <GhostButton href={site.signupUrl} className="w-full justify-center">
            {trial > 0 ? `Start ${trial}-day free trial` : p.free ? "Start for free" : "Create your workspace"}
          </GhostButton>
        )}
      </div>
    </div>
  );
}
