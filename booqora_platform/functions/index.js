// Booqora Cloud Functions — payments (Razorpay, Stripe, PayPal) and email (SMTP).
//
// Payments: every workspace (rental business) connects its OWN Razorpay, Stripe and PayPal
// accounts in Settings → Payment providers. The keys are saved by the `paymentAccount`
// function into paymentAccounts/{workspaceId}, a server-only collection (Firestore rules deny
// all browser access). Customer payments are created with that workspace's own keys, so the
// money goes straight to the business's own provider account, never to the platform operator.
// SMTP credentials (platform e-mail) are read from Google Secret Manager.
import './options.js';
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { logger } from 'firebase-functions/v2';
import { defineSecret } from 'firebase-functions/params';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';
import { layout, paragraphs, esc, accountEmail } from './email-layout.js';
import crypto from 'node:crypto';
import { loadBilling, featureOn } from './billing.js';
// Heavy SDKs are loaded on first use (faster cold starts and deploy discovery).
const loadStripe = async (secretKey) => new (await import('stripe')).default(secretKey);
const loadMailer = async () => (await import('nodemailer')).default;

initializeApp();
const db = getFirestore();

// Subscription plans: the platform owner's income (see billing.js).
export { billing, platformBilling, stripeBillingWebhook, razorpayBillingWebhook, billingDaily, onWorkspaceCreated, onBillingChanged } from './billing.js';

const PLAN_STORE_OFF = 'This store is not taking online bookings right now';
const PLAN_PAY_OFF = "Online payments are not included in this store's plan.";

// ---------- Secrets (platform e-mail only) ----------
const MAIL_USERNAME = defineSecret('MAIL_USERNAME');
const MAIL_PASSWORD = defineSecret('MAIL_PASSWORD');
const MAIL_FROM_ADDRESS = defineSecret('MAIL_FROM_ADDRESS');

const MAIL_SECRETS = [MAIL_USERNAME, MAIL_PASSWORD, MAIL_FROM_ADDRESS];

const env = (k, d = '') => (process.env[k] ?? d).toString().trim();
const ALLOWED_RETURN = [
  'https://booqora-platform.web.app',
  'https://booqora-platform.firebaseapp.com',
  'http://localhost',
];
const PROVIDER_NAMES = { razorpay: 'Razorpay', stripe: 'Stripe', paypal: 'PayPal' };

// ---------- Helpers ----------
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const minor = (n) => Math.round(round2(n) * 100);
/** Amount in the provider's smallest unit (JPY, HUF and TWD have no decimals). */
const minorFor = (n, cur) => (ZERO_DECIMAL.has(cur) ? Math.round(round2(n)) : minor(n));

function paymentStatus(total, paid) {
  if (total <= 0 && paid <= 0) return 'paid';
  if (paid <= 0) return 'payment_due';
  if (Math.abs(paid - total) < 0.005) return 'paid';
  if (paid > total) return 'overpaid';
  return 'partially_paid';
}

async function loadWorkspace(wid) {
  if (!wid || typeof wid !== 'string') throw new HttpsError('invalid-argument', 'workspaceId is required');
  const s = await db.doc(`workspaces/${wid}`).get();
  if (!s.exists) throw new HttpsError('not-found', 'Store not found');
  return s.data();
}

async function resolveWorkspaceId({ workspaceId, slug }) {
  if (workspaceId) return workspaceId;
  if (!slug) throw new HttpsError('invalid-argument', 'workspaceId or slug is required');
  const s = await db.doc(`publicStores/${slug}`).get();
  if (!s.exists) throw new HttpsError('not-found', 'Store not found');
  return s.data().workspaceId;
}

async function isMember(wid, uid) {
  if (!uid) return false;
  return (await db.doc(`workspaces/${wid}/members/${uid}`).get()).exists;
}

function storeCurrency(ws) {
  return (ws?.settings?.pricing?.currency || 'INR').toString().toUpperCase();
}

function storeName(ws) {
  return ws?.settings?.general?.companyName || ws?.name || 'Booqora store';
}

function orderLabel(o) {
  return o.number ? `#${o.number}` : 'Web order';
}

// ---------- Per-workspace payment accounts ----------
// paymentAccounts/{wid} = { razorpay: {keyId, keySecret}, stripe: {secretKey},
//                           paypal: {clientId, clientSecret, env: 'sandbox'|'live'} }
// Server-only: written by `paymentAccount`, read by the payment functions, never sent to a browser.
const PAYPAL_CURRENCIES = new Set(['AUD', 'BRL', 'CAD', 'CNY', 'CZK', 'DKK', 'EUR', 'HKD', 'HUF', 'ILS', 'JPY', 'MYR', 'MXN',
  'TWD', 'NZD', 'NOK', 'PHP', 'PLN', 'GBP', 'SGD', 'SEK', 'CHF', 'THB', 'USD']);
const ZERO_DECIMAL = new Set(['HUF', 'JPY', 'TWD']);

async function loadPaymentKeys(wid) {
  const s = await db.doc(`paymentAccounts/${wid}`).get();
  return s.exists ? s.data() : {};
}

const keysOf = (keys, provider) => {
  const k = keys?.[provider] || {};
  if (provider === 'razorpay') return k.keyId && k.keySecret ? k : null;
  if (provider === 'stripe') return k.secretKey ? k : null;
  return k.clientId && k.clientSecret ? k : null;
};

const modeOf = (provider, k) => {
  if (!k) return 'test';
  if (provider === 'razorpay') return k.keyId.startsWith('rzp_live') ? 'live' : 'test';
  if (provider === 'stripe') return /^(sk|rk)_live/.test(k.secretKey) ? 'live' : 'test';
  return k.env === 'live' ? 'live' : 'test';
};

/** Which providers can take payments for this workspace right now (uses the workspace's own keys). */
function providerStatus(ws, keys) {
  const cur = storeCurrency(ws);
  const pay = ws?.settings?.payments || {};
  const out = {};
  for (const provider of Object.keys(PROVIDER_NAMES)) {
    const k = keysOf(keys, provider);
    out[provider] = {
      configured: !!k,
      enabled: pay?.[provider]?.enabled !== false,
      mode: modeOf(provider, k),
      currency: cur, // every provider charges in the store currency
      reason: provider === 'paypal' && !PAYPAL_CURRENCIES.has(cur) ? `PayPal does not support ${cur}.` : null,
    };
  }
  // Publishable id, required by Razorpay Checkout in the browser (the secret never leaves the server).
  out.razorpay.keyId = keysOf(keys, 'razorpay')?.keyId || null;
  for (const k of Object.keys(out)) {
    const p = out[k];
    p.available = p.configured && p.enabled && !p.reason;
    if (!p.configured) p.reason = `${PROVIDER_NAMES[k]} is not connected. Add this store's own ${PROVIDER_NAMES[k]} keys in Settings → Payment providers.`;
    else if (!p.enabled && !p.reason) p.reason = `${PROVIDER_NAMES[k]} is turned off in Settings → Payment providers.`;
  }
  return out;
}

function checkoutAmount(ws, order) {
  const c = ws?.settings?.checkout || {};
  const total = Number(order.total) || 0;
  const paid = Number(order.paid) || 0;
  const due = Math.max(0, total - paid);
  switch (c.paymentMode) {
    case 'full':
      return due;
    case 'down':
      return Math.min(due, round2((total * (Number(c.downPaymentPercent) || 25)) / 100));
    case 'deposit':
      return Math.max(0, (Number(order.deposit) || 0) - (Number(order.depositPaid) || 0));
    default:
      return 0;
  }
}

function checkReturnUrl(url) {
  if (typeof url !== 'string' || !ALLOWED_RETURN.some((o) => url.startsWith(o))) {
    throw new HttpsError('invalid-argument', 'returnUrl is not allowed');
  }
  return url.split('?')[0];
}

