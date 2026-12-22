// End-to-end tests of the subscription Cloud Functions against the emulators and the fake
// gateway (fake-gateway.mjs). Run through run-tests.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp as adminInit } from 'firebase-admin/app';
import { getAuth as adminAuth } from 'firebase-admin/auth';
import { getFirestore as adminDb, Timestamp as AdminTs } from 'firebase-admin/firestore';
import { initializeApp, deleteApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInWithEmailAndPassword } from 'firebase/auth';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';
import { getFirestore, connectFirestoreEmulator, doc, writeBatch, serverTimestamp, increment, getDoc } from 'firebase/firestore';
import { createFakeGateway, KEYS } from './fake-gateway.mjs';

const PROJECT = 'demo-booqora';
const FN_BASE = `http://127.0.0.1:5001/${PROJECT}/asia-south1`;
const APP_URL = 'http://localhost:5050';
const RETURN = `${APP_URL}/settings/billing`;

adminInit({ projectId: PROJECT });
const adb = adminDb();
const aauth = adminAuth();
const gw = createFakeGateway({ port: 4950, functionsBase: FN_BASE });
const apps = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(250);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A signed-in user with a client SDK (rules apply) and callable functions. */
async function user(email, claims) {
  let u;
  try {
    u = await aauth.getUserByEmail(email);
  } catch {
    u = await aauth.createUser({ email, password: 'secret123', emailVerified: true, displayName: email.split('@')[0] });
  }
  if (claims) await aauth.setCustomUserClaims(u.uid, claims);
  const app = initializeApp({ projectId: PROJECT, apiKey: 'fake-api-key', authDomain: `${PROJECT}.firebaseapp.com` }, `u${apps.length}_${Date.now()}`);
  apps.push(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const fns = getFunctions(app, 'asia-south1');
  connectFunctionsEmulator(fns, '127.0.0.1', 5001);
  const db = getFirestore(app);
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
  await signInWithEmailAndPassword(auth, email, 'secret123');
  await auth.currentUser.getIdToken(true);
  const call = async (name, data) => (await httpsCallable(fns, name, { timeout: 60000 })(data)).data;
  return { uid: u.uid, email, db, call };
}

async function rejects(promise, code, re) {
  try {
    await promise;
  } catch (e) {
    assert.equal(e.code, `functions/${code}`, `expected ${code}, got ${e.code}: ${e.message}`);
    if (re) assert.match(e.message, re);
    return e;
  }
  assert.fail(`expected ${code}${re ? ` (${re})` : ''} but the call succeeded`);
}

/** Creates a workspace exactly like the apps do (one batch, rules apply). */
async function createWorkspace(u, wid, name) {
  const b = writeBatch(u.db);
  b.set(doc(u.db, `workspaces/${wid}`), { name, slug: wid, ownerId: u.uid, counters: { order: 0, customer: 0 }, settings: { pricing: { currency: 'INR' } }, createdAt: serverTimestamp() });
  b.set(doc(u.db, `workspaces/${wid}/members/${u.uid}`), { uid: u.uid, name, email: u.email, role: 'owner', active: true });
  b.set(doc(u.db, `usage/${wid}`), { products: 0, members: 1, updatedAt: serverTimestamp() });
  b.set(doc(u.db, `publicStores/${wid}`), { workspaceId: wid, name, enabled: true });
  b.set(doc(u.db, `users/${u.uid}`), { workspaceId: wid, name, email: u.email }, { merge: true });
  await b.commit();
}

async function addProduct(u, wid, id) {
  const b = writeBatch(u.db);
  b.set(doc(u.db, `workspaces/${wid}/products/${id}`), { name: id, showInStore: true, price: 100, pricePer: 'day', quantity: 5, type: 'rental', createdAt: serverTimestamp() });
  b.update(doc(u.db, `usage/${wid}`), { products: increment(1), op: { col: 'products', id, delta: 1 } });
  await b.commit();
}

const billingOf = async (wid) => (await adb.doc(`billing/${wid}`).get()).data();
let admin, owner, freePlan, proPlan;

before(async () => {
  await gw.start();
  admin = await user('platform@booqora.test', { platformAdmin: true });
  owner = await user('owner@shop.test');
});
after(async () => {
  for (const a of apps) await deleteApp(a).catch(() => {});
  await gw.stop();
});

// ---------------------------------------------------------------- platform admin
test('only the platform owner (custom claim) can use Platform admin', async () => {
  await rejects(owner.call('platformBilling', { action: 'get' }), 'permission-denied');
  const r = await admin.call('platformBilling', { action: 'get' });
  assert.equal(r.config.enabled, false);
  assert.equal(r.keys.stripe.connected, false);
  assert.match(r.webhooks.stripe, /stripeBillingWebhook$/);
});

test('plans are validated and saved by the platform owner', async () => {
  await rejects(admin.call('platformBilling', { action: 'savePlan', plan: { name: '' } }), 'invalid-argument', /plan name/);
  await rejects(admin.call('platformBilling', { action: 'savePlan', plan: { name: 'X', prices: { month: -5 } } }), 'invalid-argument', /valid price/);
  await rejects(admin.call('platformBilling', { action: 'savePlan', plan: { name: 'X', limits: { members: 0 } } }), 'invalid-argument', /at least 1 team member/);
  freePlan = (await admin.call('platformBilling', { action: 'savePlan', plan: { name: 'Free', sort: 0, prices: { month: 0, year: 0 }, limits: { members: 1, products: 3 }, features: { onlineStore: false, onlinePayments: false }, highlights: ['1 user', '3 products'] } })).id;
  proPlan = (await admin.call('platformBilling', { action: 'savePlan', plan: { name: 'Pro', sort: 1, prices: { month: 999, year: 9990 }, limits: { members: 3, products: 50 }, features: { onlineStore: true, onlinePayments: true }, highlights: ['3 users'] } })).id;
  const plan = (await adb.doc(`plans/${proPlan}`).get()).data();
  assert.deepEqual(plan.prices, { month: 999, year: 9990 });
  assert.deepEqual(plan.limits, { members: 3, products: 50 });
  // Anyone can read plans (pricing pages); unlimited is stored as -1.
  const ent = (await admin.call('platformBilling', { action: 'savePlan', plan: { name: 'Enterprise', sort: 2, prices: { month: 4999, year: 49990 }, limits: { members: '', products: null } } })).id;
  assert.deepEqual((await adb.doc(`plans/${ent}`).get()).data().limits, { members: -1, products: -1 });
});

test('gateway keys are tested with the gateway before they are saved, and never returned', async () => {
  await rejects(admin.call('platformBilling', { action: 'saveKeys', gateway: 'stripe', keys: { secretKey: 'nope' } }), 'invalid-argument', /valid Stripe secret key/);
  await rejects(admin.call('platformBilling', { action: 'saveKeys', gateway: 'stripe', keys: { secretKey: 'sk_test_wrongkey' } }), 'invalid-argument', /rejected/);
  const r = await admin.call('platformBilling', { action: 'saveKeys', gateway: 'stripe', keys: KEYS.stripe });
  assert.equal(r.keys.stripe.connected, true);
  assert.equal(r.keys.stripe.webhookSecret, true);
  assert.ok(!JSON.stringify(r).includes(KEYS.stripe.secretKey), 'secret key must not be returned');
  await rejects(admin.call('platformBilling', { action: 'saveKeys', gateway: 'razorpay', keys: { keyId: 'rzp_test_bad', keySecret: 'wrongsecret' } }), 'invalid-argument', /rejected/);
  const rz = await admin.call('platformBilling', { action: 'saveKeys', gateway: 'razorpay', keys: KEYS.razorpay });
  assert.equal(rz.keys.razorpay.connected, true);
});

test('switching subscriptions on gives every existing workspace complimentary access', async () => {
  const legacy = await user('legacy@shop.test');
  await createWorkspace(legacy, 'legacy', 'Legacy shop');
  await sleep(1500); // the onWorkspaceCreated trigger runs (subscriptions still off: no billing doc)
  assert.equal(await billingOf('legacy'), undefined);
  await rejects(admin.call('platformBilling', { action: 'saveConfig', enabled: true, trialDays: 14 }), 'invalid-argument', /plan used during the trial/);
  await rejects(admin.call('platformBilling', { action: 'saveConfig', enabled: true, trialPlanId: proPlan, fallbackPlanId: proPlan }), 'invalid-argument', /must be a free plan/);
  await rejects(admin.call('platformBilling', { action: 'saveConfig', gateway: 'razorpay', currency: 'USD' }), 'invalid-argument', /INR/);
  const r = await admin.call('platformBilling', { action: 'saveConfig', enabled: true, gateway: 'stripe', currency: 'INR', trialDays: 14, trialPlanId: proPlan, fallbackPlanId: freePlan, companyName: 'Booqora' });
  assert.ok(r.compedNow >= 1);
  const b = await billingOf('legacy');
  assert.equal(b.status, 'complimentary');
  assert.deepEqual(b.limits, { members: -1, products: -1 });
});

// ---------------------------------------------------------------- trial and Stripe
test('a new workspace gets the trial on the trial plan, with its limits', async () => {
  await createWorkspace(owner, 'shop1', 'Shop one');
  const b = await waitFor(() => billingOf('shop1'), 'trial billing doc');
  assert.equal(b.status, 'trialing');
  assert.equal(b.planId, proPlan);
  assert.deepEqual(b.limits, { members: 3, products: 50 });
  const days = (b.trialEndsAt.toMillis() - Date.now()) / 86400000;
  assert.ok(days > 13.9 && days <= 14, `trial should be 14 days, is ${days}`);
  const s = await owner.call('billing', { workspaceId: 'shop1' });
  assert.equal(s.billing.status, 'trialing');
  assert.equal(s.config.ready, true);
  assert.equal(s.plans.length, 3);
  assert.deepEqual(s.usage, { products: 0, members: 1 });
  assert.equal(s.canManage, true);
});

test('only the owner manages the plan; strangers see nothing', async () => {
  const stranger = await user('stranger@else.test');
  await rejects(stranger.call('billing', { workspaceId: 'shop1' }), 'permission-denied');
  await rejects(stranger.call('billing', { workspaceId: 'shop1', action: 'checkout', planId: proPlan, interval: 'month', returnUrl: RETURN }), 'permission-denied');
});

test('checkout refuses a return address outside the app', async () => {
  await rejects(owner.call('billing', { workspaceId: 'shop1', action: 'checkout', planId: proPlan, interval: 'month', returnUrl: 'https://evil.example/steal' }), 'invalid-argument', /return address/);
  await rejects(owner.call('billing', { workspaceId: 'shop1', action: 'checkout', planId: freePlan, interval: 'month', returnUrl: RETURN }), 'invalid-argument', /no price/);
  await rejects(owner.call('billing', { workspaceId: 'shop1', action: 'checkout', planId: proPlan, interval: 'week', returnUrl: RETURN }), 'invalid-argument');
});

let stripeSub;
test('Stripe: checkout → payment → webhook activates the plan and records the invoice', async () => {
  const r = await owner.call('billing', { workspaceId: 'shop1', action: 'checkout', planId: proPlan, interval: 'month', returnUrl: RETURN });
  assert.equal(r.result.gateway, 'stripe');
  assert.match(r.result.url, /\/stripe\/checkout\/cs_/);
  const csId = r.result.url.split('/').pop();
  const cs = gw.control.state.sessions[csId];
  assert.equal(cs.client_reference_id, 'shop1');
  assert.equal(gw.control.state.prices[cs.price].unit_amount, 99900); // ₹999.00 in paise
  const paid = await gw.control.stripePay(csId);
  assert.equal(paid.hook.status, 200, paid.hook.body);
  stripeSub = paid.subId;
  const b = await billingOf('shop1');
  assert.equal(b.status, 'active');
  assert.equal(b.subscriptionId, stripeSub);
  assert.equal(b.interval, 'month');
  assert.equal(b.amount, 999);
  // The return page confirms it again (idempotent).
  const s = await owner.call('billing', { workspaceId: 'shop1', action: 'sync', checkoutSessionId: csId });
  assert.equal(s.billing.status, 'active');
  assert.equal(s.invoices.length, 1);
  assert.equal(s.invoices[0].amount, 999);
  assert.equal(s.invoices[0].status, 'paid');
  // How it was paid, and when the plan started (dated by the history trigger).
  const after = await waitFor(async () => {
    const x = await billingOf('shop1');
    return x.subscribedAt && x.statusSince && x.paymentMethod ? x : null;
  }, 'plan dates and payment method');
  assert.equal(after.paymentMethod, 'Visa •••• 4242');
  assert.equal(after.lastPaymentAmount, 999);
  assert.ok(after.currentPeriodStart, 'current period start');
});

test('Stripe: choosing the plan you already pay for is refused', async () => {
  await rejects(owner.call('billing', { workspaceId: 'shop1', action: 'checkout', planId: proPlan, interval: 'month', returnUrl: RETURN }), 'already-exists');
});

test('Stripe: webhooks with a bad signature are refused; duplicates are ignored', async () => {
  const bad = await fetch(`${FN_BASE}/stripeBillingWebhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=00' }, body: '{"id":"evt_x","type":"customer.subscription.deleted","data":{"object":{"object":"subscription","id":"x"}}}' });
  assert.equal(bad.status, 400);
  const none = await fetch(`${FN_BASE}/stripeBillingWebhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(none.status, 400);
  const first = await gw.control.stripeRenew(stripeSub);
  assert.equal(first.status, 200);
  const payload = first.payload;
  const t = Math.floor(Date.now() / 1000);
  const crypto = await import('node:crypto');
  const sig = crypto.createHmac('sha256', KEYS.stripe.webhookSecret).update(`${t}.${payload}`).digest('hex');
  const dup = await fetch(`${FN_BASE}/stripeBillingWebhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${sig}` }, body: payload });
  assert.equal(dup.status, 200);
  assert.equal((await dup.json()).duplicate, true);
  const invoices = (await adb.collection('billingInvoices').where('workspaceId', '==', 'shop1').get()).docs;
  assert.equal(invoices.length, 2, 'first payment + renewal');
});

