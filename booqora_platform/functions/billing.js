// Booqora subscription plans — the platform owner's income.
//
// Two money flows that never mix:
//   • Plan fees: each rental business (workspace) pays the PLATFORM OWNER through the platform
//     owner's own Stripe or Razorpay account (keys in platformSecrets/billing, set by the
//     super-admin in Platform admin → Billing settings).
//   • Bookings: customers pay the rental business through the business's own keys
//     (paymentAccounts/{wid}, see index.js). This file never touches those.
//
// Everything is decided on the server:
//   billing/{wid}   the workspace's plan, status, limits and features. Written ONLY here.
//   usage/{wid}     counters for the plan limits, kept exact by firestore.rules.
//   firestore.rules refuses writes over a limit, and all writes once a plan has lapsed.
//
// The super-admin is a Firebase Auth user with the custom claim platformAdmin=true, granted only
// from the command line (scripts/set-platform-admin.mjs). No account gets it automatically.
import './options.js';
import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { onDocumentCreated, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions/v2';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import crypto from 'node:crypto';

const db = () => getFirestore();
const DAY = 86400000;

// Gateway API hosts. They can be pointed at a local fake gateway ONLY inside the emulator.
const EMULATOR = process.env.FUNCTIONS_EMULATOR === 'true';
const STRIPE_API = (EMULATOR && process.env.BILLING_STRIPE_API) || 'https://api.stripe.com';
const RAZORPAY_API = (EMULATOR && process.env.BILLING_RAZORPAY_API) || 'https://api.razorpay.com';

export const GATEWAYS = { stripe: 'Stripe', razorpay: 'Razorpay' };
const INTERVALS = ['month', 'year'];
const STATUSES = ['trialing', 'active', 'past_due', 'expired', 'complimentary'];
const LIMIT_KEYS = ['members', 'products'];
const FEATURE_KEYS = ['onlineStore', 'onlinePayments'];
const UNLIMITED = { members: -1, products: -1 };
const ALL_FEATURES = { onlineStore: true, onlinePayments: true };
const ZERO_DECIMAL = new Set(['JPY', 'HUF', 'TWD', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'XAF', 'XOF']);
const DEFAULT_RETURN = ['https://booqora-platform.web.app', 'https://booqora-platform.firebaseapp.com', 'http://localhost', 'http://127.0.0.1'];

// ---------------------------------------------------------------- helpers
const toMillis = (v) => (v?.toMillis ? v.toMillis() : v instanceof Date ? v.getTime() : typeof v === 'number' ? v : v ? Date.parse(v) || 0 : 0);
const iso = (v) => (toMillis(v) ? new Date(toMillis(v)).toISOString() : null);
const tsFromUnix = (s) => (Number(s) > 0 ? Timestamp.fromMillis(Number(s) * 1000) : null);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const minorOf = (amount, cur) => (ZERO_DECIMAL.has(cur) ? Math.round(amount) : Math.round(round2(amount) * 100));
const fromMinor = (minor, cur) => (ZERO_DECIMAL.has(String(cur).toUpperCase()) ? Number(minor) || 0 : round2((Number(minor) || 0) / 100));
const fail = (code, msg) => new HttpsError(code, msg);

/** Server copy of the rule in firestore.rules: may this workspace write right now? */
export function planActive(b, now = Date.now()) {
  if (!b) return true; // subscriptions not switched on for this workspace
  if (['active', 'complimentary', 'past_due'].includes(b.status)) return true;
  return b.status === 'trialing' && toMillis(b.trialEndsAt) > now;
}

/** Is a plan feature (onlineStore, onlinePayments) available to this workspace now? */
export function featureOn(b, feature) {
  if (!b) return true;
  return planActive(b) && b.features?.[feature] !== false;
}

export async function loadBilling(wid) {
  const s = await db().doc(`billing/${wid}`).get();
  return s.exists ? s.data() : null;
}

async function loadConfig() {
  const s = await db().doc('platform/billing').get();
  return { enabled: false, gateway: 'stripe', currency: 'INR', trialDays: 14, trialPlanId: '', fallbackPlanId: '', appUrl: '', companyName: 'Booqora', ...(s.exists ? s.data() : {}) };
}

async function loadSecrets() {
  const s = await db().doc('platformSecrets/billing').get();
  return s.exists ? s.data() : {};
}

async function loadPlan(id) {
  if (!id || typeof id !== 'string') return null;
  const s = await db().doc(`plans/${id}`).get();
  return s.exists ? { id: s.id, ...s.data() } : null;
}

const planPrice = (plan, interval) => Number(plan?.prices?.[interval]) || 0;
const isFreePlan = (plan) => !!plan && INTERVALS.every((i) => planPrice(plan, i) === 0);
const limitsOf = (plan) => Object.fromEntries(LIMIT_KEYS.map((k) => [k, Number.isInteger(plan?.limits?.[k]) ? plan.limits[k] : -1]));
const featuresOf = (plan) => Object.fromEntries(FEATURE_KEYS.map((k) => [k, plan?.features?.[k] !== false]));

function gatewayKeys(secrets, gateway) {
  const k = secrets?.[gateway] || {};
  if (gateway === 'stripe') return k.secretKey ? k : null;
  if (gateway === 'razorpay') return k.keyId && k.keySecret ? k : null;
  return null;
}

const modeOf = (gateway, k) => {
  if (!k) return 'test';
  if (gateway === 'stripe') return /^(sk|rk)_live/.test(k.secretKey) ? 'live' : 'test';
  return String(k.keyId).startsWith('rzp_live') ? 'live' : 'test';
};

function checkReturnUrl(url, cfg) {
  const allowed = [...DEFAULT_RETURN, ...(cfg.appUrl ? [String(cfg.appUrl).replace(/\/+$/, '')] : [])];
  if (typeof url !== 'string' || !allowed.some((o) => url === o || url.startsWith(`${o}/`) || url.startsWith(`${o}:`))) {
    throw fail('invalid-argument', 'This return address is not allowed. Set the app address in Platform admin → Billing settings.');
  }
  return url.split('?')[0].split('#')[0];
}

// ---------------------------------------------------------------- gateway APIs
function formEncode(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') formEncode(v, key, out);
    else out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return out;
}

async function stripeApi(k, method, path, params) {
  const q = params ? formEncode(params).join('&') : '';
  const url = `${STRIPE_API}/v1${path}${method === 'GET' && q ? `?${q}` : ''}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${k.secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: method === 'GET' ? undefined : q,
    });
  } catch (e) {
    throw fail('unavailable', 'Stripe could not be reached. Try again.');
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) throw fail('failed-precondition', 'Stripe rejected the platform secret key. Check Platform admin → Billing settings.');
    throw fail('failed-precondition', `Stripe: ${j?.error?.message || res.status}`);
  }
  return j;
}

const rzAuth = (k) => `Basic ${Buffer.from(`${k.keyId}:${k.keySecret}`).toString('base64')}`;

async function razorpayApi(k, method, path, body) {
  let res;
  try {
    res = await fetch(`${RAZORPAY_API}/v1${path}`, {
      method,
      headers: { Authorization: rzAuth(k), 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw fail('unavailable', 'Razorpay could not be reached. Try again.');
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) throw fail('failed-precondition', 'Razorpay rejected the platform keys. Check Platform admin → Billing settings.');
    throw fail('failed-precondition', `Razorpay: ${j?.error?.description || res.status}`);
  }
  return j;
}

/** Checks the platform owner's keys before they are saved. */
async function testGatewayKeys(gateway, k) {
  if (gateway === 'stripe') {
    await stripeApi(k, 'GET', '/balance').catch((e) => {
      throw fail('invalid-argument', e.message.includes('rejected') ? 'Stripe rejected this secret key.' : e.message);
    });
  } else {
    await razorpayApi(k, 'GET', '/plans?count=1').catch((e) => {
      throw fail('invalid-argument', e.message.includes('rejected')
        ? 'Razorpay rejected these keys. Check the Key ID and Key Secret.'
        : `${e.message}. Make sure Subscriptions are enabled on your Razorpay account.`);
    });
  }
}

/** The gateway's price (Stripe) or plan (Razorpay) for a plan at its current price. Created once. */
async function gatewayPriceRef(gateway, k, plan, interval, currency) {
  const amount = planPrice(plan, interval);
  const mode = modeOf(gateway, k);
  const minor = minorOf(amount, currency);
  const refKey = `${gateway}_${mode}_${plan.id}_${interval}_${minor}_${currency}`;
  const refsRef = db().doc('platformSecrets/gatewayRefs');
  const refs = (await refsRef.get()).data() || {};
  if (refs[refKey]) return refs[refKey];
  let id;
  if (gateway === 'stripe') {
    const productKey = `stripe_${mode}_${plan.id}_product`;
    let productId = refs[productKey];
    if (!productId) {
      const p = await stripeApi(k, 'POST', '/products', { name: `${plan.name} plan`, metadata: { planId: plan.id } });
      productId = p.id;
      await refsRef.set({ [productKey]: productId }, { merge: true });
    }
    const price = await stripeApi(k, 'POST', '/prices', {
      product: productId, currency: currency.toLowerCase(), unit_amount: minor,
      recurring: { interval }, metadata: { planId: plan.id, interval },
    });
    id = price.id;
  } else {
    const p = await razorpayApi(k, 'POST', '/plans', {
      period: interval === 'year' ? 'yearly' : 'monthly', interval: 1,
      item: { name: `${plan.name} plan (${interval === 'year' ? 'yearly' : 'monthly'})`.slice(0, 100), amount: minor, currency },
      notes: { planId: plan.id, interval },
    });
    id = p.id;
  }
  await refsRef.set({ [refKey]: id }, { merge: true });
  return id;
}

// ---------------------------------------------------------------- subscription state
/** Gateway subscription → one shape. status: active | past_due | pending | ended. */
function normalizeStripe(sub) {
  const item = sub.items?.data?.[0] || {};
  const map = { active: 'active', trialing: 'active', past_due: 'past_due', unpaid: 'ended', canceled: 'ended', incomplete_expired: 'ended', incomplete: 'pending', paused: 'ended' };
  const price = item.price || item.plan || {};
  return {
    id: sub.id,
    gateway: 'stripe',
    status: map[sub.status] || 'pending',
    workspaceId: sub.metadata?.workspaceId || '',
    planId: sub.metadata?.planId || price.metadata?.planId || '',
    interval: price.recurring?.interval || price.interval || sub.metadata?.interval || 'month',
    periodStart: tsFromUnix(sub.current_period_start ?? item.current_period_start),
    periodEnd: tsFromUnix(sub.current_period_end ?? item.current_period_end),
    cancelAtPeriodEnd: sub.cancel_at_period_end === true || !!sub.cancel_at,
    customerId: typeof sub.customer === 'string' ? sub.customer : sub.customer?.id || null,
    amount: fromMinor(price.unit_amount ?? price.amount, price.currency || 'usd'),
    currency: String(price.currency || '').toUpperCase(),
    replaces: sub.metadata?.replaces || '',
  };
}

function normalizeRazorpay(sub, plan) {
  const map = { active: 'active', pending: 'past_due', halted: 'ended', cancelled: 'ended', completed: 'ended', expired: 'ended', created: 'pending', authenticated: 'pending', paused: 'ended' };
  return {
    id: sub.id,
    gateway: 'razorpay',
    status: map[sub.status] || 'pending',
    workspaceId: sub.notes?.workspaceId || '',
    planId: sub.notes?.planId || '',
    interval: sub.notes?.interval === 'year' ? 'year' : 'month',
    periodStart: tsFromUnix(sub.current_start),
    periodEnd: tsFromUnix(sub.current_end),
    cancelAtPeriodEnd: null, // Razorpay does not report it; kept from our own cancel call
    customerId: sub.customer_id || null,
    amount: plan ? fromMinor(plan.item?.amount, plan.item?.currency) : null,
    currency: plan ? String(plan.item?.currency || '').toUpperCase() : null,
    replaces: sub.notes?.replaces || '',
  };
}

async function fetchSubscription(gateway, k, id) {
  if (gateway === 'stripe') return normalizeStripe(await stripeApi(k, 'GET', `/subscriptions/${id}`));
  const sub = await razorpayApi(k, 'GET', `/subscriptions/${id}`);
  const plan = sub.plan_id ? await razorpayApi(k, 'GET', `/plans/${sub.plan_id}`).catch(() => null) : null;
  return normalizeRazorpay(sub, plan);
}

/** What a workspace falls back to when a paid plan or trial ends: the free plan, else expired. */
async function fallbackState(cfg, reason, preferPlanId = null) {
  const chosen = preferPlanId ? await loadPlan(preferPlanId) : null;
  const free = chosen && chosen.active !== false && isFreePlan(chosen) ? chosen : await loadPlan(cfg.fallbackPlanId);
  const base = {
    gateway: null, subscriptionId: null, pendingSubscriptionId: null, interval: null, currentPeriodEnd: null, currentPeriodStart: null,
    cancelAtPeriodEnd: false, amount: 0, pendingPlanId: null, endedReason: reason, updatedAt: FieldValue.serverTimestamp(),
  };
  if (free && free.active !== false && isFreePlan(free)) {
    return { ...base, status: 'active', planId: free.id, planName: free.name, limits: limitsOf(free), features: featuresOf(free) };
  }
  return { ...base, status: 'expired', planId: null, planName: '' };
}

/**
 * Applies a gateway subscription to billing/{wid}. Safe to call any number of times, in any
 * order (webhooks, the return page, the daily job): it always uses the subscription's live state.
 */
async function applySubscription(wid, sub, keys) {
  if (sub.workspaceId && sub.workspaceId !== wid) throw fail('permission-denied', 'This subscription belongs to another workspace.');
  const cfg = await loadConfig();
  const ref = db().doc(`billing/${wid}`);
  let cancelOld = null;
  const out = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const b = snap.exists ? snap.data() : {};
    const isCurrent = b.subscriptionId === sub.id;
    const isPending = b.pendingSubscriptionId === sub.id || (!b.subscriptionId && !isCurrent);
    if (b.status === 'complimentary' && !isCurrent) return { ignored: 'complimentary' };

    if (sub.status === 'ended') {
      if (!isCurrent) {
        if (b.pendingSubscriptionId === sub.id) tx.set(ref, { pendingSubscriptionId: null, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return { ignored: 'stale' };
      }
      tx.set(ref, await fallbackState(cfg, 'subscription_ended', b.pendingPlanId), { merge: true });
      return { status: 'ended' };
    }
    if (sub.status === 'pending') return { status: 'pending' };
    if (!isCurrent && !isPending && sub.replaces !== b.subscriptionId) return { ignored: 'unknown' };

    const plan = await loadPlan(sub.planId);
    if (!plan) throw fail('failed-precondition', 'The subscribed plan no longer exists.');
    if (!isCurrent && b.subscriptionId && b.gateway) cancelOld = { gateway: b.gateway, id: b.subscriptionId };
    tx.set(ref, {
      status: sub.status, planId: plan.id, planName: plan.name, interval: sub.interval,
      limits: limitsOf(plan), features: featuresOf(plan),
      gateway: sub.gateway, subscriptionId: sub.id, pendingSubscriptionId: null,
      customerId: sub.customerId || b.customerId || null,
      currentPeriodStart: sub.periodStart || (isCurrent ? b.currentPeriodStart : null) || null,
      currentPeriodEnd: sub.periodEnd || b.currentPeriodEnd || null,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd ?? (isCurrent ? b.cancelAtPeriodEnd === true : false),
      amount: sub.amount ?? planPrice(plan, sub.interval), currency: sub.currency || plan.currency || cfg.currency,
      pendingPlanId: isCurrent ? b.pendingPlanId || null : null,
      trialEndsAt: b.trialEndsAt || null, endedReason: null,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { status: sub.status, planId: plan.id };
  });
  // Razorpay plan change: the old subscription stops once the new one is paid.
  if (cancelOld && cancelOld.id !== sub.id && keys) {
    try {
      if (cancelOld.gateway === 'razorpay') await razorpayApi(keys, 'POST', `/subscriptions/${cancelOld.id}/cancel`, { cancel_at_cycle_end: 0 });
      else await stripeApi(keys, 'DELETE', `/subscriptions/${cancelOld.id}`);
    } catch (e) {
      logger.error('could not cancel the replaced subscription', { wid, id: cancelOld.id, e: e.message });
    }
  }
  await syncInvoices(wid, sub, keys).catch((e) => logger.warn('invoice sync failed', e.message));
  return out;
}

/** Copies the subscription's invoices into billingInvoices (the platform owner's income ledger). */
async function syncInvoices(wid, sub, k) {
  if (!k) return;
  const rows = [];
  if (sub.gateway === 'stripe') {
    const list = await stripeApi(k, 'GET', '/invoices', { subscription: sub.id, limit: 24 });
    for (const inv of list.data || []) {
      rows.push({
        raw: inv,
        id: `stripe_${inv.id}`, invoiceId: inv.id, number: inv.number || '', status: inv.status === 'paid' ? 'paid' : inv.status || 'open',
        amount: fromMinor(inv.status === 'paid' ? inv.amount_paid : inv.amount_due, inv.currency), currency: String(inv.currency || '').toUpperCase(),
        paidAt: tsFromUnix(inv.status_transitions?.paid_at), createdAt: tsFromUnix(inv.created), url: inv.hosted_invoice_url || null,
      });
    }
  } else {
    const list = await razorpayApi(k, 'GET', `/invoices?subscription_id=${encodeURIComponent(sub.id)}&count=24`);
    for (const inv of list.items || []) {
      rows.push({
        raw: inv,
        id: `razorpay_${inv.id}`, invoiceId: inv.id, number: inv.receipt || inv.id, status: inv.status === 'paid' ? 'paid' : inv.status || 'issued',
        amount: fromMinor(inv.status === 'paid' ? inv.amount_paid : inv.amount, inv.currency), currency: String(inv.currency || '').toUpperCase(),
        paidAt: tsFromUnix(inv.paid_at), createdAt: tsFromUnix(inv.created_at), url: inv.short_url || null,
      });
    }
  }
  if (!rows.length) return;
  // Payment method of each paid invoice, looked up once (best effort: never blocks the sync).
  const known = await db().getAll(...rows.map((r) => db().doc(`billingInvoices/${r.id}`)));
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const had = known[i].exists ? known[i].data().method : null;
    r.method = had || (r.status === 'paid' ? await paymentMethodOf(sub.gateway, k, r.raw).catch(() => null) : null);
  }
  const batch = db().batch();
  for (const r of rows) {
    const { id, raw, ...data } = r;
    batch.set(db().doc(`billingInvoices/${id}`), {
      ...data, workspaceId: wid, gateway: sub.gateway, subscriptionId: sub.id, planId: sub.planId,
      mode: modeOf(sub.gateway, k), syncedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  }
  await batch.commit();
  // The latest payment, for the platform admin's workspace list.
  const paid = rows.filter((r) => r.status === 'paid').sort((a, b) => toMillis(b.paidAt || b.createdAt) - toMillis(a.paidAt || a.createdAt));
  if (paid.length) {
    await db().doc(`billing/${wid}`).set({
      lastPaymentAt: paid[0].paidAt || paid[0].createdAt || null, lastPaymentAmount: paid[0].amount, lastPaymentCurrency: paid[0].currency,
      paymentMethod: paid.find((r) => r.method)?.method || null,
    }, { merge: true });
  }
}

/** "Visa •••• 4366", "UPI · name@okhdfc", "Netbanking · HDFC"… */
function methodText(type, { brand, last4, vpa, bank, wallet } = {}) {
  const cap = (x) => String(x || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  if (type === 'card') return [cap(brand) || 'Card', last4 ? `•••• ${last4}` : ''].filter(Boolean).join(' ');
  if (type === 'upi') return vpa ? `UPI · ${vpa}` : 'UPI';
  if (type === 'netbanking') return bank ? `Netbanking · ${bank}` : 'Netbanking';
  if (type === 'wallet') return wallet ? `Wallet · ${cap(wallet)}` : 'Wallet';
  if (type === 'emandate' || type === 'nach') return 'Bank mandate';
  return type ? cap(type) : null;
}

/** How a paid gateway invoice was paid. */
async function paymentMethodOf(gateway, k, inv) {
  if (gateway === 'razorpay') {
    if (!inv?.payment_id) return null;
    const p = await razorpayApi(k, 'GET', `/payments/${encodeURIComponent(inv.payment_id)}?expand[]=card`);
    return methodText(p.method, { brand: p.card?.network, last4: p.card?.last4, vpa: p.vpa, bank: p.bank, wallet: p.wallet });
  }
  let details = null;
  const chargeId = typeof inv?.charge === 'string' ? inv.charge : inv?.charge?.id;
  if (chargeId) details = (await stripeApi(k, 'GET', `/charges/${chargeId}`)).payment_method_details;
  else if (inv?.payment_intent) {
    const piId = typeof inv.payment_intent === 'string' ? inv.payment_intent : inv.payment_intent.id;
    details = (await stripeApi(k, 'GET', `/payment_intents/${piId}`, { expand: ['latest_charge'] })).latest_charge?.payment_method_details;
  }
  if (!details) return null;
  const t = details.type;
  return methodText(t, { brand: details[t]?.brand, last4: details[t]?.last4, vpa: details[t]?.vpa, bank: details[t]?.bank });
}

// ---------------------------------------------------------------- plan history
/**
 * Every change of a workspace's plan status, plan or subscription is dated on billing/{wid}
 * (statusSince, planSince, subscribedAt) and written to billingHistory (server-only).
 * Covers every path (checkout, webhooks, daily job, platform admin) in one place.
 */
export const onBillingChanged = onDocumentWritten('billing/{wid}', async (event) => {
  const before = event.data?.before?.exists ? event.data.before.data() : null;
  const after = event.data?.after?.exists ? event.data.after.data() : null;
  if (!after) return;
  const changed = (key) => (before?.[key] ?? null) !== (after[key] ?? null);
  const patch = {};
  if (!before || changed('status')) patch.statusSince = FieldValue.serverTimestamp();
  if (!before || changed('planId') || (after.status === 'complimentary' && changed('status'))) patch.planSince = FieldValue.serverTimestamp();
  if (after.subscriptionId && changed('subscriptionId')) patch.subscribedAt = FieldValue.serverTimestamp();
  if (!Object.keys(patch).length) return;
  await db().collection('billingHistory').add({
    workspaceId: event.params.wid, at: FieldValue.serverTimestamp(),
    status: after.status || null, planId: after.planId || null, planName: after.planName || '',
    previousStatus: before?.status || null, previousPlanName: before?.planName || '',
    gateway: after.gateway || null, interval: after.interval || null, amount: Number(after.amount) || 0, currency: after.currency || null,
    reason: after.endedReason || after.compReason || null,
  });
  await event.data.after.ref.set(patch, { merge: true });
});

// ---------------------------------------------------------------- workspace setup
/** Exact counters for the plan limits (server count). */
async function recountUsage(wid) {
  const W = db().collection(`workspaces/${wid}/products`);
  const M = db().collection(`workspaces/${wid}/members`);
  const [p, m] = await Promise.all([W.count().get(), M.count().get()]);
  return { products: p.data().count, members: m.data().count };
}

async function ensureUsage(wid) {
  const ref = db().doc(`usage/${wid}`);
  if ((await ref.get()).exists) return;
  const counts = await recountUsage(wid);
  await ref.create({ ...counts, updatedAt: FieldValue.serverTimestamp() }).catch((e) => {
    if (e.code !== 6) throw e; // created in the meantime
  });
}

/**
 * Creates billing/{wid} when subscriptions are on and it is missing. Workspaces that existed
 * before subscriptions were switched on get complimentary access; new ones get the trial
 * (once per owner — a second workspace of the same owner starts without a trial).
 */
async function ensureBilling(wid, ws, cfg) {
  if (!cfg.enabled) return loadBilling(wid);
  const ref = db().doc(`billing/${wid}`);
  const cur = await ref.get();
  if (cur.exists) return cur.data();
  const createdAt = toMillis(ws?.createdAt) || Date.now();
  let data;
  if (cfg.enabledAt && createdAt < toMillis(cfg.enabledAt)) {
    data = complimentaryState('existing_workspace');
  } else {
    const trialPlan = await loadPlan(cfg.trialPlanId);
    const ownerId = ws?.ownerId || '';
    const trialRef = db().doc(`platformSecrets/trials_${ownerId}`);
    const usedTrial = ownerId ? (await trialRef.get()).exists : false;
    const days = Math.max(0, Math.min(365, Number(cfg.trialDays) || 0));
    if (trialPlan && days > 0 && !usedTrial) {
      data = {
        status: 'trialing', planId: trialPlan.id, planName: trialPlan.name, limits: limitsOf(trialPlan), features: featuresOf(trialPlan),
        trialEndsAt: Timestamp.fromMillis(Date.now() + days * DAY), gateway: null, subscriptionId: null, interval: null,
        currentPeriodEnd: null, cancelAtPeriodEnd: false, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      };
      if (ownerId) await trialRef.set({ workspaceId: wid, at: FieldValue.serverTimestamp() });
    } else {
      data = { ...(await fallbackState(cfg, usedTrial ? 'trial_already_used' : 'no_trial')), trialEndsAt: null, createdAt: FieldValue.serverTimestamp() };
    }
  }
  try {
    await ref.create(data);
  } catch (e) {
    if (e.code !== 6) throw e;
  }
  return (await ref.get()).data();
}

function complimentaryState(reason) {
  return {
    status: 'complimentary', planId: null, planName: 'Complimentary', limits: { ...UNLIMITED }, features: { ...ALL_FEATURES },
    gateway: null, subscriptionId: null, pendingSubscriptionId: null, interval: null, currentPeriodEnd: null,
    cancelAtPeriodEnd: false, trialEndsAt: null, compReason: reason, updatedAt: FieldValue.serverTimestamp(),
  };
}

// New workspace → usage counters and (when subscriptions are on) the trial.
export const onWorkspaceCreated = onDocumentCreated('workspaces/{wid}', async (event) => {
  const wid = event.params.wid;
  const ws = event.data?.data();
  await ensureUsage(wid);
  await ensureBilling(wid, ws, await loadConfig());
});

// ---------------------------------------------------------------- serialisation
function publicPlan(p) {
  return {
    id: p.id, name: p.name || '', description: p.description || '', active: p.active !== false, sort: Number(p.sort) || 0,
    currency: p.currency || '', prices: { month: planPrice(p, 'month'), year: planPrice(p, 'year') },
    limits: limitsOf(p), features: featuresOf(p), highlights: Array.isArray(p.highlights) ? p.highlights : [],
    free: isFreePlan(p),
  };
}

function publicBilling(b) {
  if (!b) return null;
  return {
    status: b.status, planId: b.planId || null, planName: b.planName || '', interval: b.interval || null,
    limits: b.limits || UNLIMITED, features: b.features || ALL_FEATURES, gateway: b.gateway || null,
    trialEndsAt: iso(b.trialEndsAt), currentPeriodEnd: iso(b.currentPeriodEnd), cancelAtPeriodEnd: b.cancelAtPeriodEnd === true,
    pendingPlanId: b.pendingPlanId || null, amount: Number(b.amount) || 0, currency: b.currency || null,
    active: planActive(b), hasSubscription: !!b.subscriptionId, awaitingPayment: !!b.pendingSubscriptionId,
  };
}

/** Everything the platform owner sees about one workspace's plan. */
function adminBilling(b) {
  if (!b) return null;
  return {
    ...publicBilling(b),
    statusSince: iso(b.statusSince), planSince: iso(b.planSince), subscribedAt: iso(b.subscribedAt),
    currentPeriodStart: iso(b.currentPeriodStart), lastPaymentAt: iso(b.lastPaymentAt),
    lastPaymentAmount: Number(b.lastPaymentAmount) || 0, lastPaymentCurrency: b.lastPaymentCurrency || null,
    paymentMethod: b.paymentMethod || null, subscriptionId: b.subscriptionId || null, customerId: b.customerId || null,
    endedReason: b.endedReason || null, compReason: b.compReason || null,
    createdAt: iso(b.createdAt), updatedAt: iso(b.updatedAt),
  };
}

/** Paid totals of one workspace, live and test kept apart. */
function paidSummary(invoices) {
  const out = { live: 0, test: 0, count: 0, currency: null, mode: null };
  for (const i of invoices) {
    if (i.status !== 'paid') continue;
    out[i.mode === 'live' ? 'live' : 'test'] += Number(i.amount) || 0;
    out.count++;
    out.currency = out.currency || i.currency || null;
  }
  const latest = [...invoices].sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt))[0];
  out.mode = latest?.mode || null;
  out.live = round2(out.live);
  out.test = round2(out.test);
  return out;
}

function publicConfig(cfg) {
  return {
    enabled: cfg.enabled === true, gateway: cfg.gateway, gatewayName: GATEWAYS[cfg.gateway] || '', currency: cfg.currency,
    trialDays: Number(cfg.trialDays) || 0, fallbackPlanId: cfg.fallbackPlanId || null, companyName: cfg.companyName || 'Booqora',
  };
}

async function listPlans({ includeInactive = false } = {}) {
  const snap = await db().collection('plans').get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }))
    .filter((p) => includeInactive || p.active !== false)
    .sort((a, b) => (Number(a.sort) || 0) - (Number(b.sort) || 0) || planPrice(a, 'month') - planPrice(b, 'month'));
}

async function workspaceInvoices(wid) {
  const snap = await db().collection('billingInvoices').where('workspaceId', '==', wid).get();
  return snap.docs.map((d) => d.data())
    .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt)).slice(0, 36)
    .map((i) => ({ number: i.number, status: i.status, amount: i.amount, currency: i.currency, paidAt: iso(i.paidAt), createdAt: iso(i.createdAt), url: i.url || null, gateway: i.gateway, mode: i.mode }));
}

// ---------------------------------------------------------------- callable: billing (workspace)
//   { workspaceId, action: 'status' | 'checkout' | 'sync' | 'cancel' | 'resume' | 'selectFree', ... }
export const billing = onCall(async (req) => {
  if (!req.auth || req.auth.token.firebase?.sign_in_provider === 'anonymous') throw fail('unauthenticated', 'Sign in required');
  const { workspaceId: wid, action = 'status' } = req.data || {};
  if (!wid || typeof wid !== 'string') throw fail('invalid-argument', 'workspaceId is required');
  const wsSnap = await db().doc(`workspaces/${wid}`).get();
  if (!wsSnap.exists) throw fail('not-found', 'Workspace not found');
  const ws = wsSnap.data();
  const member = (await db().doc(`workspaces/${wid}/members/${req.auth.uid}`).get()).data();
  if (!member) throw fail('permission-denied', 'You are not a member of this workspace');
  const isOwner = member.role === 'owner' || ws.ownerId === req.auth.uid;
  const cfg = await loadConfig();
  await ensureUsage(wid);
  let b = await ensureBilling(wid, ws, cfg);

  if (action !== 'status') {
    if (!isOwner) throw fail('permission-denied', 'Only the workspace owner can change the plan');
    if (!cfg.enabled) throw fail('failed-precondition', 'Subscriptions are not switched on for this platform.');
    const secrets = await loadSecrets();
    const k = gatewayKeys(secrets, cfg.gateway);
    const subKeys = b?.gateway ? gatewayKeys(secrets, b.gateway) : k;
    const result = await workspaceAction(action, { wid, ws, b, cfg, k, subKeys, data: req.data || {}, email: req.auth.token.email || '' });
    b = await loadBilling(wid);
    return { ...(await statusPayload(wid, cfg, b, isOwner)), result };
  }
  return statusPayload(wid, cfg, b, isOwner);
});

async function statusPayload(wid, cfg, b, isOwner) {
  const [plans, usage, invoices, secrets] = await Promise.all([
    listPlans(), db().doc(`usage/${wid}`).get(), workspaceInvoices(wid), loadSecrets(),
  ]);
  const k = gatewayKeys(secrets, cfg.gateway);
  return {
    config: { ...publicConfig(cfg), ready: cfg.enabled === true && !!k, mode: modeOf(cfg.gateway, k), razorpayKeyId: cfg.gateway === 'razorpay' ? k?.keyId || null : null },
    plans: plans.map(publicPlan), billing: publicBilling(b), usage: usage.exists ? { products: usage.data().products || 0, members: usage.data().members || 0 } : null,
    invoices, canManage: isOwner,
  };
}

async function workspaceAction(action, ctx) {
  const { wid, ws, b, cfg, k, subKeys, data } = ctx;
  if (!b) throw fail('failed-precondition', 'Billing is not set up for this workspace yet. Try again in a moment.');

  if (action === 'sync') {
    // Return from checkout: confirm with the gateway (also works when webhooks are delayed).
    if (data.checkoutSessionId) {
      if (!k || cfg.gateway !== 'stripe') throw fail('failed-precondition', 'Stripe is not the active gateway.');
      const cs = await stripeApi(k, 'GET', `/checkout/sessions/${encodeURIComponent(String(data.checkoutSessionId))}`);
      if (cs.client_reference_id !== wid) throw fail('permission-denied', 'This checkout belongs to another workspace.');
      if (!cs.subscription) return { status: 'pending' };
      const subId = typeof cs.subscription === 'string' ? cs.subscription : cs.subscription.id;
      return applySubscription(wid, await fetchSubscription('stripe', k, subId), k);
    }
    if (data.razorpay) {
      if (!k || cfg.gateway !== 'razorpay') throw fail('failed-precondition', 'Razorpay is not the active gateway.');
      const { paymentId, subscriptionId, signature } = data.razorpay || {};
      if (!paymentId || !subscriptionId || !signature) throw fail('invalid-argument', 'Missing Razorpay payment details');
      if (subscriptionId !== b.pendingSubscriptionId && subscriptionId !== b.subscriptionId) throw fail('permission-denied', 'This subscription belongs to another workspace.');
      const expected = crypto.createHmac('sha256', k.keySecret).update(`${paymentId}|${subscriptionId}`).digest('hex');
      const ok = expected.length === String(signature).length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
      if (!ok) throw fail('permission-denied', 'Payment signature mismatch');
      return applySubscription(wid, await fetchSubscription('razorpay', k, subscriptionId), k);
    }
    const out = {};
    for (const id of [b.pendingSubscriptionId, b.subscriptionId].filter(Boolean)) {
      const gk = id === b.subscriptionId ? subKeys : k;
      const gw = id === b.subscriptionId ? b.gateway : cfg.gateway;
      if (gk && gw) out[id] = await applySubscription(wid, await fetchSubscription(gw, gk, id), gk);
    }
    return out;
  }

  if (action === 'checkout') {
    const interval = INTERVALS.includes(data.interval) ? data.interval : null;
    if (!interval) throw fail('invalid-argument', 'Choose monthly or yearly billing');
    const plan = await loadPlan(data.planId);
    if (!plan || plan.active === false) throw fail('not-found', 'This plan is not available');
    const price = planPrice(plan, interval);
    if (!(price > 0)) throw fail('invalid-argument', 'This plan has no price for this billing period');
    if (!k) throw fail('failed-precondition', 'Online plan payments are not available yet. The platform owner has not connected a payment gateway.');
    if (b.status === 'complimentary') throw fail('failed-precondition', 'This workspace has complimentary access and does not need a plan.');
    const currency = String(cfg.currency || 'INR').toUpperCase();
    if (cfg.gateway === 'razorpay' && currency !== 'INR') throw fail('failed-precondition', 'Razorpay subscriptions are charged in INR. Ask the platform owner to set the currency to INR.');
    const paying = b.subscriptionId && ['active', 'past_due'].includes(b.status);
    if (paying && b.planId === plan.id && b.interval === interval && !b.cancelAtPeriodEnd) throw fail('already-exists', 'You are already on this plan');
    if (paying && b.gateway && b.gateway !== cfg.gateway) throw fail('failed-precondition', `Your plan is billed through ${GATEWAYS[b.gateway]}. Cancel it first, then choose the new plan when it ends.`);
    const usage = (await db().doc(`usage/${wid}`).get()).data() || {};
    const tooBig = overLimits(plan, usage);
    if (tooBig) throw fail('failed-precondition', tooBig);
    const ret = checkReturnUrl(data.returnUrl, cfg);
    const priceRef = await gatewayPriceRef(cfg.gateway, k, { ...plan, currency }, interval, currency);

    if (cfg.gateway === 'stripe') {
      if (paying) {
        // Change plan in place: Stripe prorates the difference on the next invoice.
        const cur = await stripeApi(k, 'GET', `/subscriptions/${b.subscriptionId}`);
        const item = cur.items?.data?.[0];
        const upd = await stripeApi(k, 'POST', `/subscriptions/${b.subscriptionId}`, {
          items: [{ id: item?.id, price: priceRef }], proration_behavior: 'create_prorations', cancel_at_period_end: false,
          metadata: { workspaceId: wid, planId: plan.id, interval },
        });
        await db().doc(`billing/${wid}`).set({ pendingPlanId: null }, { merge: true });
        return { changed: true, ...(await applySubscription(wid, normalizeStripe(upd), k)) };
      }
      let customerId = b.customerGateway === `stripe_${modeOf('stripe', k)}` ? b.customerId : null;
      if (!customerId) {
        const c = await stripeApi(k, 'POST', '/customers', { name: ws.name || 'Workspace', email: ctx.email || undefined, metadata: { workspaceId: wid } });
        customerId = c.id;
        await db().doc(`billing/${wid}`).set({ customerId, customerGateway: `stripe_${modeOf('stripe', k)}` }, { merge: true });
      }
      const cs = await stripeApi(k, 'POST', '/checkout/sessions', {
        mode: 'subscription', customer: customerId, client_reference_id: wid,
        line_items: [{ price: priceRef, quantity: 1 }],
        subscription_data: { metadata: { workspaceId: wid, planId: plan.id, interval } },
        metadata: { workspaceId: wid, planId: plan.id, interval },
        success_url: `${ret}?checkout=success&cs={CHECKOUT_SESSION_ID}`,
        cancel_url: `${ret}?checkout=cancelled`,
      });
      return { gateway: 'stripe', url: cs.url };
    }

    // Razorpay: a new subscription; a plan change replaces the old one once this one is paid.
    const sub = await razorpayApi(k, 'POST', '/subscriptions', {
      plan_id: priceRef, total_count: interval === 'year' ? 10 : 120, quantity: 1, customer_notify: 1,
      notes: { workspaceId: wid, planId: plan.id, interval, replaces: paying ? b.subscriptionId : '' },
    });
    await db().doc(`billing/${wid}`).set({ pendingSubscriptionId: sub.id, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return {
      gateway: 'razorpay', subscriptionId: sub.id, keyId: k.keyId, url: sub.short_url || null,
      name: cfg.companyName || 'Booqora', description: `${plan.name} plan · ${interval === 'year' ? 'yearly' : 'monthly'}`,
      amount: price, currency, email: ctx.email || '',
    };
  }

  if (action === 'cancel' || action === 'resume') {
    if (!b.subscriptionId || !b.gateway) throw fail('failed-precondition', 'There is no paid subscription to change');
    if (!subKeys) throw fail('failed-precondition', `${GATEWAYS[b.gateway]} is no longer connected. Contact the platform owner.`);
    if (b.gateway === 'stripe') {
      const upd = await stripeApi(subKeys, 'POST', `/subscriptions/${b.subscriptionId}`, { cancel_at_period_end: action === 'cancel' });
      if (action === 'resume') await db().doc(`billing/${wid}`).set({ pendingPlanId: null }, { merge: true });
      return applySubscription(wid, normalizeStripe(upd), subKeys);
    }
    if (action === 'resume') throw fail('failed-precondition', 'A cancelled Razorpay subscription cannot be resumed. Choose the plan again when it ends.');
    if (b.cancelAtPeriodEnd) return { status: 'active' };
    await razorpayApi(subKeys, 'POST', `/subscriptions/${b.subscriptionId}/cancel`, { cancel_at_cycle_end: 1 });
    await db().doc(`billing/${wid}`).set({ cancelAtPeriodEnd: true, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return { status: 'active', cancelAtPeriodEnd: true };
  }

  if (action === 'selectFree') {
    const plan = await loadPlan(data.planId);
    if (!plan || plan.active === false || !isFreePlan(plan)) throw fail('invalid-argument', 'Choose a free plan');
    if (b.status === 'complimentary') throw fail('failed-precondition', 'This workspace has complimentary access and does not need a plan.');
    const usage = (await db().doc(`usage/${wid}`).get()).data() || {};
    const tooBig = overLimits(plan, usage);
    if (tooBig) throw fail('failed-precondition', tooBig);
    if (b.subscriptionId && ['active', 'past_due'].includes(b.status)) {
      // Keep the paid plan until the period ends, then move to the free plan.
      await workspaceAction('cancel', ctx);
      await db().doc(`billing/${wid}`).set({ pendingPlanId: plan.id }, { merge: true });
      return { scheduled: true };
    }
    await db().doc(`billing/${wid}`).set({
      status: 'active', planId: plan.id, planName: plan.name, limits: limitsOf(plan), features: featuresOf(plan), interval: null,
      gateway: null, subscriptionId: null, pendingSubscriptionId: null, currentPeriodEnd: null, cancelAtPeriodEnd: false,
      amount: 0, trialEndsAt: null, endedReason: null, updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
    return { status: 'active', planId: plan.id };
  }
  throw fail('invalid-argument', 'Unknown action');
}

/** A plan that is smaller than what the workspace already uses cannot be chosen. */
function overLimits(plan, usage) {
  const l = limitsOf(plan);
  if (l.members >= 0 && (usage.members || 0) > l.members) return `The ${plan.name} plan allows ${l.members} team member${l.members === 1 ? '' : 's'}. Remove members first (you have ${usage.members}).`;
  if (l.products >= 0 && (usage.products || 0) > l.products) return `The ${plan.name} plan allows ${l.products} product${l.products === 1 ? '' : 's'}. Delete or merge products first (you have ${usage.products}).`;
  return null;
}

// ---------------------------------------------------------------- webhooks
async function alreadyHandled(id) {
  if (!id) return false;
  return (await db().doc(`billingEvents/${id}`).get()).exists;
}
const markHandled = (id, data) => (id ? db().doc(`billingEvents/${id}`).set({ ...data, at: FieldValue.serverTimestamp() }) : null);

/** Finds the workspace a subscription belongs to (metadata first, then our own records). */
async function workspaceForSubscription(sub) {
  if (sub.workspaceId) return sub.workspaceId;
  for (const field of ['subscriptionId', 'pendingSubscriptionId']) {
    const q = await db().collection('billing').where(field, '==', sub.id).limit(1).get();
    if (!q.empty) return q.docs[0].id;
  }
  return null;
}

function verifyStripeSignature(raw, header, secret) {
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.split('=')).filter((p) => p.length === 2).map(([a, b]) => [a.trim(), b.trim()]));
  const sigs = String(header || '').split(',').filter((p) => p.trim().startsWith('v1=')).map((p) => p.trim().slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - t) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return sigs.some((s) => s.length === expected.length && crypto.timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

export const stripeBillingWebhook = onRequest({ cors: false }, async (req, res) => {
  if (req.method !== 'POST') return void res.status(405).send('Method not allowed');
  const secrets = await loadSecrets();
  const k = gatewayKeys(secrets, 'stripe');
  const secret = secrets?.stripe?.webhookSecret;
  const raw = req.rawBody ? req.rawBody.toString('utf8') : '';
  if (!k || !secret || !verifyStripeSignature(raw, req.get('stripe-signature'), secret)) return void res.status(400).send('Invalid signature');
  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    return void res.status(400).send('Invalid payload');
  }
  if (await alreadyHandled(`stripe_${evt.id}`)) return void res.status(200).json({ received: true, duplicate: true });
  const o = evt.data?.object || {};
  let subId = null;
  if (o.object === 'subscription') subId = o.id;
  else if (o.object === 'checkout.session' && o.mode === 'subscription') subId = typeof o.subscription === 'string' ? o.subscription : o.subscription?.id;
  else if (o.object === 'invoice') subId = o.subscription || o.parent?.subscription_details?.subscription || null;
  if (typeof subId === 'object' && subId) subId = subId.id;
  try {
    if (subId) {
      const sub = await fetchSubscription('stripe', k, subId);
      if (!sub.workspaceId && o.object === 'checkout.session') sub.workspaceId = o.client_reference_id || '';
      const wid = await workspaceForSubscription(sub);
      if (wid) await applySubscription(wid, sub, k);
      else logger.warn('stripe webhook: no workspace for subscription', subId);
    }
    await markHandled(`stripe_${evt.id}`, { type: evt.type, subscriptionId: subId || null });
    res.status(200).json({ received: true });
  } catch (e) {
    logger.error('stripe webhook failed', { type: evt.type, e: e.message });
    res.status(500).send('Webhook handling failed'); // Stripe retries
  }
});

export const razorpayBillingWebhook = onRequest({ cors: false }, async (req, res) => {
  if (req.method !== 'POST') return void res.status(405).send('Method not allowed');
  const secrets = await loadSecrets();
  const k = gatewayKeys(secrets, 'razorpay');
  const secret = secrets?.razorpay?.webhookSecret;
  const raw = req.rawBody ? req.rawBody.toString('utf8') : '';
  const sig = String(req.get('x-razorpay-signature') || '');
  const expected = secret ? crypto.createHmac('sha256', secret).update(raw).digest('hex') : '';
  if (!k || !secret || sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return void res.status(400).send('Invalid signature');
  }
  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    return void res.status(400).send('Invalid payload');
  }
  const eventId = req.get('x-razorpay-event-id') || `${evt.event}_${evt.created_at}_${evt.payload?.subscription?.entity?.id || ''}`;
  if (await alreadyHandled(`razorpay_${eventId}`)) return void res.status(200).json({ received: true, duplicate: true });
  const subId = evt.payload?.subscription?.entity?.id || null;
  try {
    if (subId && String(evt.event || '').startsWith('subscription.')) {
      const sub = await fetchSubscription('razorpay', k, subId);
      const wid = await workspaceForSubscription(sub);
      if (wid) await applySubscription(wid, sub, k);
      else logger.warn('razorpay webhook: no workspace for subscription', subId);
    }
    await markHandled(`razorpay_${eventId}`, { type: evt.event || '', subscriptionId: subId });
    res.status(200).json({ received: true });
  } catch (e) {
    logger.error('razorpay webhook failed', { type: evt.event, e: e.message });
    res.status(500).send('Webhook handling failed');
  }
});

// ---------------------------------------------------------------- daily job
/**
 * Ends lapsed trials, finishes scheduled downgrades, re-checks open subscriptions with the
 * gateway (in case a webhook was missed) and repairs the usage counters.
 */
export async function runDaily() {
  const cfg = await loadConfig();
  const secrets = await loadSecrets();
  const now = Date.now();
  const report = { trialsEnded: 0, subscriptionsChecked: 0, usageFixed: 0, billingCreated: 0, errors: 0 };
  const wsSnap = await db().collection('workspaces').get();
  for (const w of wsSnap.docs) {
    const wid = w.id;
    try {
      const usageRef = db().doc(`usage/${wid}`);
      const [u, counts] = await Promise.all([usageRef.get(), recountUsage(wid)]);
      if (!u.exists || u.data().products !== counts.products || u.data().members !== counts.members) {
        await usageRef.set({ ...counts, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        report.usageFixed++;
      }
      let b = await loadBilling(wid);
      if (!b && cfg.enabled) {
        b = await ensureBilling(wid, w.data(), cfg);
        report.billingCreated++;
      }
      if (!b) continue;
      if (b.status === 'trialing' && toMillis(b.trialEndsAt) <= now) {
        await db().doc(`billing/${wid}`).set(await fallbackState(cfg, 'trial_ended'), { merge: true });
        report.trialsEnded++;
      } else if (b.subscriptionId && b.gateway) {
        const gk = gatewayKeys(secrets, b.gateway);
        if (gk) {
          await applySubscription(wid, await fetchSubscription(b.gateway, gk, b.subscriptionId), gk);
          report.subscriptionsChecked++;
        }
      }
      // A free plan chosen while paying starts when the paid period has ended.
      const after = await loadBilling(wid);
      if (after?.pendingPlanId && (!after.subscriptionId || after.status === 'expired')) {
        const free = await loadPlan(after.pendingPlanId);
        if (free && isFreePlan(free)) {
          await db().doc(`billing/${wid}`).set({
            status: 'active', planId: free.id, planName: free.name, limits: limitsOf(free), features: featuresOf(free),
            pendingPlanId: null, gateway: null, subscriptionId: null, interval: null, amount: 0, updatedAt: FieldValue.serverTimestamp(),
          }, { merge: true });
        }
      }
    } catch (e) {
      report.errors++;
      logger.error('daily billing check failed', { wid, e: e.message });
    }
  }
  logger.info('daily billing check', report);
  return report;
}

export const billingDaily = onSchedule({ schedule: 'every day 03:00', timeZone: 'Asia/Kolkata' }, async () => {
  await runDaily();
});

// ---------------------------------------------------------------- callable: platformBilling (super-admin)
const isPlatformAdmin = (auth) => auth?.token?.platformAdmin === true;
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const intLimit = (v) => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || n < 0) return -1;
  if (!Number.isInteger(n) || n > 1000000) throw fail('invalid-argument', 'Limits must be whole numbers (leave empty for unlimited)');
  return n;
};
const priceOf = (v) => {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n) || n < 0 || n > 10000000) throw fail('invalid-argument', 'Enter a valid price');
  return round2(n);
};

function webhookUrls() {
  const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || 'your-project';
  return {
    stripe: `https://asia-south1-${project}.cloudfunctions.net/stripeBillingWebhook`,
    razorpay: `https://asia-south1-${project}.cloudfunctions.net/razorpayBillingWebhook`,
  };
}