// ---------- Provider APIs (always called with the workspace's own keys) ----------
const basic = (a, b) => `Basic ${Buffer.from(`${a}:${b}`).toString('base64')}`;

async function razorpayCreateOrder(rz, amount, currency, receipt, notes) {
  const res = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: { Authorization: basic(rz.keyId, rz.keySecret), 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount: minorFor(amount, currency), currency, receipt: receipt.slice(0, 40), notes }),
  });
  const j = await res.json();
  if (!res.ok) throw new HttpsError('failed-precondition', `Razorpay: ${j?.error?.description || res.status}`);
  return j;
}

const paypalBase = (pp) => (pp.env === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');

async function paypalToken(pp) {
  const res = await fetch(`${paypalBase(pp)}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: basic(pp.clientId, pp.clientSecret), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpsError('failed-precondition', `PayPal auth failed: ${j?.error_description || res.status}`);
  return j.access_token;
}

async function paypalApi(pp, method, path, body) {
  const token = await paypalToken(pp);
  const res = await fetch(`${paypalBase(pp)}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body: j };
}

/** Checks new keys against the provider before they are saved. Throws a readable error. */
async function testProviderKeys(provider, k) {
  if (provider === 'razorpay') {
    const res = await fetch('https://api.razorpay.com/v1/orders?count=1', { headers: { Authorization: basic(k.keyId, k.keySecret) } });
    if (res.status === 401) throw new HttpsError('invalid-argument', 'Razorpay rejected these keys. Check the Key ID and Key Secret.');
    if (!res.ok) throw new HttpsError('failed-precondition', `Razorpay could not be reached (${res.status}). Try again.`);
  } else if (provider === 'stripe') {
    const res = await fetch('https://api.stripe.com/v1/balance', { headers: { Authorization: `Bearer ${k.secretKey}` } });
    if (res.status === 401) throw new HttpsError('invalid-argument', 'Stripe rejected this secret key.');
    if (!res.ok && res.status !== 403) throw new HttpsError('failed-precondition', `Stripe could not be reached (${res.status}). Try again.`);
  } else {
    await paypalToken(k).catch(() => {
      throw new HttpsError('invalid-argument', `PayPal rejected these ${k.env === 'live' ? 'live' : 'sandbox'} credentials. Check the Client ID, Secret and environment.`);
    });
  }
}

const hint = (s) => (s ? `…${String(s).slice(-4)}` : null);

// ---------- Email ----------
async function mailer() {
  const nodemailer = await loadMailer();
  return nodemailer.createTransport({
    host: env('MAIL_HOST', 'smtp.gmail.com'),
    port: Number(env('MAIL_PORT', '587')),
    secure: Number(env('MAIL_PORT', '587')) === 465,
    auth: { user: MAIL_USERNAME.value(), pass: MAIL_PASSWORD.value() },
  });
}


function emailHtml(ws, subject, body) {
  const name = storeName(ws);
  const footer = ws?.settings?.emails?.footer || '';
  return layout({
    brandName: name,
    brandColor: ws?.settings?.store?.brandColor,
    logoUrl: ws?.settings?.general?.logoUrl,
    logoHeight: 48,
    preheader: String(body || '').replace(/\s+/g, ' ').slice(0, 120),
    heading: subject,
    bodyHtml: paragraphs(body),
    footerHtml: `${footer ? `${esc(footer).replace(/\n/g, '<br>')}<br>` : ''}Sent by ${esc(name)} · Powered by Booqora`,
  });
}

async function sendMail(wid, ws, { to, subject, body, context = 'general', entityId = null, sentBy = 'system', cc }) {
  const fromName = ws?.settings?.emails?.fromName || storeName(ws);
  const replyTo = ws?.settings?.emails?.replyTo || ws?.settings?.general?.email || undefined;
  const ccAll = (ws?.settings?.emails?.ccAll || '').split(',').map((s) => s.trim()).filter(Boolean);
  const logRef = db.collection(`workspaces/${wid}/emailLog`).doc();
  try {
    const info = await (await mailer()).sendMail({
      from: `"${fromName.replace(/"/g, '')}" <${MAIL_FROM_ADDRESS.value()}>`,
      to,
      cc: [...(cc || []), ...ccAll].join(', ') || undefined,
      replyTo,
      subject,
      text: body,
      html: emailHtml(ws, subject, body),
    });
    await logRef.set({ to, subject, body, context, entityId, status: 'sent', messageId: info.messageId || null, sentBy, createdAt: FieldValue.serverTimestamp() });
    return { ok: true, id: logRef.id };
  } catch (e) {
    logger.error('sendMail failed', e);
    await logRef.set({ to, subject, body, context, entityId, status: 'failed', error: String(e.message || e).slice(0, 300), sentBy, createdAt: FieldValue.serverTimestamp() });
    throw new HttpsError('internal', 'Email could not be sent. Check the SMTP settings.');
  }
}

const isEmail = (s) => typeof s === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s.trim());

// ---------- Record a verified payment (idempotent) ----------
async function recordPayment(wid, sessionRef, txnId) {
  return db.runTransaction(async (tx) => {
    const ses = await tx.get(sessionRef);
    const s = ses.data();
    if (s.status === 'paid') return { already: true, session: s };
    const orderRef = db.doc(`workspaces/${wid}/orders/${s.orderId}`);
    const order = await tx.get(orderRef);
    if (!order.exists) throw new HttpsError('not-found', 'Order not found');
    const o = order.data();
    const isDeposit = s.kind === 'deposit';
    const total = Number(o.total) || 0;
    const paid = isDeposit ? Number(o.paid) || 0 : round2((Number(o.paid) || 0) + s.amount);
    const due = Math.max(0, round2(total - paid));
    const payRef = db.doc(`workspaces/${wid}/payments/${s.provider}_${txnId}`);
    tx.set(payRef, {
      orderId: s.orderId,
      orderNumber: o.number ?? null,
      amount: s.amount,
      currency: s.currency,
      method: 'online',
      provider: s.provider,
      kind: isDeposit ? 'deposit' : 'charge',
      reference: txnId,
      note: `Paid online via ${PROVIDER_NAMES[s.provider]}${s.mode === 'test' ? ' (test mode)' : ''}`,
      paidAt: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp(),
      createdBy: 'system',
    });
    tx.update(orderRef, {
      paid, due, paymentStatus: paymentStatus(total, paid), updatedAt: FieldValue.serverTimestamp(),
      ...(isDeposit ? { depositPaid: round2((Number(o.depositPaid) || 0) + s.amount) } : {}),
    });
    tx.update(sessionRef, { status: 'paid', transactionId: txnId, paidAt: FieldValue.serverTimestamp() });
    tx.set(db.collection(`workspaces/${wid}/activity`).doc(), {
      entity: 'orders', entityId: s.orderId, action: 'paid',
      label: `${orderLabel(o)} · ${s.currency} ${s.amount.toFixed(2)} via ${PROVIDER_NAMES[s.provider]}`,
      actorName: o.customerName || 'Customer', actorId: 'system', createdAt: FieldValue.serverTimestamp(),
    });
    return { already: false, session: s, order: o };
  });
}

// =====================================================================
// Callable: paymentConfig — which providers a store can use (public).
// =====================================================================
export const paymentConfig = onCall(async (req) => {
  const wid = await resolveWorkspaceId(req.data || {});
  const ws = await loadWorkspace(wid);
  const providers = providerStatus(ws, await loadPaymentKeys(wid));
  if (!featureOn(await loadBilling(wid), 'onlinePayments')) {
    for (const p of Object.values(providers)) if (p && typeof p === 'object') { p.available = false; p.reason = PLAN_PAY_OFF; }
  }
  const checkout = ws?.settings?.checkout || {};
  return {
    workspaceId: wid,
    currency: storeCurrency(ws),
    checkout: { paymentMode: checkout.paymentMode || 'none', downPaymentPercent: Number(checkout.downPaymentPercent) || 25 },
    providers,
  };
});