test('Stripe: plan change in place, cancel at period end, and resume', async () => {
  const prices = Object.keys(gw.control.state.prices).length;
  const r = await owner.call('billing', { workspaceId: 'shop1', action: 'checkout', planId: proPlan, interval: 'year', returnUrl: RETURN });
  assert.equal(r.result.changed, true);
  assert.equal(Object.keys(gw.control.state.prices).length, prices + 1, 'one new (yearly) price; the monthly one is reused');
  assert.equal((await billingOf('shop1')).interval, 'year');
  assert.equal((await billingOf('shop1')).subscriptionId, stripeSub, 'same subscription, new price');
  const c = await owner.call('billing', { workspaceId: 'shop1', action: 'cancel' });
  assert.equal(c.billing.cancelAtPeriodEnd, true);
  assert.equal(c.billing.status, 'active', 'stays active until the period ends');
  const z = await owner.call('billing', { workspaceId: 'shop1', action: 'resume' });
  assert.equal(z.billing.cancelAtPeriodEnd, false);
});

test('Stripe: a failed renewal makes the plan past due (still usable); ending it falls back to Free', async () => {
  const pd = await gw.control.stripeSetStatus(stripeSub, 'past_due', { invoice: 'open' });
  assert.equal(pd.status, 200, pd.body);
  assert.equal((await billingOf('shop1')).status, 'past_due');
  await addProduct(owner, 'shop1', 'during-past-due'); // still allowed
  const end = await gw.control.stripeSetStatus(stripeSub, 'canceled');
  assert.equal(end.status, 200, end.body);
  const b = await billingOf('shop1');
  assert.equal(b.status, 'active');
  assert.equal(b.planId, freePlan);
  assert.equal(b.subscriptionId, null);
  assert.deepEqual(b.limits, { members: 1, products: 3 });
});