function keyHints(secrets) {
  const out = {};
  for (const g of Object.keys(GATEWAYS)) {
    const k = gatewayKeys(secrets, g);
    out[g] = {
      connected: !!k, mode: modeOf(g, k), webhookSecret: !!secrets?.[g]?.webhookSecret,
      hint: !k ? null : g === 'stripe' ? `${k.secretKey.slice(0, 8)}…${k.secretKey.slice(-4)}` : k.keyId,
    };
  }
  return out;
}

export const platformBilling = onCall(async (req) => {
  if (!req.auth) throw fail('unauthenticated', 'Sign in required');
  if (!isPlatformAdmin(req.auth)) throw fail('permission-denied', 'Only the platform owner can manage subscriptions');
  const { action = 'get' } = req.data || {};
  const d = req.data || {};

  switch (action) {
    case 'get': {
      const [cfg, secrets, plans, usedSnap] = await Promise.all([loadConfig(), loadSecrets(), listPlans({ includeInactive: true }), db().collection('billing').get()]);
      const inUse = {};
      for (const b of usedSnap.docs) if (b.data().planId) inUse[b.data().planId] = (inUse[b.data().planId] || 0) + 1;
      return {
        config: { ...publicConfig(cfg), trialPlanId: cfg.trialPlanId || null, appUrl: cfg.appUrl || '', enabledAt: iso(cfg.enabledAt) },
        keys: keyHints(secrets), webhooks: webhookUrls(),
        plans: plans.map((p) => ({ ...publicPlan(p), workspaces: inUse[p.id] || 0 })),
      };
    }

    case 'saveConfig': {
      const cfg = await loadConfig();
      if (d.gateway !== undefined && !GATEWAYS[d.gateway]) throw fail('invalid-argument', 'Choose Stripe or Razorpay');
      const gateway = d.gateway === undefined ? cfg.gateway : d.gateway;
      const currency = str(d.currency || cfg.currency, 3).toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) throw fail('invalid-argument', 'Enter a 3-letter currency code such as INR or USD');
      if (gateway === 'razorpay' && currency !== 'INR') throw fail('invalid-argument', 'Razorpay subscriptions are charged in INR. Set the currency to INR.');
      const trialDays = Math.trunc(Number(d.trialDays ?? cfg.trialDays));
      if (!(trialDays >= 0 && trialDays <= 365)) throw fail('invalid-argument', 'Trial days must be between 0 and 365');
      // A field left out keeps its saved value; an empty string clears it.
      const keep = (v, cur) => (v === undefined || v === null ? cur || '' : str(v, 100));
      const trialPlanId = keep(d.trialPlanId, cfg.trialPlanId);
      const fallbackPlanId = keep(d.fallbackPlanId, cfg.fallbackPlanId);
      if (trialPlanId && !(await loadPlan(trialPlanId))) throw fail('invalid-argument', 'The trial plan does not exist');
      if (fallbackPlanId) {
        const f = await loadPlan(fallbackPlanId);
        if (!f || !isFreePlan(f)) throw fail('invalid-argument', 'The plan after a trial or cancellation must be a free plan');
      }
      const appUrl = str(d.appUrl ?? cfg.appUrl, 200).replace(/\/+$/, '');
      if (appUrl && !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(appUrl)) throw fail('invalid-argument', 'The app address must look like https://app.example.com');
      const enabled = d.enabled === undefined ? cfg.enabled === true : d.enabled === true;
      if (enabled && !trialPlanId && trialDays > 0) throw fail('invalid-argument', 'Choose the plan used during the trial');
      if (enabled && !(await listPlans()).length) throw fail('failed-precondition', 'Create at least one active plan before switching subscriptions on');
      const patch = {
        enabled, gateway, currency, trialDays, trialPlanId, fallbackPlanId, appUrl,
        companyName: str(d.companyName ?? cfg.companyName, 80) || 'Booqora', updatedAt: FieldValue.serverTimestamp(), updatedBy: req.auth.uid,
      };
      let compedNow = 0;
      if (enabled && !cfg.enabled) {
        // Switching on: every workspace that already exists keeps full access (complimentary).
        patch.enabledAt = cfg.enabledAt || Timestamp.now();
        const [ws, bs] = await Promise.all([db().collection('workspaces').get(), db().collection('billing').get()]);
        const has = new Set(bs.docs.map((x) => x.id));
        let batch = db().batch(), n = 0;
        for (const w of ws.docs) {
          if (has.has(w.id)) continue;
          batch.set(db().doc(`billing/${w.id}`), { ...complimentaryState('existing_workspace'), createdAt: FieldValue.serverTimestamp() });
          compedNow++;
          if (++n === 400) { await batch.commit(); batch = db().batch(); n = 0; }
        }
        if (n) await batch.commit();
        // Counters behind the limits, for workspaces made before they existed.
        for (const w of ws.docs) await ensureUsage(w.id);
      }
      await db().doc('platform/billing').set(patch, { merge: true });
      return { ok: true, compedNow };
    }

    case 'saveKeys': {
      const gateway = d.gateway;
      if (!GATEWAYS[gateway]) throw fail('invalid-argument', 'Unknown gateway');
      const keys = d.keys || {};
      const secrets = await loadSecrets();
      const cur = secrets[gateway] || {};
      let clean;
      if (gateway === 'stripe') {
        const secretKey = str(keys.secretKey, 300) || cur.secretKey;
        if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]+$/.test(secretKey || '')) throw fail('invalid-argument', 'Enter a valid Stripe secret key (sk_test_… or sk_live_…)');
        const webhookSecret = str(keys.webhookSecret, 300) || cur.webhookSecret || '';
        if (webhookSecret && !/^whsec_[A-Za-z0-9]+$/.test(webhookSecret)) throw fail('invalid-argument', 'The Stripe webhook signing secret starts with whsec_');
        clean = { secretKey, webhookSecret };
      } else {
        const keyId = str(keys.keyId, 100) || cur.keyId;
        const keySecret = str(keys.keySecret, 200) || cur.keySecret;
        if (!/^rzp_(test|live)_[A-Za-z0-9]+$/.test(keyId || '')) throw fail('invalid-argument', 'Enter a valid Razorpay Key ID (rzp_test_… or rzp_live_…)');
        if (!/^\S{8,}$/.test(keySecret || '')) throw fail('invalid-argument', 'Enter the Razorpay Key Secret');
        const webhookSecret = str(keys.webhookSecret, 200) || cur.webhookSecret || '';
        clean = { keyId, keySecret, webhookSecret };
      }
      await testGatewayKeys(gateway, clean);
      await db().doc('platformSecrets/billing').set({ [gateway]: { ...clean, updatedAt: FieldValue.serverTimestamp(), updatedBy: req.auth.uid } }, { merge: true });
      return { ok: true, keys: keyHints(await loadSecrets()) };
    }

    case 'removeKeys': {
      if (!GATEWAYS[d.gateway]) throw fail('invalid-argument', 'Unknown gateway');
      const using = await db().collection('billing').where('gateway', '==', d.gateway).get();
      if (using.docs.some((x) => x.data().subscriptionId && ['active', 'past_due'].includes(x.data().status))) throw fail('failed-precondition', `Workspaces still pay through ${GATEWAYS[d.gateway]}. Keep the keys until those subscriptions end.`);
      await db().doc('platformSecrets/billing').set({ [d.gateway]: FieldValue.delete() }, { merge: true });
      return { ok: true, keys: keyHints(await loadSecrets()) };
    }

    case 'savePlan': {
      const p = d.plan || {};
      const name = str(p.name, 60);
      if (!name) throw fail('invalid-argument', 'Enter the plan name');
      const cfg = await loadConfig();
      const prices = { month: priceOf(p.prices?.month), year: priceOf(p.prices?.year) };
      const free = prices.month === 0 && prices.year === 0;
      const limits = { members: intLimit(p.limits?.members), products: intLimit(p.limits?.products) };
      if (limits.members === 0) throw fail('invalid-argument', 'A plan needs at least 1 team member (the owner)');
      const features = Object.fromEntries(FEATURE_KEYS.map((f) => [f, p.features?.[f] !== false]));
      const highlights = (Array.isArray(p.highlights) ? p.highlights : []).map((h) => str(h, 120)).filter(Boolean).slice(0, 12);
      const data = {
        name, description: str(p.description, 300), active: p.active !== false, sort: Math.trunc(Number(p.sort) || 0),
        prices, limits, features, highlights, currency: cfg.currency, free, updatedAt: FieldValue.serverTimestamp(),
      };
      const id = p.id ? str(p.id, 100) : null;
      const ref = id ? db().doc(`plans/${id}`) : db().collection('plans').doc();
      if (id && !(await ref.get()).exists) throw fail('not-found', 'Plan not found');
      if (id && data.active === false) {
        if (cfg.trialPlanId === id && cfg.enabled) throw fail('failed-precondition', 'This plan is used for trials. Choose another trial plan first.');
        if (cfg.fallbackPlanId === id && cfg.enabled) throw fail('failed-precondition', 'This plan is used after trials end. Choose another one first.');
      }
      if (id && cfg.fallbackPlanId === id && !free) throw fail('failed-precondition', 'This plan is used after trials end, so it must stay free.');
      await ref.set({ ...data, ...(id ? {} : { createdAt: FieldValue.serverTimestamp() }) }, { merge: true });
      // New limits and features apply to every workspace on the plan straight away.
      const onPlan = await db().collection('billing').where('planId', '==', ref.id).get();
      let batch = db().batch(), n = 0;
      for (const b of onPlan.docs) {
        if (b.data().status === 'complimentary') continue;
        batch.update(b.ref, { limits, features, planName: name, updatedAt: FieldValue.serverTimestamp() });
        if (++n === 400) { await batch.commit(); batch = db().batch(); n = 0; }
      }
      if (n) await batch.commit();
      return { ok: true, id: ref.id, updatedWorkspaces: onPlan.size };
    }

    case 'deletePlan': {
      const id = str(d.planId, 100);
      const plan = await loadPlan(id);
      if (!plan) throw fail('not-found', 'Plan not found');
      const cfg = await loadConfig();
      if ([cfg.trialPlanId, cfg.fallbackPlanId].includes(id)) throw fail('failed-precondition', 'This plan is used for trials or after trials end. Choose another one in Billing settings first.');
      const used = await db().collection('billing').where('planId', '==', id).limit(1).get();
      if (!used.empty) {
        await db().doc(`plans/${id}`).set({ active: false, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
        return { ok: true, archived: true };
      }
      await db().doc(`plans/${id}`).delete();
      return { ok: true, deleted: true };
    }

    case 'workspaces': {
      const [ws, bs, us, inv] = await Promise.all([
        db().collection('workspaces').get(), db().collection('billing').get(), db().collection('usage').get(), db().collection('billingInvoices').get(),
      ]);
      const bm = Object.fromEntries(bs.docs.map((x) => [x.id, x.data()]));
      const um = Object.fromEntries(us.docs.map((x) => [x.id, x.data()]));
      const im = {};
      for (const x of inv.docs) (im[x.data().workspaceId] ||= []).push(x.data());
      const owners = {}, ownerNames = {};
      const ids = [...new Set(ws.docs.map((w) => w.data().ownerId).filter(Boolean))];
      for (let i = 0; i < ids.length; i += 100) {
        const r = await getAuth().getUsers(ids.slice(i, i + 100).map((uid) => ({ uid })));
        for (const u of r.users) {
          owners[u.uid] = u.email || '';
          ownerNames[u.uid] = u.displayName || '';
        }
      }
      return {
        workspaces: ws.docs.map((w) => ({
          id: w.id, name: w.data().name || '', slug: w.data().slug || '', createdAt: iso(w.data().createdAt),
          ownerEmail: owners[w.data().ownerId] || '', ownerName: ownerNames[w.data().ownerId] || '', billing: adminBilling(bm[w.id]),
          paid: paidSummary(im[w.id] || []),
          usage: um[w.id] ? { products: um[w.id].products || 0, members: um[w.id].members || 0 } : null,
        })).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')),
      };
    }

    case 'workspace': {
      const wid = str(d.workspaceId, 100);
      const w = await db().doc(`workspaces/${wid}`).get();
      if (!w.exists) throw fail('not-found', 'Workspace not found');
      const [b, u, inv, hist] = await Promise.all([
        loadBilling(wid), db().doc(`usage/${wid}`).get(),
        db().collection('billingInvoices').where('workspaceId', '==', wid).get(),
        db().collection('billingHistory').where('workspaceId', '==', wid).get(),
      ]);
      let owner = null;
      try {
        const o = await getAuth().getUser(w.data().ownerId);
        owner = { email: o.email || '', name: o.displayName || '' };
      } catch {}
      const invoices = inv.docs.map((x) => x.data());
      return {
        workspace: { id: wid, name: w.data().name || '', slug: w.data().slug || '', createdAt: iso(w.data().createdAt), owner },
        billing: adminBilling(b),
        usage: u.exists ? { products: u.data().products || 0, members: u.data().members || 0 } : null,
        paid: paidSummary(invoices),
        invoices: invoices
          .sort((a, c) => toMillis(c.paidAt || c.createdAt) - toMillis(a.paidAt || a.createdAt)).slice(0, 50)
          .map((i) => ({
            number: i.number || '', status: i.status || '', amount: Number(i.amount) || 0, currency: i.currency || '', mode: i.mode || '',
            gateway: i.gateway || '', method: i.method || null, paidAt: iso(i.paidAt), createdAt: iso(i.createdAt), url: i.url || null,
          })),
        history: hist.docs.map((x) => x.data())
          .sort((a, c) => toMillis(c.at) - toMillis(a.at)).slice(0, 50)
          .map((h) => ({
            at: iso(h.at), status: h.status, planName: h.planName || '', previousStatus: h.previousStatus, previousPlanName: h.previousPlanName || '',
            gateway: h.gateway, interval: h.interval, amount: h.amount || 0, currency: h.currency, reason: h.reason,
          })),
      };
    }

    case 'setWorkspace': {
      const wid = str(d.workspaceId, 100);
      if (!(await db().doc(`workspaces/${wid}`).get()).exists) throw fail('not-found', 'Workspace not found');
      const b = await loadBilling(wid);
      const paying = b?.subscriptionId && ['active', 'past_due'].includes(b.status);
      if (d.mode === 'complimentary') {
        if (paying) throw fail('failed-precondition', 'This workspace pays for a plan. It must cancel and the period must end first.');
        await db().doc(`billing/${wid}`).set({ ...complimentaryState('platform_admin'), compBy: req.auth.uid }, { merge: true });
      } else if (d.mode === 'trial') {
        if (paying) throw fail('failed-precondition', 'This workspace already pays for a plan.');
        const days = Math.trunc(Number(d.days));
        if (!(days >= 1 && days <= 365)) throw fail('invalid-argument', 'Trial days must be between 1 and 365');
        const cfg = await loadConfig();
        const plan = await loadPlan(str(d.planId, 100) || cfg.trialPlanId);
        if (!plan) throw fail('invalid-argument', 'Choose the plan for the trial');
        await db().doc(`billing/${wid}`).set({
          status: 'trialing', planId: plan.id, planName: plan.name, limits: limitsOf(plan), features: featuresOf(plan),
          trialEndsAt: Timestamp.fromMillis(Date.now() + days * DAY), gateway: null, subscriptionId: null, interval: null,
          currentPeriodEnd: null, cancelAtPeriodEnd: false, compReason: null, updatedAt: FieldValue.serverTimestamp(),
        }, { merge: true });
      } else if (d.mode === 'end') {
        if (paying) throw fail('failed-precondition', 'This workspace pays for a plan. It ends when the subscription is cancelled.');
        await db().doc(`billing/${wid}`).set(await fallbackState(await loadConfig(), 'platform_admin'), { merge: true });
      } else {
        throw fail('invalid-argument', 'Unknown mode');
      }
      return { ok: true, billing: publicBilling(await loadBilling(wid)) };
    }

    case 'revenue': {
      const [inv, bs, cfg] = await Promise.all([db().collection('billingInvoices').get(), db().collection('billing').get(), loadConfig()]);
      const months = {};
      let total = 0;
      const rows = inv.docs.map((x) => x.data()).filter((i) => i.status === 'paid' && (d.includeTest === true || i.mode === 'live'));
      for (const i of rows) {
        const key = (iso(i.paidAt || i.createdAt) || '').slice(0, 7);
        months[key] = round2((months[key] || 0) + (Number(i.amount) || 0));
        total = round2(total + (Number(i.amount) || 0));
      }
      let mrr = 0;
      const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
      for (const x of bs.docs) {
        const b = x.data();
        counts[b.status] = (counts[b.status] || 0) + 1;
        if (b.subscriptionId && ['active', 'past_due'].includes(b.status)) mrr += b.interval === 'year' ? (Number(b.amount) || 0) / 12 : Number(b.amount) || 0;
      }
      return {
        currency: cfg.currency, total, mrr: round2(mrr), months, counts, payments: rows.length,
        recent: rows.sort((a, b) => toMillis(b.paidAt) - toMillis(a.paidAt)).slice(0, 20)
          .map((i) => ({ workspaceId: i.workspaceId, amount: i.amount, currency: i.currency, paidAt: iso(i.paidAt), gateway: i.gateway, number: i.number, mode: i.mode })),
      };
    }

    case 'runDaily':
      return runDaily();

    default:
      throw fail('invalid-argument', 'Unknown action');
  }
});