// =====================================================================
// Callable: paymentAccount — a store owner/admin connects the store's OWN provider accounts.
//   { workspaceId, action: 'status' | 'save' | 'remove', provider, keys }
//   Keys are tested with the provider, then stored in paymentAccounts/{wid} (server only).
//   Only masked hints are ever returned.
// =====================================================================
const KEY_FIELDS = {
  razorpay: { keyId: /^rzp_(test|live)_[A-Za-z0-9]+$/, keySecret: /^\S{8,}$/ },
  stripe: { secretKey: /^(sk|rk)_(test|live)_[A-Za-z0-9]+$/ },
  paypal: { clientId: /^\S{10,}$/, clientSecret: /^\S{10,}$/ },
};
const FIELD_LABELS = { keyId: 'Key ID', keySecret: 'Key Secret', secretKey: 'secret key', clientId: 'Client ID', clientSecret: 'Secret' };

export const paymentAccount = onCall(async (req) => {
  if (!req.auth || req.auth.token.firebase?.sign_in_provider === 'anonymous') throw new HttpsError('unauthenticated', 'Sign in required');
  const { workspaceId, action = 'status', provider, keys = {} } = req.data || {};
  await loadWorkspace(workspaceId);
  const member = (await db.doc(`workspaces/${workspaceId}/members/${req.auth.uid}`).get()).data();
  if (!member || !['owner', 'admin'].includes(member.role)) throw new HttpsError('permission-denied', 'Only the owner or an admin can manage payment providers');
  const ref = db.doc(`paymentAccounts/${workspaceId}`);

  if (action === 'save' || action === 'remove') {
    if (!PROVIDER_NAMES[provider]) throw new HttpsError('invalid-argument', 'Unknown provider');
    if (action === 'remove') {
      await ref.set({ [provider]: FieldValue.delete() }, { merge: true });
    } else {
      const clean = {};
      for (const [f, re] of Object.entries(KEY_FIELDS[provider])) {
        const v = String(keys?.[f] || '').trim();
        if (!re.test(v)) throw new HttpsError('invalid-argument', `Enter a valid ${PROVIDER_NAMES[provider]} ${FIELD_LABELS[f]}`);
        clean[f] = v;
      }
      if (provider === 'paypal') clean.env = keys?.env === 'live' ? 'live' : 'sandbox';
      await testProviderKeys(provider, clean);
      await ref.set({ [provider]: { ...clean, updatedAt: FieldValue.serverTimestamp(), updatedBy: req.auth.uid } }, { merge: true });
    }
    await db.collection(`workspaces/${workspaceId}/activity`).add({
      entity: 'settings', entityId: 'payments', action: 'updated',
      label: `${PROVIDER_NAMES[provider]} account ${action === 'remove' ? 'disconnected' : 'connected'}`,
      actorName: member.name || 'Admin', actorId: req.auth.uid, createdAt: FieldValue.serverTimestamp(),
    });
  }

  const saved = await loadPaymentKeys(workspaceId);
  const accounts = {};
  for (const p of Object.keys(PROVIDER_NAMES)) {
    const k = keysOf(saved, p);
    accounts[p] = {
      connected: !!k,
      mode: modeOf(p, k),
      // Masked: the Razorpay Key ID is publishable; secrets are never returned.
      hint: !k ? null : p === 'razorpay' ? k.keyId : p === 'stripe' ? `${k.secretKey.slice(0, 8)}${hint(k.secretKey)}` : hint(k.clientId),
      env: p === 'paypal' && k ? k.env || 'sandbox' : null,
    };
  }
  return { accounts };
});

// =====================================================================
// Callable: createPayment — starts a payment for an order.
//   purpose: 'checkout' (storefront rules) | 'balance' (amount due) | 'custom' (staff only)
// =====================================================================
export const createPayment = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in required');
  const { workspaceId, orderId, provider, purpose = 'balance', amount: requested, returnUrl } = req.data || {};
  if (!PROVIDER_NAMES[provider]) throw new HttpsError('invalid-argument', 'Unknown provider');
  if (!orderId) throw new HttpsError('invalid-argument', 'orderId is required');
  const ws = await loadWorkspace(workspaceId);
  if (!featureOn(await loadBilling(workspaceId), 'onlinePayments')) throw new HttpsError('failed-precondition', PLAN_PAY_OFF);
  const keys = await loadPaymentKeys(workspaceId);
  const status = providerStatus(ws, keys)[provider];
  if (!status.available) throw new HttpsError('failed-precondition', status.reason || 'Provider unavailable');
  const k = keysOf(keys, provider); // this store's own provider account

  const orderSnap = await db.doc(`workspaces/${workspaceId}/orders/${orderId}`).get();
  if (!orderSnap.exists) throw new HttpsError('not-found', 'Order not found');
  const o = orderSnap.data();
  const staff = await isMember(workspaceId, req.auth.uid);
  const due = Math.max(0, round2((Number(o.total) || 0) - (Number(o.paid) || 0)));

  let amount;
  if (purpose === 'checkout') amount = checkoutAmount(ws, o);
  else if (purpose === 'custom') {
    if (!staff) throw new HttpsError('permission-denied', 'Only staff can request a custom amount');
    amount = Math.min(round2(requested), due);
  } else amount = due;
  amount = round2(amount);
  if (!(amount >= 1)) throw new HttpsError('failed-precondition', 'Nothing to pay on this order');

  const currency = status.currency;
  const sessionRef = db.collection(`workspaces/${workspaceId}/paymentSessions`).doc();
  const name = storeName(ws);
  const label = orderLabel(o);
  // A storefront checkout in "deposit only" mode collects the security deposit, not the rental.
  const kind = purpose === 'checkout' && ws?.settings?.checkout?.paymentMode === 'deposit' ? 'deposit' : 'charge';
  const base = { provider, orderId, amount, currency, purpose, kind, mode: status.mode, status: 'pending', createdBy: req.auth.uid, staff, createdAt: FieldValue.serverTimestamp() };

  if (provider === 'razorpay') {
    const rz = await razorpayCreateOrder(k, amount, currency, sessionRef.id, { workspaceId, orderId, sessionId: sessionRef.id });
    await sessionRef.set({ ...base, providerRef: rz.id });
    return {
      provider, sessionId: sessionRef.id, keyId: status.keyId, providerOrderId: rz.id, amount, amountMinor: rz.amount, currency,
      name, description: `Order ${label}`, prefill: { name: o.customerName || '', email: o.customerEmail || '', contact: o.customerPhone || '' },
      brandColor: ws?.settings?.store?.brandColor || '#6431DD', mode: status.mode,
    };
  }

  const ret = checkReturnUrl(returnUrl);
  const q = (extra) => `${ret}?provider=${provider}&w=${encodeURIComponent(workspaceId)}&s=${sessionRef.id}${extra}`;

  if (provider === 'stripe') {
    const stripe = await loadStripe(k.secretKey);
    const cs = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{ quantity: 1, price_data: { currency: currency.toLowerCase(), unit_amount: minorFor(amount, currency), product_data: { name: `${name} — Order ${label}` } } }],
      customer_email: isEmail(o.customerEmail) ? o.customerEmail : undefined,
      success_url: q('&cs={CHECKOUT_SESSION_ID}'),
      cancel_url: q('&cancelled=1'),
      metadata: { workspaceId, orderId, sessionId: sessionRef.id },
    }).catch((e) => { throw new HttpsError('failed-precondition', `Stripe: ${e.message}`); });
    await sessionRef.set({ ...base, providerRef: cs.id });
    return { provider, sessionId: sessionRef.id, url: cs.url, amount, currency, mode: status.mode };
  }

  // PayPal
  const r = await paypalApi(k, 'POST', '/v2/checkout/orders', {
    intent: 'CAPTURE',
    purchase_units: [{ reference_id: sessionRef.id, custom_id: `${workspaceId}:${orderId}`, description: `${name} — Order ${label}`.slice(0, 127), amount: { currency_code: currency, value: amount.toFixed(ZERO_DECIMAL.has(currency) ? 0 : 2) } }],
    application_context: { brand_name: name.slice(0, 127), user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING', return_url: q(''), cancel_url: q('&cancelled=1') },
  });
  if (!r.ok) throw new HttpsError('failed-precondition', `PayPal: ${r.body?.message || r.status}`);
  const approve = (r.body.links || []).find((l) => l.rel === 'approve' || l.rel === 'payer-action');
  await sessionRef.set({ ...base, providerRef: r.body.id });
  return { provider, sessionId: sessionRef.id, url: approve?.href, amount, currency, mode: status.mode };
});