test('the Free plan limits are enforced by the rules, and its missing features by the functions', async () => {
  await addProduct(owner, 'shop1', 'p2');
  await addProduct(owner, 'shop1', 'p3'); // 3 of 3
  await assert.rejects(addProduct(owner, 'shop1', 'p4'), /permission/i);
  await rejects(owner.call('onlineOrder', { slug: 'shop1', mode: 'quote', start: Date.now() + 86400000, end: Date.now() + 2 * 86400000, lines: [{ productId: 'p2', qty: 1 }] }), 'failed-precondition', /not taking online bookings/);
  const pc = await owner.call('paymentConfig', { workspaceId: 'shop1' });
  assert.ok(Object.values(pc.providers).every((p) => p.available === false));
  // A smaller plan than what is in use cannot be chosen.
  await adb.doc('usage/shop1').update({ members: 2 });
  await rejects(owner.call('billing', { workspaceId: 'shop1', action: 'selectFree', planId: freePlan }), 'failed-precondition', /allows 1 team member/);
  await adb.doc('usage/shop1').update({ members: 1 });
});

test('changing a plan\'s limits applies to every workspace on it straight away', async () => {
  const r = await admin.call('platformBilling', { action: 'savePlan', plan: { id: freePlan, name: 'Free', sort: 0, prices: { month: 0, year: 0 }, limits: { members: 1, products: 4 }, features: { onlineStore: false, onlinePayments: false } } });
  assert.ok(r.updatedWorkspaces >= 1);
  await addProduct(owner, 'shop1', 'p4'); // 4 of 4 now
  await assert.rejects(addProduct(owner, 'shop1', 'p5'), /permission/i);
});