// =====================================================================
// Callable: verifyPayment — confirms with the provider, then records it.
// =====================================================================
export const verifyPayment = onCall({ secrets: MAIL_SECRETS }, async (req) => {
  const { workspaceId, sessionId, razorpay, stripeSessionId, paypalToken } = req.data || {};
  if (!workspaceId || !sessionId) throw new HttpsError('invalid-argument', 'workspaceId and sessionId are required');
  const ws = await loadWorkspace(workspaceId);
  const sessionRef = db.doc(`workspaces/${workspaceId}/paymentSessions/${sessionId}`);
  const ses = await sessionRef.get();
  if (!ses.exists) throw new HttpsError('not-found', 'Payment session not found');
  const s = ses.data();
  const result = (extra = {}) => ({ ok: true, amount: s.amount, currency: s.currency, provider: s.provider, orderId: s.orderId, storeName: storeName(ws), slug: ws.slug, mode: s.mode, ...extra });
  if (s.status === 'paid') return result({ already: true });
  // Verified against the same store's own provider account that created the payment.
  const k = keysOf(await loadPaymentKeys(workspaceId), s.provider);
  if (!k) throw new HttpsError('failed-precondition', `${PROVIDER_NAMES[s.provider] || 'The provider'} is no longer connected for this store.`);

  let txnId;
  if (s.provider === 'razorpay') {
    const { paymentId, signature } = razorpay || {};
    if (!paymentId || !signature) throw new HttpsError('invalid-argument', 'Missing Razorpay payment details');
    const expected = crypto.createHmac('sha256', k.keySecret).update(`${s.providerRef}|${paymentId}`).digest('hex');
    const ok = expected.length === signature.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
    if (!ok) throw new HttpsError('permission-denied', 'Payment signature mismatch');
    txnId = paymentId;
  } else if (s.provider === 'stripe') {
    if (stripeSessionId !== s.providerRef) throw new HttpsError('invalid-argument', 'Session mismatch');
    const stripe = await loadStripe(k.secretKey);
    const cs = await stripe.checkout.sessions.retrieve(stripeSessionId);
    if (cs.payment_status !== 'paid') return { ok: false, status: cs.payment_status, message: 'Payment not completed yet.' };
    txnId = typeof cs.payment_intent === 'string' ? cs.payment_intent : cs.payment_intent?.id || cs.id;
  } else {
    if (paypalToken !== s.providerRef) throw new HttpsError('invalid-argument', 'Order mismatch');
    let r = await paypalApi(k, 'POST', `/v2/checkout/orders/${s.providerRef}/capture`);
    if (!r.ok && r.body?.details?.some((d) => d.issue === 'ORDER_ALREADY_CAPTURED')) r = await paypalApi(k, 'GET', `/v2/checkout/orders/${s.providerRef}`);
    if (!r.ok || r.body.status !== 'COMPLETED') return { ok: false, status: r.body?.status || r.status, message: 'Payment was not approved.' };
    txnId = r.body.purchase_units?.[0]?.payments?.captures?.[0]?.id || s.providerRef;
  }

  const rec = await recordPayment(workspaceId, sessionRef, txnId);
  if (!rec.already && rec.order && isEmail(rec.order.customerEmail)) {
    const cur = s.currency;
    const body = `Hi ${rec.order.customerName || 'there'},\n\nWe've received your payment of ${cur} ${s.amount.toFixed(2)} for order ${orderLabel(rec.order)}.\nTransaction reference: ${txnId}\n\nThank you,\n${storeName(ws)}`;
    await sendMail(workspaceId, ws, { to: rec.order.customerEmail, subject: `Payment received — ${storeName(ws)}`, body, context: 'payments', entityId: s.orderId })
      .catch((e) => logger.warn('receipt email failed', e.message));
  }
  return result({ transactionId: txnId });
});

// =====================================================================
// ---------- Account emails (Booqora branded) ----------
// Email verification and password reset for Booqora accounts, sent from the platform's own
// SMTP in the Booqora layout instead of Firebase's plain default. The links are Firebase's own
// (generated by the Admin SDK), so they work exactly as before.
const APP_URL = () => env('APP_URL', 'https://booqora-platform.web.app').replace(/\/+$/, '');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** One account email per address and kind each minute. Returns null when one was just sent. */
async function accountMailAllowed(kind, email) {
  const ref = db.doc(`authMailThrottle/${crypto.createHash('sha256').update(`${kind}:${email}`).digest('hex')}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const last = snap.exists ? snap.data().at?.toMillis?.() || 0 : 0;
    if (Date.now() - last < 60_000) return null;
    tx.set(ref, { at: Timestamp.now(), kind });
    return ref;
  });
}

// Callable: accountEmail { action: 'verify' } (signed in) or { action: 'reset', email }.
// A reset for an unknown address answers the same as a real one, so addresses cannot be probed.
export const accountEmailSend = onCall({ secrets: MAIL_SECRETS }, async (req) => {
  const action = String(req.data?.action || '');
  let email;
  if (action === 'verify') {
    if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
    if (req.auth.token.email_verified) return { ok: true, alreadyVerified: true };
    email = String(req.auth.token.email || '').toLowerCase();
    if (!email) throw new HttpsError('failed-precondition', 'This account has no email address.');
  } else if (action === 'reset') {
    email = String(req.data?.email || '').trim().toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email)) throw new HttpsError('invalid-argument', 'Enter a valid email address.');
  } else {
    throw new HttpsError('invalid-argument', 'Unknown email action.');
  }
  const slot = await accountMailAllowed(action, email);
  if (!slot) {
    throw new HttpsError('resource-exhausted', 'An email was just sent. Check your inbox (and spam), or try again in a minute.');
  }
  let user;
  try {
    user = await getAuth().getUserByEmail(email);
  } catch (e) {
    if (e.code === 'auth/user-not-found') return { ok: true };
    throw e;
  }
  let link;
  try {
    link = action === 'verify' ? await getAuth().generateEmailVerificationLink(email) : await getAuth().generatePasswordResetLink(email);
  } catch (e) {
    await slot.delete().catch(() => {});
    // Firebase limits how many links one account can get in a short time.
    if (/TOO_MANY_ATTEMPTS|too-many-requests/i.test(`${e.code} ${e.message}`)) {
      throw new HttpsError('resource-exhausted', 'Too many emails were requested for this account. Please wait about an hour, then try once more.');
    }
    logger.error('accountEmail link failed', e);
    return { ok: false, fallback: true };
  }
  const mail = accountEmail(action, { appUrl: APP_URL(), email, firstName: (user.displayName || '').trim().split(/\s+/)[0], link });
  try {
    await (await mailer()).sendMail({ from: `"Booqora" <${MAIL_FROM_ADDRESS.value()}>`, to: email, subject: mail.subject, text: mail.text, html: mail.html });
  } catch (e) {
    // The mail server refused (for example a revoked SMTP password). Free the slot and let the
    // app send Firebase's own email instead, so the person still gets a link.
    logger.error('accountEmail failed; the app falls back to Firebase email', e);
    await slot.delete().catch(() => {});
    return { ok: false, fallback: true };
  }
  return { ok: true };
});

// Callable: sendEmail — staff send an email from the workspace (SMTP).
// =====================================================================
export const sendEmail = onCall({ secrets: MAIL_SECRETS }, async (req) => {
  if (!req.auth || req.auth.token.firebase?.sign_in_provider === 'anonymous') throw new HttpsError('unauthenticated', 'Sign in required');
  const { workspaceId, to, subject, body, context, entityId, cc } = req.data || {};
  const ws = await loadWorkspace(workspaceId);
  if (!(await isMember(workspaceId, req.auth.uid))) throw new HttpsError('permission-denied', 'Not a member of this workspace');
  const recipients = (Array.isArray(to) ? to : String(to || '').split(',')).map((s) => s.trim()).filter(Boolean);
  if (!recipients.length || !recipients.every(isEmail)) throw new HttpsError('invalid-argument', 'Enter valid recipient email addresses');
  if (recipients.length > 20) throw new HttpsError('invalid-argument', 'Too many recipients');
  if (!subject || !body) throw new HttpsError('invalid-argument', 'Subject and message are required');
  const member = (await db.doc(`workspaces/${workspaceId}/members/${req.auth.uid}`).get()).data();
  return sendMail(workspaceId, ws, {
    to: recipients.join(', '), subject: String(subject).slice(0, 300), body: String(body).slice(0, 20000),
    context: context || 'general', entityId: entityId || null, sentBy: member?.name || req.auth.uid,
    cc: (Array.isArray(cc) ? cc : []).filter(isEmail),
  });
});

// =====================================================================
// Online store orders — priced, taxed, stock-checked and numbered on the server.
// Mirrors lib/data/pricing.dart so the storefront and the order editor agree.
// =====================================================================
const UNIT_HOURS = { hour: 1, day: 24, week: 168, month: 720 };
const HOLDING = new Set(['reserved', 'started']);

function periods(start, end, per) {
  if (!start || !end || end <= start) return 1;
  const hours = (end - start) / 3600000;
  return Math.max(1, Math.ceil(hours / (UNIT_HOURS[per] || 24)));
}

function structurePrice(st, start, end) {
  let p = periods(start, end, st.interval || 'day');
  const min = Number(st.minimum) || 0;
  if (p < min) p = min;
  const tiers = [...(st.tiers || [])].sort((a, b) => (Number(a.upTo) || 0) - (Number(b.upTo) || 0));
  if (!tiers.length) return 0;
  for (const t of tiers) if (p <= (Number(t.upTo) || 0)) return Number(t.price) || 0;
  const last = tiers[tiers.length - 1];
  const lastUpTo = Number(last.upTo) || 1, lastPrice = Number(last.price) || 0;
  return lastPrice + (p - lastUpTo) * (lastUpTo === 0 ? 0 : lastPrice / lastUpTo);
}

function unitPrice(p, start, end, structure) {
  if (p.chargeEnabled === false) return 0;
  const base = Number(p.price) || 0;
  const type = p.type || 'rental';
  switch (p.pricingMethod || 'flat') {
    case 'fixed': return base;
    case 'none': return 0;
    case 'structure':
      if (structure) return structurePrice(structure, start, end);
      return base * periods(start, end, p.pricePer || 'day');
    default:
      if (type === 'sale' || type === 'service') return base;
      return base * periods(start, end, p.pricePer || 'day');
  }
}

const toDate = (v) => (v?.toDate ? v.toDate() : v ? new Date(v) : null);

/** Units of a product free in [start, end) — same rules as Pricing.available in the apps. */
function availableUnits(pid, p, start, end, orders, downtimes) {
  const now = new Date();
  const isSale = (p.type || 'rental') === 'sale';
  const bufBefore = (Number(p.bufferBefore) || 0) * 3600000;
  const bufAfter = (Number(p.bufferAfter) || 0) * 3600000;
  let used = 0;
  for (const o of orders) {
    const st = o.status;
    if (!HOLDING.has(st)) continue;
    let s = toDate(o.startsAt), e = toDate(o.stopsAt);
    if (!s || !e) continue;
    if (isSale) {
      if (st === 'started') continue; // already deducted from stock at pickup
      e = new Date(8640000000000000); // a sold item never comes back
    } else if (st === 'started') {
      const picked = toDate(o.pickedUpAt);
      if (picked && picked < s) s = picked; // picked up early: out from the pickup
      else if (s > now) s = now;
      if (e < now && e < end) e = end; // late: holds stock until returned
    }
    if (!(new Date(start - bufAfter) < e && s < new Date(+end + bufBefore))) continue;
    for (const l of o.lines || []) if (l.productId === pid) used += Number(l.qty) || 0;
  }
  for (const d of downtimes) {
    if (d.productId !== pid || !['scheduled', 'started'].includes(d.status)) continue;
    const s = toDate(d.startsAt), e = toDate(d.endsAt) || new Date('2100-01-01');
    if (s && start < e && s < end) used += Number(d.quantity) || 1;
  }
  return Math.trunc(Number(p.quantity) || 0) - used;
}

function couponError(c, subtotal, eligible, now) {
  if (!c) return 'This coupon code is not valid';
  if (c.active === false) return 'This coupon is not active';
  const s = toDate(c.startsAt), e = toDate(c.endsAt);
  if (s && s > now) return 'This coupon is not valid yet';
  if (e && e < now) return 'This coupon has expired';
  if ((Number(c.maxUses) || 0) > 0 && (Number(c.uses) || 0) >= Number(c.maxUses)) return 'This coupon has reached its usage limit';
  if ((Number(c.minimumSpend) || 0) > 0 && subtotal < Number(c.minimumSpend)) return `A minimum spend of ${Number(c.minimumSpend).toFixed(2)} is required`;
  if (eligible <= 0) return 'No products in your cart are eligible for this coupon';
  return null;
}

/** Builds the full priced order for a storefront cart. Throws HttpsError on invalid input. */
async function priceOnlineOrder(wid, ws, input, account = null) {
  const start = new Date(input.start), end = new Date(input.end);
  if (isNaN(start) || isNaN(end) || end <= start) throw new HttpsError('invalid-argument', 'The return date must be after the pickup date');
  if (start < new Date(Date.now() - 5 * 60000)) throw new HttpsError('invalid-argument', 'The pickup time has already passed. Please choose a new time.');
  const cart = (Array.isArray(input.lines) ? input.lines : [])
    .map((l) => ({ productId: String(l?.productId || ''), qty: Math.trunc(Number(l?.qty) || 0) }))
    .filter((l) => l.productId && l.qty > 0);
  if (!cart.length) throw new HttpsError('invalid-argument', 'Your cart is empty');
  if (cart.length > 100 || cart.some((l) => l.qty > 1000)) throw new HttpsError('invalid-argument', 'Too many items');

  const W = (c) => db.collection(`workspaces/${wid}/${c}`);
  const ids = [...new Set(cart.map((l) => l.productId))];
  const [prodSnaps, taxSnap, ordSnap, dtSnap] = await Promise.all([
    db.getAll(...ids.map((id) => W('products').doc(id))),
    W('taxProfiles').get(),
    W('orders').where('status', 'in', ['reserved', 'started']).get(),
    W('downtimes').get(),
  ]);
  const products = {};
  for (const s of prodSnaps) {
    const p = s.data();
    if (!s.exists || p.showInStore === false || (p.status || 'active') === 'archived') throw new HttpsError('failed-precondition', 'An item in your cart is no longer available. Please refresh the store.');
    products[s.id] = p;
  }
  const taxRates = Object.fromEntries(taxSnap.docs.map((d) => [d.id, Number(d.data().rate) || 0]));
  const structIds = [...new Set(Object.values(products).filter((p) => p.pricingMethod === 'structure' && p.pricingStructureId).map((p) => p.pricingStructureId))];
  const structs = {};
  if (structIds.length) for (const s of await db.getAll(...structIds.map((id) => W('pricingStructures').doc(id)))) if (s.exists) structs[s.id] = s.data();
  const orders = ordSnap.docs.map((d) => d.data());
  const downtimes = dtSnap.docs.map((d) => d.data());

  // Merge duplicate cart lines, then price each one.
  const merged = new Map();
  for (const l of cart) merged.set(l.productId, (merged.get(l.productId) || 0) + l.qty);
  const lines = [], problems = [];
  let i = 0;
  for (const [pid, qty] of merged) {
    const p = products[pid];
    const unit = round2(unitPrice(p, start, end, structs[p.pricingStructureId]));
    const type = p.type || 'rental';
    if (type !== 'service') {
      const avail = availableUnits(pid, p, start, end, orders, downtimes);
      if (qty > avail && p.allowShortage !== true) {
        problems.push({ productId: pid, name: p.name || 'Item', requested: qty, available: Math.max(0, avail) });
      }
    }
    const images = Array.isArray(p.imageUrls) ? p.imageUrls : [];
    lines.push({
      id: `l${Date.now()}${i++}`, kind: 'product', productId: pid, name: p.name || 'Item', qty,
      unitPrice: unit,
      periods: type === 'rental' && (p.pricingMethod || 'flat') !== 'fixed' ? periods(start, end, p.pricePer || 'day') : 1,
      total: round2(unit * qty),
      taxRate: p.taxable === false ? 0 : taxRates[p.taxProfileId] || 0,
      imageUrl: images[0] || '',
    });
  }
  // Delivery fee from Online store → Fulfillment (free above the threshold).
  const ff = ws?.settings?.fulfillment || {};
  const fulfillment = input.fulfillment === 'delivery' ? 'delivery' : 'pickup';
  const goods = round2(lines.reduce((a, l) => a + l.total, 0));
  const fee = Number(ff.deliveryFee) || 0, freeAbove = Number(ff.freeDeliveryThreshold) || 0;
  if (fulfillment === 'delivery' && fee > 0 && !(freeAbove > 0 && goods >= freeAbove)) {
    lines.push({ id: `l${Date.now()}d`, kind: 'custom', name: 'Delivery', qty: 1, unitPrice: round2(fee), periods: 1, total: round2(fee), taxRate: 0, imageUrl: '' });
  }
  const subtotal = round2(lines.reduce((a, l) => a + l.total, 0));

  // Existing customer (matched by e-mail) — their discount and deposit preferences apply.
  const email = String(input.customer?.email || '').trim();
  let customer = account;
  if (!customer && isEmail(email)) {
    for (const e of [...new Set([email, email.toLowerCase()])]) {
      const q = await W('customers').where('email', '==', e).limit(1).get();
      if (!q.empty) { customer = { id: q.docs[0].id, ...q.docs[0].data() }; break; }
    }
  }

  // Coupon.
  const code = String(input.couponCode || '').trim().toUpperCase();
  let coupon = null, couponDiscount = 0, couponMessage = null;
  if (code) {
    const q = await W('coupons').where('code', '==', code).limit(1).get();
    const c = q.empty ? null : { id: q.docs[0].id, ...q.docs[0].data() };
    const eligible = !c ? 0 : (c.eligible || 'all') === 'all' ? subtotal : lines.reduce((a, l) => {
      const p = products[l.productId];
      if (!p) return a;
      const ok = c.eligible === 'products' ? (c.productIds || []).includes(l.productId) : (p.collectionIds || []).some((x) => (c.collectionIds || []).includes(x));
      return ok ? a + l.total : a;
    }, 0);
    couponMessage = couponError(c, subtotal, eligible, new Date());
    if (!couponMessage && c.onePerCustomer && customer) {
      const used = await W('orders').where('customerId', '==', customer.id).get();
      if (used.docs.some((d) => d.data().couponCode === code && d.data().status !== 'canceled')) couponMessage = 'You have already used this coupon';
    }
    if (!couponMessage) {
      coupon = c;
      const v = Number(c.value) || 0;
      couponDiscount = round2(c.discountType === 'fixed' ? Math.min(v, eligible) : (eligible * v) / 100);
    }
  }
  const blocksCustomerDiscount = coupon && coupon.stackWithCustomerDiscount === false;
  const discountPercent = blocksCustomerDiscount ? 0 : Number(customer?.discountPercent) || 0;

  // Totals (same maths as Pricing.totals).
  const pricesIncludeTax = ws?.settings?.taxes?.pricesIncludeTax === true;
  let discountTotal = round2((subtotal * discountPercent) / 100 + couponDiscount);
  if (discountTotal > subtotal) discountTotal = subtotal;
  const afterDiscount = subtotal - discountTotal;
  const ratio = subtotal === 0 ? 0 : afterDiscount / subtotal;
  let tax = 0;
  for (const l of lines) {
    if (!(l.taxRate > 0)) continue;
    const lt = l.total * ratio;
    tax += pricesIncludeTax ? lt - lt / (1 + l.taxRate / 100) : (lt * l.taxRate) / 100;
  }
  const taxTotal = round2(tax);
  const total = round2(pricesIncludeTax ? afterDiscount : afterDiscount + tax);

  // Deposit (workspace default or the customer's own setting).
  const pricing = ws?.settings?.pricing || {};
  let mode = customer?.depositMode && customer.depositMode !== 'default' ? customer.depositMode : pricing.depositMode || 'product';
  let value = customer?.depositMode && customer.depositMode !== 'default' ? Number(customer.depositValue) || 0 : pricing.depositValue ?? 100;
  const productPct = mode === 'product' ? Number(pricing.depositValue ?? 100) : 100;
  let deposit = lines.reduce((a, l) => a + (l.productId ? (Number(products[l.productId].deposit) || 0) * l.qty * productPct / 100 : 0), 0);
  if (mode === 'none') deposit = 0;
  else if (mode === 'percentage') deposit = (total * Number(value)) / 100;
  else if (mode === 'fixed') deposit = Number(value) || 0;

  return {
    start, end, lines, problems, customer, coupon, code: coupon ? code : '', couponMessage, fulfillment,
    totals: {
      subtotal, discountPercent, couponDiscount, discountTotal, taxTotal, total, deposit: round2(deposit),
      itemCount: lines.filter((l) => l.productId).reduce((a, l) => a + l.qty, 0), pricesIncludeTax,
    },
  };
}

const publicQuote = (q) => ({
  lines: q.lines.map(({ productId, name, qty, unitPrice: u, total, taxRate, kind }) => ({ productId: productId || null, kind, name, qty, unitPrice: u, total, taxRate })),
  problems: q.problems,
  couponCode: q.code,
  couponMessage: q.couponMessage,
  totals: q.totals,
});

// =====================================================================
// Callable: onlineOrder — quote or place a storefront booking request.
//   { slug, start, end, lines:[{productId, qty}], couponCode?, mode:'quote'|'place',
//     customer:{name, email, phone}, fulfillment, address, note }
// =====================================================================
export const onlineOrder = onCall(async (req) => {
  const input = req.data || {};
  const wid = await resolveWorkspaceId({ slug: input.slug });
  const ws = await loadWorkspace(wid);
  if (ws?.settings?.store?.enabled === false) throw new HttpsError('failed-precondition', 'This store is not taking bookings right now');
  if (!featureOn(await loadBilling(wid), 'onlineStore')) throw new HttpsError('failed-precondition', PLAN_STORE_OFF);
  // Signed-in store customers book under their own account.
  const account = await findAccountCustomer(wid, req.auth);
  const q = await priceOnlineOrder(wid, ws, input, account);
  if (input.mode !== 'place') return publicQuote(q);

  const c = input.customer || {};
  const name = (String(c.name || '').trim() || account?.name || '').slice(0, 200);
  const email = (String(c.email || '').trim() || account?.email || '').slice(0, 200);
  const phone = (String(c.phone || '').trim() || account?.phone || '').slice(0, 50);
  const authUid = isCustomerAuth(req.auth) && String(req.auth.token.email).toLowerCase() === email.toLowerCase() ? req.auth.uid : null;
  if (!name) throw new HttpsError('invalid-argument', 'Please enter your name');
  if (!isEmail(email)) throw new HttpsError('invalid-argument', 'Please enter a valid email address');
  if (q.problems.length) throw new HttpsError('failed-precondition', 'Some items are no longer available for these dates', { problems: q.problems });
  if (input.couponCode && !q.coupon) throw new HttpsError('failed-precondition', q.couponMessage || 'This coupon cannot be applied');

  const fulfillment = q.fulfillment;
  const a = input.address || {};
  let locationId = String(ws?.settings?.fulfillment?.pickupLocationId || '');
  if (!locationId) {
    const locs = await db.collection(`workspaces/${wid}/locations`).get();
    const def = locs.docs.find((d) => d.data().isDefault) || locs.docs[0];
    locationId = def ? def.id : '';
  }
  const address = fulfillment === 'delivery'
    ? Object.fromEntries(['line1', 'city', 'state', 'zip', 'country'].map((k) => [k, String(a[k] || '').trim().slice(0, 200)]))
    : {};
  const note = String(input.note || '').trim().slice(0, 2000);
  const wsRef = db.doc(`workspaces/${wid}`);
  const W = (col) => db.collection(`workspaces/${wid}/${col}`);
  const orderRef = W('orders').doc();
  const now = FieldValue.serverTimestamp();

  const result = await db.runTransaction(async (tx) => {
    const wsSnap = await tx.get(wsRef);
    const counters = wsSnap.data()?.counters || {};
    const number = (Number(counters.order) || 0) + 1;
    const updates = { 'counters.order': number };

    // Register the customer on their first booking.
    let customerId = q.customer?.id;
    if (!customerId) {
      const custNumber = (Number(counters.customer) || 0) + 1;
      updates['counters.customer'] = custNumber;
      const custRef = W('customers').doc();
      customerId = custRef.id;
      tx.set(custRef, {
        number: custNumber, name, email, phone, type: 'individual', marketing: false, discountPercent: 0,
        depositMode: 'default', depositValue: 0,
        addresses: fulfillment === 'delivery' ? [{ label: 'Delivery', ...address, isMain: true }] : [],
        customFields: {}, balanceDue: 0, orderCount: 1, revenue: 0, latestOrderAt: Timestamp.fromDate(q.start),
        source: 'online', tags: ['online'], createdAt: now, updatedAt: now, createdBy: 'online',
        ...(authUid ? { authUid } : {}),
      });
      tx.set(W('activity').doc(), { entity: 'customers', entityId: customerId, action: 'created', label: `${name} (online store)`, actorName: name, actorId: 'online', createdAt: now });
    } else {
      tx.update(W('customers').doc(customerId), { orderCount: FieldValue.increment(1), latestOrderAt: Timestamp.fromDate(q.start), updatedAt: now });
    }
    tx.update(wsRef, updates);

    const t = q.totals;
    tx.set(orderRef, {
      number, source: 'online', status: 'draft', paymentStatus: paymentStatus(t.total, 0),
      customerId, customerName: name, customerEmail: email, customerPhone: phone,
      billingAddress: {}, deliveryAddress: address, fulfillment, locationId,
      startsAt: Timestamp.fromDate(q.start), stopsAt: Timestamp.fromDate(q.end),
      lines: q.lines,
      discountPercent: t.discountPercent, couponCode: q.code, couponDiscount: t.couponDiscount,
      subtotal: t.subtotal, discountTotal: t.discountTotal, taxTotal: t.taxTotal, total: t.total,
      deposit: t.deposit, paid: 0, due: t.total, itemCount: t.itemCount,
      note, customFields: {}, tags: ['online'], createdAt: now, updatedAt: now, createdBy: 'online',
    });
    if (q.coupon) tx.update(W('coupons').doc(q.coupon.id), { uses: FieldValue.increment(1) });
    if (note) tx.set(W('notes').doc(), { entity: 'orders', entityId: orderRef.id, text: `Customer note: ${note}`, authorName: name, authorId: 'online', createdAt: now });
    tx.set(W('activity').doc(), { entity: 'orders', entityId: orderRef.id, action: 'created', label: `Order #${number} (online store)`, actorName: name, actorId: 'online', createdAt: now });
    return { number, customerId };
  });

  return { orderId: orderRef.id, workspaceId: wid, number: result.number, ...publicQuote(q) };
});