// ---------------------------------------------------------------- trials
test('an owner gets only one trial; a lapsed trial is ended by the daily job', async () => {
  // Same owner, second workspace: no second trial.
  await createWorkspace(owner, 'shop1b', 'Second shop');
  const b2 = await waitFor(() => billingOf('shop1b'), 'second workspace billing');
  assert.equal(b2.status, 'active');
  assert.equal(b2.planId, freePlan);
  assert.equal(b2.endedReason, 'trial_already_used');
  // Another owner: trial, then it lapses.
  const o2 = await user('owner2@shop.test');
  await createWorkspace(o2, 'shop2', 'Shop two');
  await waitFor(async () => (await billingOf('shop2'))?.status === 'trialing', 'trial');
  await adb.doc('billing/shop2').update({ trialEndsAt: AdminTs.fromMillis(Date.now() - 1000) });
  await assert.rejects(addProduct(o2, 'shop2', 'late'), /permission/i); // read-only at once (rules check the time)
  const rep = await admin.call('platformBilling', { action: 'runDaily' });
  assert.ok(rep.trialsEnded >= 1);
  assert.equal(rep.errors, 0);
  const b = await billingOf('shop2');
  assert.equal(b.status, 'active');
  assert.equal(b.planId, freePlan);
  await addProduct(o2, 'shop2', 'on-free'); // writable again on the Free plan
});