// =====================================================================
// Customer accounts for the online store.
// A store customer is a Firebase Auth user (separate session from staff) linked to a
// workspace customer record via `authUid`. Past bookings made with the same e-mail are
// linked only once that e-mail is verified, so nobody can claim someone else's orders.
// =====================================================================
const isCustomerAuth = (auth) => !!auth && auth.token?.firebase?.sign_in_provider !== 'anonymous' && !!auth.token?.email;

async function findAccountCustomer(wid, auth, { link = true } = {}) {
  if (!isCustomerAuth(auth)) return null;
  const W = db.collection(`workspaces/${wid}/customers`);
  const byUid = await W.where('authUid', '==', auth.uid).limit(1).get();
  if (!byUid.empty) return { id: byUid.docs[0].id, ...byUid.docs[0].data() };
  if (!auth.token.email_verified) return null;
  const email = String(auth.token.email);
  for (const e of [...new Set([email, email.toLowerCase()])]) {
    const q = await W.where('email', '==', e).limit(5).get();
    const free = q.docs.find((d) => !d.data().authUid);
    if (free) {
      if (link) await free.ref.update({ authUid: auth.uid, updatedAt: FieldValue.serverTimestamp() });
      return { id: free.id, ...free.data(), authUid: auth.uid };
    }
  }
  return null;
}

const iso = (v) => toDate(v)?.toISOString() ?? null;
const publicCustomer = (c) => c && ({
  number: c.number ?? null, name: c.name || '', email: c.email || '', phone: c.phone || '',
  address: (c.addresses || []).find((a) => a.isMain) || (c.addresses || [])[0] || null,
});
const publicOrder = (id, o) => ({
  id, number: o.number ?? null, status: o.status, paymentStatus: o.paymentStatus || 'payment_due',
  startsAt: iso(o.startsAt), stopsAt: iso(o.stopsAt), createdAt: iso(o.createdAt), fulfillment: o.fulfillment || 'pickup',
  lines: (o.lines || []).map((l) => ({ name: l.name, qty: l.qty, total: Number(l.total) || 0 })),
  subtotal: Number(o.subtotal) || 0, discountTotal: Number(o.discountTotal) || 0, couponCode: o.couponCode || '',
  taxTotal: Number(o.taxTotal) || 0, total: Number(o.total) || 0, paid: Number(o.paid) || 0,
  due: Math.max(0, round2((Number(o.total) || 0) - (Number(o.paid) || 0))), deposit: Number(o.deposit) || 0,
  note: o.note || '',
});

// =====================================================================
// Callable: storeAccount — { slug, action: 'me' | 'register' | 'orders' | 'update', ... }
// =====================================================================
export const storeAccount = onCall(async (req) => {
  const input = req.data || {};
  if (!isCustomerAuth(req.auth)) throw new HttpsError('unauthenticated', 'Please sign in to your account');
  const wid = await resolveWorkspaceId({ slug: input.slug });
  const ws = await loadWorkspace(wid);
  const W = (c) => db.collection(`workspaces/${wid}/${c}`);
  const email = String(req.auth.token.email);
  const verified = req.auth.token.email_verified === true;
  let customer = await findAccountCustomer(wid, req.auth);

  if (input.action === 'register' && !customer) {
    // Is there already a customer with this e-mail? Then the account must verify it first.
    const existing = [];
    for (const e of [...new Set([email, email.toLowerCase()])]) existing.push(...(await W('customers').where('email', '==', e).limit(1).get()).docs);
    if (existing.length) return { customer: null, emailVerified: verified, needsVerification: true, storeName: storeName(ws) };
    const name = String(input.name || '').trim().slice(0, 200) || email.split('@')[0];
    const phone = String(input.phone || '').trim().slice(0, 50);
    const ref = W('customers').doc();
    await db.runTransaction(async (tx) => {
      const wsSnap = await tx.get(db.doc(`workspaces/${wid}`));
      const number = (Number(wsSnap.data()?.counters?.customer) || 0) + 1;
      const now = FieldValue.serverTimestamp();
      tx.update(db.doc(`workspaces/${wid}`), { 'counters.customer': number });
      tx.set(ref, {
        number, name, email, phone, type: 'individual', marketing: input.marketing === true, discountPercent: 0,
        depositMode: 'default', depositValue: 0, addresses: [], customFields: {}, balanceDue: 0, orderCount: 0, revenue: 0,
        authUid: req.auth.uid, source: 'online', tags: ['online', 'account'], createdAt: now, updatedAt: now, createdBy: 'online',
      });
      tx.set(W('activity').doc(), { entity: 'customers', entityId: ref.id, action: 'created', label: `${name} (store account)`, actorName: name, actorId: 'online', createdAt: now });
    });
    customer = { id: ref.id, ...(await ref.get()).data() };
  }

  if (input.action === 'update') {
    if (!customer) throw new HttpsError('failed-precondition', 'Your account is not linked to this store yet');
    const patch = { updatedAt: FieldValue.serverTimestamp() };
    if (typeof input.name === 'string' && input.name.trim()) patch.name = input.name.trim().slice(0, 200);
    if (typeof input.phone === 'string') patch.phone = input.phone.trim().slice(0, 50);
    if (input.address && typeof input.address === 'object') {
      const a = input.address;
      patch.addresses = [{ label: 'Main', isMain: true, ...Object.fromEntries(['line1', 'city', 'state', 'zip', 'country'].map((k) => [k, String(a[k] || '').trim().slice(0, 200)])) }];
    }
    await W('customers').doc(customer.id).update(patch);
    customer = { ...customer, ...patch };
  }

  const out = { customer: publicCustomer(customer), emailVerified: verified, needsVerification: !customer && !verified, storeName: storeName(ws) };
  if (input.action === 'orders' && customer) {
    const snap = await W('orders').where('customerId', '==', customer.id).get();
    out.orders = snap.docs
      .map((d) => publicOrder(d.id, d.data()))
      .filter((o) => o.status !== 'canceled' || o.number)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  }
  return out;
});