test('without a free plan, a lapsed trial becomes expired (read-only)', async () => {
  await admin.call('platformBilling', { action: 'saveConfig', fallbackPlanId: '' });
  const o3 = await user('owner3@shop.test');
  await createWorkspace(o3, 'shop3', 'Shop three');
  await waitFor(async () => (await billingOf('shop3'))?.status === 'trialing', 'trial');
  await adb.doc('billing/shop3').update({ trialEndsAt: AdminTs.fromMillis(Date.now() - 1000) });
  await admin.call('platformBilling', { action: 'runDaily' });
  assert.equal((await billingOf('shop3')).status, 'expired');
  assert.equal((await billingOf('shop3')).planName, '', 'an expired workspace keeps no plan name');
  const s = await o3.call('billing', { workspaceId: 'shop3' });
  assert.equal(s.billing.active, false);
  await assert.rejects(addProduct(o3, 'shop3', 'x'), /permission/i);
  await admin.call('platformBilling', { action: 'saveConfig', fallbackPlanId: freePlan });
});

test('the platform owner can give complimentary access or a new trial, but not over a paid plan', async () => {
  let r = await admin.call('platformBilling', { action: 'setWorkspace', workspaceId: 'shop3', mode: 'complimentary' });
  assert.equal(r.billing.status, 'complimentary');
  r = await admin.call('platformBilling', { action: 'setWorkspace', workspaceId: 'shop3', mode: 'trial', days: 7, planId: proPlan });
  assert.equal(r.billing.status, 'trialing');
  await rejects(admin.call('platformBilling', { action: 'setWorkspace', workspaceId: 'shop3', mode: 'trial', days: 0 }), 'invalid-argument');
  const list = await admin.call('platformBilling', { action: 'workspaces' });
  const row = list.workspaces.find((w) => w.id === 'shop3');
  assert.equal(row.ownerEmail, 'owner3@shop.test');
  assert.equal(row.billing.status, 'trialing');
});

// ---------------------------------------------------------------- Razorpay
let rzWorkspace, rzOwner, rzSub;
test('Razorpay: checkout → in-page payment → verified signature activates the plan', async () => {
  await admin.call('platformBilling', { action: 'saveConfig', gateway: 'razorpay', currency: 'INR' });
  rzOwner = await user('owner4@shop.test');
  rzWorkspace = 'shop4';
  await createWorkspace(rzOwner, rzWorkspace, 'Shop four');
  await waitFor(async () => (await billingOf(rzWorkspace))?.status === 'trialing', 'trial');
  const r = await rzOwner.call('billing', { workspaceId: rzWorkspace, action: 'checkout', planId: proPlan, interval: 'month', returnUrl: RETURN });
  assert.equal(r.result.gateway, 'razorpay');
  assert.equal(r.result.keyId, KEYS.razorpay.keyId);
  rzSub = r.result.subscriptionId;
  const plan = gw.control.state.rzPlans[gw.control.state.rzSubs[rzSub].plan_id];
  assert.equal(plan.item.amount, 99900);
  assert.equal(plan.period, 'monthly');
  const paid = await gw.control.razorpayPay(rzSub, { webhook: false });
  // A forged signature is refused.
  await rejects(rzOwner.call('billing', { workspaceId: rzWorkspace, action: 'sync', razorpay: { ...paid, signature: 'f'.repeat(64) } }), 'permission-denied', /signature/);
  // Another workspace cannot claim this subscription.
  await rejects(owner.call('billing', { workspaceId: 'shop1', action: 'sync', razorpay: paid }), 'permission-denied');
  const s = await rzOwner.call('billing', { workspaceId: rzWorkspace, action: 'sync', razorpay: paid });
  assert.equal(s.billing.status, 'active');
  assert.equal(s.billing.gateway, 'razorpay');
  assert.equal(s.invoices.length, 1);
  const b = await waitFor(async () => {
    const x = await billingOf(rzWorkspace);
    return x.paymentMethod ? x : null;
  }, 'razorpay payment method');
  assert.equal(b.paymentMethod, 'Visa •••• 4366');
});