// =====================================================================
// Trigger: order status changes → sold items leave stock at pickup.
// Runs for every app (platform, mobile, bulk actions), so stock stays right.
// =====================================================================
export const onOrderStatus = onDocumentUpdated('workspaces/{wid}/orders/{oid}', async (event) => {
  const before = event.data?.before?.data(), after = event.data?.after?.data();
  if (!before || !after || before.status === after.status) return;
  const orderRef = event.data.after.ref;
  // When items actually went out and came back (the calendar and availability use these).
  if (after.status === 'started' && before.status !== 'returned') await orderRef.update({ pickedUpAt: FieldValue.serverTimestamp() });
  else if (after.status === 'returned') await orderRef.update({ returnedAt: FieldValue.serverTimestamp() });
  else if (['reserved', 'draft'].includes(after.status) && before.status === 'started') await orderRef.update({ pickedUpAt: FieldValue.delete() });
  const wasOut = before.status === 'started', isOut = after.status === 'started';
  // Leaving "started" for returned/archived keeps the sale; undoing a pickup or cancelling restocks it.
  let sign = 0;
  if (!wasOut && isOut && !['returned', 'archived'].includes(before.status)) sign = -1;
  else if (wasOut && ['reserved', 'draft', 'canceled'].includes(after.status)) sign = 1;
  if (!sign) return;
  const lines = (after.lines || []).filter((l) => l.productId && (Number(l.qty) || 0) > 0);
  if (!lines.length) return;
  const W = (c) => db.collection(`workspaces/${event.params.wid}/${c}`);
  const snaps = await db.getAll(...[...new Set(lines.map((l) => l.productId))].map((id) => W('products').doc(id)));
  const sale = new Set(snaps.filter((s) => s.exists && s.data().type === 'sale').map((s) => s.id));
  if (!sale.size) return;
  const batch = db.batch();
  for (const l of lines) {
    if (sale.has(l.productId)) batch.update(W('products').doc(l.productId), { quantity: FieldValue.increment(sign * Number(l.qty)), updatedAt: FieldValue.serverTimestamp() });
  }
  batch.set(W('activity').doc(), {
    entity: 'orders', entityId: event.params.oid, action: 'updated',
    label: `${orderLabel(after)}: ${sign < 0 ? 'sold items removed from stock' : 'sold items returned to stock'}`,
    actorName: 'Booqora', actorId: 'system', createdAt: FieldValue.serverTimestamp(),
  });
  await batch.commit();
});

// =====================================================================
// Trigger: online booking received → email the customer and the store.
// =====================================================================
export const onOnlineOrder = onDocumentCreated({ document: 'workspaces/{wid}/orders/{oid}', secrets: MAIL_SECRETS }, async (event) => {
  const o = event.data?.data();
  if (!o || o.source !== 'online') return;
  const wid = event.params.wid;
  const ws = await loadWorkspace(wid);
  const name = storeName(ws);
  const fmt = (d) => (d?.toDate ? d.toDate().toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: ws?.settings?.general?.timezone || 'Asia/Kolkata' }) : '');
  const lines = (o.lines || []).map((l) => `• ${l.qty} × ${l.name}`).join('\n');
  const cur = storeCurrency(ws);
  const money = (n) => `${cur} ${(Number(n) || 0).toFixed(2)}`;
  const summary = `Order ${orderLabel(o)}\n\n${lines}\n\nRental period: ${fmt(o.startsAt)} → ${fmt(o.stopsAt)}\n` +
    (Number(o.discountTotal) > 0 ? `Discount: -${money(o.discountTotal)}${o.couponCode ? ` (${o.couponCode})` : ''}\n` : '') +
    (Number(o.taxTotal) > 0 ? `Tax: ${money(o.taxTotal)}\n` : '') +
    `Total: ${money(o.total)}` +
    (Number(o.deposit) > 0 ? `\nSecurity deposit: ${money(o.deposit)}` : '') +
    (o.note ? `\n\nNote: ${o.note}` : '');

  if (isEmail(o.customerEmail) && ws?.settings?.emails?.sysOrderConfirmation !== false) {
    await sendMail(wid, ws, {
      to: o.customerEmail,
      subject: `We received your booking request — ${name}`,
      body: `Hi ${o.customerName || 'there'},\n\nThanks for your booking request. We'll confirm availability shortly.\n\n${summary}\n\nKind regards,\n${name}`,
      context: 'orders', entityId: event.params.oid,
    }).catch((e) => logger.warn('customer confirmation failed', e.message));
  }
  const storeEmail = ws?.settings?.general?.email;
  if (isEmail(storeEmail)) {
    await sendMail(wid, ws, {
      to: storeEmail,
      subject: `New online booking from ${o.customerName || 'a customer'}`,
      body: `You have a new online booking request.\n\nCustomer: ${o.customerName || ''} (${o.customerEmail || ''}${o.customerPhone ? ', ' + o.customerPhone : ''})\n\n${summary}\n\nOpen Booqora → Orders to review and reserve it.`,
      context: 'orders', entityId: event.params.oid,
    }).catch((e) => logger.warn('store notification failed', e.message));
  }
});