test('the platform owner sees one workspace in full: dates, payments with method, and plan history', async () => {
  const r = await admin.call('platformBilling', { action: 'workspace', workspaceId: 'shop1' });
  assert.equal(r.workspace.owner.email, 'owner@shop.test');
  assert.ok(r.billing.statusSince && r.billing.planSince && r.billing.subscribedAt);

  assert.ok(r.invoices.length >= 1);
  assert.equal(r.invoices.find((i) => i.status === 'paid').method, 'Visa •••• 4242');
  assert.ok(r.paid.test > 0 && r.paid.live === 0, 'test payments are kept apart from live ones');
  const statuses = r.history.map((h) => h.status);
  assert.ok(statuses.includes('trialing') && statuses.includes('active'), `history: ${statuses}`);
  const list = await admin.call('platformBilling', { action: 'workspaces' });
  const row = list.workspaces.find((w) => w.id === 'shop1');
  assert.ok(row.billing.paymentMethod && row.paid.count >= 1);
  await rejects(owner.call('platformBilling', { action: 'workspace', workspaceId: 'shop1' }), 'permission-denied');
});

test('Razorpay: a plan change starts a new subscription and cancels the old one once paid', async () => {
  const r = await rzOwner.call('billing', { workspaceId: rzWorkspace, action: 'checkout', planId: proPlan, interval: 'year', returnUrl: RETURN });
  const newSub = r.result.subscriptionId;
  assert.notEqual(newSub, rzSub);
  assert.equal(gw.control.state.rzSubs[newSub].notes.replaces, rzSub);
  const hook = (await gw.control.razorpayPay(newSub)).hook; // via webhook this time
  assert.equal(hook.status, 200, hook.body);
  const b = await billingOf(rzWorkspace);
  assert.equal(b.subscriptionId, newSub);
  assert.equal(b.interval, 'year');
  assert.equal(gw.control.state.rzSubs[rzSub].status, 'cancelled', 'old subscription stopped');
  // The cancelled old subscription's webhook does not undo the new plan.
  await gw.control.razorpaySetStatus(rzSub, 'cancelled');
  assert.equal((await billingOf(rzWorkspace)).status, 'active');
  rzSub = newSub;
});

test('Razorpay: cancel at cycle end, then the gateway ends it and the Free plan applies', async () => {
  const c = await rzOwner.call('billing', { workspaceId: rzWorkspace, action: 'cancel' });
  assert.equal(c.billing.cancelAtPeriodEnd, true);
  assert.equal(gw.control.state.rzSubs[rzSub].cancel_at_cycle_end, true);
  await rejects(rzOwner.call('billing', { workspaceId: rzWorkspace, action: 'resume' }), 'failed-precondition');
  const bad = await fetch(`${FN_BASE}/razorpayBillingWebhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': 'abc' }, body: '{"event":"subscription.cancelled"}' });
  assert.equal(bad.status, 400);
  const h = await gw.control.razorpaySetStatus(rzSub, 'cancelled');
  assert.equal(h.status, 200, h.body);
  const b = await billingOf(rzWorkspace);
  assert.equal(b.status, 'active');
  assert.equal(b.planId, freePlan);
});

test('a Free plan can be chosen directly during a trial', async () => {
  const o5 = await user('owner5@shop.test');
  await createWorkspace(o5, 'shop5', 'Shop five');
  await waitFor(async () => (await billingOf('shop5'))?.status === 'trialing', 'trial');
  const m = await user('member5@shop.test');
  await adb.doc(`workspaces/shop5/members/${m.uid}`).set({ uid: m.uid, role: 'admin', name: 'm' });
  await rejects(m.call('billing', { workspaceId: 'shop5', action: 'selectFree', planId: freePlan }), 'permission-denied', /owner/);
  const r = await o5.call('billing', { workspaceId: 'shop5', action: 'selectFree', planId: freePlan });
  assert.equal(r.billing.status, 'active');
  assert.equal(r.billing.planId, freePlan);
  const viaMember = await m.call('billing', { workspaceId: 'shop5' });
  assert.equal(viaMember.canManage, false);
});

// ---------------------------------------------------------------- income and housekeeping
test('the platform owner sees the income: payments, MRR and status counts', async () => {
  const live = await admin.call('platformBilling', { action: 'revenue' });
  assert.equal(live.total, 0, 'test-mode payments are not counted as real income');
  const r = await admin.call('platformBilling', { action: 'revenue', includeTest: true });
  assert.equal(r.currency, 'INR');
  assert.ok(r.payments >= 4, `payments ${r.payments}`);
  assert.equal(r.total, 999 + 999 + 999 + 9990);
  assert.ok(r.counts.complimentary >= 1);
});

test('plans in use are archived, not deleted; keys in use cannot be removed', async () => {
  // The trial plan cannot be removed while it is the trial plan.
  await rejects(admin.call('platformBilling', { action: 'deletePlan', planId: proPlan }), 'failed-precondition', /used for trials/);
  await rejects(admin.call('platformBilling', { action: 'savePlan', plan: { id: proPlan, name: 'Pro', prices: { month: 999, year: 9990 }, active: false } }), 'failed-precondition', /used for trials/);
  // A plan a workspace is on is archived instead of deleted, and is no longer offered.
  const basic = (await admin.call('platformBilling', { action: 'savePlan', plan: { name: 'Basic', prices: { month: 499, year: 4990 }, limits: { members: 2, products: 20 } } })).id;
  await admin.call('platformBilling', { action: 'setWorkspace', workspaceId: 'shop3', mode: 'trial', days: 5, planId: basic });
  const del = await admin.call('platformBilling', { action: 'deletePlan', planId: basic });
  assert.equal(del.archived, true);
  assert.equal((await adb.doc(`plans/${basic}`).get()).data().active, false);
  const s = await owner.call('billing', { workspaceId: 'shop1' });
  assert.ok(!s.plans.some((p) => p.id === basic), 'archived plans are not offered');
  await rejects(owner.call('billing', { workspaceId: 'shop1', action: 'checkout', planId: basic, interval: 'month', returnUrl: RETURN }), 'not-found');
  // Keys cannot be removed while a workspace still pays through them.
  await adb.doc('billing/shop5').update({ gateway: 'razorpay', subscriptionId: 'sub_live_one', status: 'active' });
  await rejects(admin.call('platformBilling', { action: 'removeKeys', gateway: 'razorpay' }), 'failed-precondition', /still pay/);
  await adb.doc('billing/shop5').update({ gateway: null, subscriptionId: null });
  await rejects(admin.call('platformBilling', { action: 'deletePlan', planId: freePlan }), 'failed-precondition');
  const spare = (await admin.call('platformBilling', { action: 'savePlan', plan: { name: 'Spare', prices: { month: 1, year: 10 } } })).id;
  assert.equal((await admin.call('platformBilling', { action: 'deletePlan', planId: spare })).deleted, true);
});

test('the daily job repairs counters that drifted and reports no errors', async () => {
  await adb.doc('usage/shop1').update({ products: 99 });
  const rep = await admin.call('platformBilling', { action: 'runDaily' });
  assert.equal(rep.errors, 0);
  assert.ok(rep.usageFixed >= 1);
  const u = (await adb.doc('usage/shop1').get()).data();
  const real = (await adb.collection('workspaces/shop1/products').count().get()).data().count;
  assert.equal(u.products, real);
});

test('a workspace\'s own booking keys stay separate from the platform keys', async () => {
  const r = await owner.call('paymentAccount', { workspaceId: 'shop1' });
  assert.equal(r.accounts.stripe.connected, false, 'platform keys are never used for bookings');
  const snap = await getDoc(doc(owner.db, 'billing/shop1'));
  assert.ok(snap.exists());
  assert.ok(!JSON.stringify(snap.data()).includes('sk_test'), 'no secret in the billing doc');
});
