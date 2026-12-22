// Browser test of the subscription screens: the real web app (built with USE_EMULATORS=true into
// build/web-emulator) against the emulators and the fake gateway. Run: node backend-tests/run-tests.mjs ui
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import { createFakeGateway, KEYS } from './fake-gateway.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, '../build/web-emulator');
const SHOTS = path.join(here, 'screenshots');
const PORT = 5050;
const BASE = `http://127.0.0.1:${PORT}`;
const PROJECT = 'demo-booqora';

initializeApp({ projectId: PROJECT });
const db = getFirestore();
const auth = getAuth();
const gw = createFakeGateway({ port: 4950, functionsBase: `http://127.0.0.1:5001/${PROJECT}/asia-south1` });
let browser, server;
const problems = [];

// ---------------------------------------------------------------- static server (SPA)
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.otf': 'font/otf', '.css': 'text/css', '.ico': 'image/x-icon', '.frag': 'text/plain', '.bin': 'application/octet-stream' };
function startServer() {
  server = http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, BASE).pathname);
    let file = path.join(WEB, p);
    if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(WEB, 'index.html');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((r) => server.listen(PORT, '127.0.0.1', r));
}

// ---------------------------------------------------------------- seed
async function makeUser(email, claims) {
  const u = await auth.createUser({ email, password: 'secret123', emailVerified: true, displayName: email.split('@')[0] });
  if (claims) {
    await auth.setCustomUserClaims(u.uid, claims);
    assert.deepEqual((await auth.getUser(u.uid)).customClaims, claims);
  }
  return u.uid;
}

async function makeWorkspace(wid, name, uid, email, { billing, products = 0 } = {}) {
  const now = FieldValue.serverTimestamp();
  await db.doc(`workspaces/${wid}`).set({
    name, slug: wid, ownerId: uid, industry: 'Cameras', createdAt: now, onboarding: { product: true, payments: true, team: true },
    counters: { order: 0, customer: 0, invoice: 0, quote: 0, contract: 0, packing: 0 },
    settings: {
      general: { companyName: name, email, country: 'India', timezone: 'Asia/Kolkata', dateFormat: 'dd-MM-yyyy', weekStart: 'monday', use12h: false, unitSystem: 'metric', weightUnit: 'kg' },
      pricing: { enabled: true, currency: 'INR', symbol: '₹', position: 'before', depositMode: 'product', depositValue: 100 },
      taxes: { pricesIncludeTax: false }, store: { enabled: true, brandColor: '#6431DD' }, checkout: { paymentMode: 'none' },
    },
  });
  await db.doc(`workspaces/${wid}/members/${uid}`).set({ uid, name: name.split(' ')[0], email, role: 'owner', active: true, joinedAt: now, createdAt: now });
  await db.doc(`workspaces/${wid}/collections/all-products`).set({ name: 'All products', isSystem: true, showInStore: true, slug: 'all', createdAt: now });
  await db.doc(`workspaces/${wid}/locations/main`).set({ name: 'Main location', isDefault: true, pickup: true, createdAt: now });
  for (let i = 0; i < products; i++) await db.doc(`workspaces/${wid}/products/p${i}`).set({ name: `Camera ${i + 1}`, type: 'rental', status: 'active', price: 500, pricePer: 'day', quantity: 1, showInStore: true, collectionIds: ['all-products'], createdAt: now });
  await db.doc(`usage/${wid}`).set({ products, members: 1 });
  await db.doc(`users/${uid}`).set({ name: name.split(' ')[0], email, workspaceId: wid });
  if (billing) await db.doc(`billing/${wid}`).set(billing);
}

const plan = (name, sort, month, year, members, products, store = true, pay = true) => ({
  name, sort, prices: { month, year }, limits: { members, products }, features: { onlineStore: store, onlinePayments: pay },
  highlights: [], active: true, currency: 'INR', free: month === 0 && year === 0, description: '',
});
const limitsOf = (p) => ({ limits: p.limits, features: p.features, planName: p.name });

async function seed() {
  const free = plan('Free', 0, 0, 0, 1, 2, false, false);
  const pro = plan('Pro', 1, 999, 9990, 3, 50);
  await db.doc('plans/free').set(free);
  await db.doc('plans/pro').set(pro);
  await db.doc('plans/business').set(plan('Business', 2, 2499, 24990, -1, -1));
  await db.doc('platformSecrets/billing').set({ stripe: KEYS.stripe, razorpay: KEYS.razorpay });
  await db.doc('platform/billing').set({ enabled: true, enabledAt: Timestamp.fromMillis(Date.now() - 86400000), gateway: 'stripe', currency: 'INR', trialDays: 14, trialPlanId: 'pro', fallbackPlanId: 'free', companyName: 'Booqora', appUrl: '' });
  await makeUser('platform@ui.test', { platformAdmin: true }).then((uid) => makeWorkspace('adminws', 'Platform HQ', uid, 'platform@ui.test', { billing: { status: 'complimentary', planName: 'Complimentary', limits: { members: -1, products: -1 }, features: { onlineStore: true, onlinePayments: true } } }));
  const trialEnds = Timestamp.fromMillis(Date.now() + 9 * 86400000);
  await makeUser('owner@ui.test').then((uid) => makeWorkspace('trialws', 'Lensly Rentals', uid, 'owner@ui.test', { products: 3, billing: { status: 'trialing', planId: 'pro', ...limitsOf(pro), trialEndsAt: trialEnds, gateway: null, subscriptionId: null } }));
  await makeUser('free@ui.test').then((uid) => makeWorkspace('freews', 'Free Gear Co', uid, 'free@ui.test', { products: 2, billing: { status: 'active', planId: 'free', ...limitsOf(free), gateway: null, subscriptionId: null } }));
  const soon = Timestamp.fromMillis(Date.now() + 2 * 86400000 - 3600000);
  await makeUser('soon@ui.test').then((uid) => makeWorkspace('soonws', 'Quick Hire', uid, 'soon@ui.test', { products: 1, billing: { status: 'trialing', planId: 'pro', ...limitsOf(pro), trialEndsAt: soon, gateway: null, subscriptionId: null } }));
  await makeUser('renew@ui.test').then((uid) => makeWorkspace('renewws', 'Steady Rentals', uid, 'renew@ui.test', { products: 1, billing: { status: 'active', planId: 'pro', ...limitsOf(pro), interval: 'month', amount: 999, currency: 'INR', gateway: 'stripe', subscriptionId: 'sub_seeded', currentPeriodEnd: soon, cancelAtPeriodEnd: false } }));
  await makeUser('expired@ui.test').then((uid) => makeWorkspace('expws', 'Old Tents', uid, 'expired@ui.test', { products: 1, billing: { status: 'expired', planId: null, planName: '', limits: { members: 1, products: 2 }, features: {} } }));
}

// ---------------------------------------------------------------- browser helpers
async function newPage(name, viewport = { width: 1366, height: 860 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => problems.push(`[${name}] page error: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    // Expected: refused writes in the tests are reported by the Firestore SDK; fonts may fail offline.
    if (/PERMISSION_DENIED|permission-denied|fonts\.g(oogleapis|static)|Failed to load resource|google_fonts|ERR_|net::/i.test(t)) return;
    problems.push(`[${name}] console: ${t.slice(0, 300)}`);
  });
  return page;
}

/** Flutter draws on a canvas; the accessibility tree gives the test real buttons and text. */
async function semantics(page) {
  await page.waitForFunction(() => document.querySelector('flt-semantics-placeholder, flt-semantics, flt-glass-pane, flutter-view'), null, { timeout: 60000 });
  // Already on (?a11y) or switched on earlier in this page: done.
  const ready = () => page.evaluate(() => document.querySelectorAll('flt-semantics').length > 0);
  if (await ready()) return;
  // Otherwise press the off-screen "Enable accessibility" switch once it exists.
  await page.waitForSelector('flt-semantics-placeholder', { state: 'attached', timeout: 60000 });
  await page.evaluate(() => document.querySelector('flt-semantics-placeholder')?.click());
  await page.waitForFunction(() => document.querySelectorAll('flt-semantics').length > 0, null, { timeout: 30000 });
}

async function open(page, route) {
  // ?a11y makes the app build its full accessibility tree from the start (see main.dart).
  await page.goto(`${BASE}${route}${route.includes('?') ? '&' : '?'}a11y=1`);
  await semantics(page);
}

async function shot(page, name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

const FIELDS = 'input[data-semantics-role=text-field]:not([disabled])';
const input = (page, n) => page.locator(FIELDS).nth(n);

/** Index of the input right below the label text (the forms put the label above the field). */
async function fieldIndex(page, label) {
  const end = Date.now() + 30000;
  for (;;) {
    const i = await findField(page, label);
    if (i >= 0) return i;
    if (Date.now() > end) throw new Error(`no field under "${label}"`);
    await page.waitForTimeout(300);
  }
}

function findField(page, label) {
  return page.evaluate(([label, sel]) => {
    const own = (e) => [...e.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent).join('').trim() || (e.getAttribute('aria-label') || '').trim();
    const labels = [...document.querySelectorAll('flt-semantics, flt-semantics span')].filter((e) => own(e).startsWith(label) && own(e).length <= label.length + 3);
    const inputs = [...document.querySelectorAll(sel)].map((e) => e.getBoundingClientRect());
    let best = -1, bestGap = 1e9;
    for (const l of labels) {
      const r = l.getBoundingClientRect();
      inputs.forEach((b, k) => {
        const gap = b.top - r.bottom;
        if (gap >= -2 && gap < 80 && b.left < r.right && b.right > r.left && gap < bestGap) { best = k; bestGap = gap; }
      });
    }
    return best;
  }, [label, FIELDS]);
}

/** Flutter only sees real key presses, so focus the field and type. */
async function typeInto(page, field, value) {
  const n = await fieldIndex(page, field);
  const el = input(page, n);
  for (let attempt = 0; attempt < 4; attempt++) {
    await el.click();
    await page.waitForFunction((i) => {
      const all = [...document.querySelectorAll('input[data-semantics-role=text-field]:not([disabled])')];
      return document.activeElement === all[i];
    }, n, { timeout: 5000 }).catch(() => {});
    await page.keyboard.press('Control+A');
    await page.keyboard.type(value, { delay: 20 });
    await page.waitForTimeout(150);
    if ((await el.inputValue()) === value) return;
  }
  throw new Error(`could not type into "${field}"`);
}

let failN = 0;
/** Click the smallest semantics node showing this text (Flutter rows have no named role). */
async function clickText(page, t) {
  await text(page, t);
  const box = await page.evaluate((needle) => {
    const host = document.querySelector('flt-semantics-host') || document.body;
    const hits = [...host.querySelectorAll('*')].filter((e) => (e.getAttribute('aria-label') || '').includes(needle) || (!e.childElementCount && (e.textContent || '').includes(needle)));
    const r = hits.map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0).sort((x, y) => x.width * x.height - y.width * y.height)[0];
    return r ? { x: r.left + Math.min(r.width / 2, 40), y: r.top + r.height / 2 } : null;
  }, t);
  assert.ok(box, `nothing to click for "${t}"`);
  await page.mouse.click(box.x, box.y);
}

async function text(page, t, timeout = 30000) {
  try {
    // Flutter puts text either in a node's content or in its aria-label.
    await page.waitForFunction((needle) => {
      const host = document.querySelector('flt-semantics-host') || document.body;
      if ((host.textContent || '').includes(needle)) return true;
      return [...host.querySelectorAll('[aria-label]')].some((e) => e.getAttribute('aria-label').includes(needle));
    }, t, { timeout, polling: 250 });
  } catch (e) {
    const dump = await page.evaluate(() => {
      const host = document.querySelector('flt-semantics-host');
      return `host=${!!host} nodes=${document.querySelectorAll('flt-semantics').length} text=${(host?.textContent || '').replace(/\s+/g, ' ').slice(0, 600)} labels=${[...document.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).join(' | ').slice(0, 600)}`;
    });
    const top = await page.evaluate(() => [...document.querySelectorAll('flt-semantics')].map((e) => { const r = e.getBoundingClientRect(); return (r.top < 110 || r.left < 240) && r.height > 0 ? `${e.id}@${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)} role=${e.getAttribute('role')} "${(e.getAttribute('aria-label') || e.childElementCount ? '' : e.textContent).slice(0, 40)}"` : null; }).filter(Boolean).join('\n    '));
    console.log('  top nodes:\n    ' + top);
    console.log(`  [text "${t}" not found] ${page.url()} ${dump}`);
    await shot(page, `FAIL-${++failN}-${String(t).replace(/[^a-z0-9]+/gi, '_').slice(0, 40)}`);
    throw e;
  }
}

/** Flutter changes the address with pushState, so poll it instead of waiting for a page load. */
async function waitPath(page, ok, name, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const u = new URL(page.url());
    if (ok(u.pathname, u.searchParams)) return;
    await page.waitForTimeout(250);
  }
  await shot(page, `FAIL-${name.replace(/[^a-z0-9]+/gi, '_')}`);
  throw new Error(`still on ${page.url()} (${name})`);
}

async function signIn(page, email) {
  await open(page, '/login');
  await typeInto(page, 'Email', email);
  await typeInto(page, 'Password', 'secret123');
  await page.getByRole('button', { name: 'Sign in' }).first().click();
  await waitPath(page, (p) => !p.startsWith('/login') && !p.startsWith('/loading'), `signin-${email}`);
  await semantics(page);
}

/** Uses an installed Playwright Chromium if this Playwright's own build is not downloaded. */
function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const dir = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  if (!fs.existsSync(dir)) return undefined;
  for (const d of fs.readdirSync(dir).filter((x) => /^chromium-\d+$/.test(x)).sort().reverse()) {
    for (const sub of ['chrome-win64', 'chrome-win']) {
      const exe = path.join(dir, d, sub, 'chrome.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return undefined;
}

before(async () => {
  assert.ok(fs.existsSync(path.join(WEB, 'index.html')), 'Build the app first: flutter build web --dart-define=USE_EMULATORS=true --output build/web-emulator');
  await gw.start();
  await startServer();
  await seed();
  browser = await chromium.launch({ executablePath: findChrome() });
});
after(async () => {
  await browser?.close();
  await gw.stop();
  server?.close();
});

// ---------------------------------------------------------------- tests
test('trial workspace: banner, billing page, Stripe checkout, plan active', async () => {
  const page = await newPage('owner');
  await signIn(page, 'owner@ui.test');
  await text(page, 'Free trial of the Pro plan');
  await shot(page, '01-trial-banner-dashboard');
  await open(page, '/settings/billing');
  await text(page, 'CURRENT PLAN');
  await text(page, 'Subscribe');
  await text(page, '3 of 50');
  await shot(page, '02-billing-trial');
  // Yearly prices.
  await page.getByRole('button', { name: /Yearly/ }).first().click();
  await text(page, '₹9,990 / year');
  await page.getByRole('button', { name: 'Monthly' }).first().click();
  await text(page, '₹999 / month');
  // Subscribe to Pro monthly: the fake gateway's hosted checkout pays and redirects back.
  await page.getByRole('button', { name: 'Subscribe' }).first().click();
  await waitPath(page, (p, q) => p.startsWith('/settings/billing') && q.get('checkout') === 'success', 'checkout-return');
  await page.waitForLoadState('load');
  await semantics(page);
  await text(page, 'Renews on', 60000);
  const b = (await db.doc('billing/trialws').get()).data();
  assert.equal(b.status, 'active');
  assert.equal(b.planId, 'pro');
  assert.ok(b.subscriptionId?.startsWith('sub_'));
  await text(page, 'Cancel subscription');
  await text(page, 'Paid');
  await shot(page, '03-billing-active');
  // The trial banner is gone.
  assert.equal(await page.getByText('Free trial of the Pro plan').count(), 0);
  // Cancel at period end, then keep it.
  await page.getByRole('button', { name: 'Cancel subscription' }).first().click();
  await page.getByRole('button', { name: 'Cancel subscription' }).last().click();
  await text(page, 'and will not renew');
  await text(page, 'Keep my subscription', 30000);
  assert.equal((await db.doc('billing/trialws').get()).data().cancelAtPeriodEnd, true);
  await shot(page, '04-billing-cancelled');
  await page.getByRole('button', { name: 'Keep my subscription' }).first().click();
  await text(page, 'Cancel subscription', 30000);
  assert.equal((await db.doc('billing/trialws').get()).data().cancelAtPeriodEnd, false);
  await page.context().close();
});

test('free plan: the product limit stops the 3rd product with an upgrade dialog', async () => {
  const page = await newPage('free');
  await signIn(page, 'free@ui.test');
  await open(page, '/inventory/products/new');
  await typeInto(page, 'Product name', 'Tripod');
  await page.getByRole('button', { name: 'Create product' }).first().click();
  await text(page, 'Plan limit reached');
  await text(page, 'allows 2 products');
  await shot(page, '05-product-limit');
  await page.getByRole('button', { name: 'View plans' }).first().click();
  await waitPath(page, (p) => p.startsWith('/settings/billing'), 'view-plans');
  await semantics(page);
  await text(page, 'Choose Pro');
  await text(page, '2 of 2');
  await shot(page, '06-free-plans');
  const n = (await db.collection('workspaces/freews/products').count().get()).data().count;
  assert.equal(n, 2, 'no product was created');
  await page.context().close();
});

test('expired workspace: read-only banner, and changes are refused with a clear message', async () => {
  const page = await newPage('expired');
  await signIn(page, 'expired@ui.test');
  await text(page, 'this workspace is read-only');
  await shot(page, '07-expired-banner');
  await open(page, '/inventory/products/new');
  await typeInto(page, 'Product name', 'Tent');
  await page.getByRole('button', { name: 'Create product' }).first().click();
  await text(page, 'Your plan has ended');
  await page.context().close();
});

test('platform admin: income, plans, workspaces and billing settings', async () => {
  const page = await newPage('admin');
  await signIn(page, 'platform@ui.test');
  await open(page, '/platform');
  await text(page, 'Platform admin');
  await text(page, 'Total received');
  await shot(page, '08-admin-income');
  await open(page, '/platform/plans');
  await text(page, 'Business');
  await text(page, 'After trials');
  await shot(page, '09-admin-plans');
  await open(page, '/platform/workspaces');
  await text(page, 'Lensly Rentals');
  await text(page, 'owner@ui.test');
  await text(page, 'Renews on:');
  await text(page, 'Trial ends:');
  await text(page, 'What the statuses and dates mean');
  await shot(page, '10-admin-workspaces');
  // One workspace in full: plan and dates, payment, usage and history.
  await clickText(page, 'Steady Rentals');
  await text(page, 'PLAN AND DATES');
  await text(page, 'Renews on (next payment)');
  await text(page, 'USAGE AND FEATURES');
  await text(page, 'PLAN HISTORY');
  await shot(page, '10b-admin-workspace-details');
  await page.keyboard.press('Escape');
  await open(page, '/platform/settings');
  await text(page, 'Payment gateway for plan fees');
  await text(page, 'webhook set');
  await shot(page, '11-admin-settings');
  // The platform owner runs the plans; their own Settings has no Plan & billing.
  await open(page, '/settings/billing');
  await text(page, 'Rental period');
  await page.waitForTimeout(1500);
  assert.equal(await page.getByText('Plan & billing').count(), 0, 'no Plan & billing for the platform owner');
  // A normal owner does not get the admin area.
  await page.context().close();
  const owner = await newPage('owner-noadmin');
  await signIn(owner, 'free@ui.test');
  await open(owner, '/platform');
  await text(owner, 'Platform owners only');
  await owner.context().close();
});

test('plan dates: trial ending soon and a renewal coming up show in the top line', async () => {
  const page = await newPage('soon');
  await signIn(page, 'soon@ui.test');
  await text(page, 'Your free trial of the Pro plan ends in 2 days');
  await text(page, 'Choose a plan to keep full access');
  await shot(page, '13-trial-ending');
  await page.context().close();
  const r = await newPage('renew');
  await signIn(r, 'renew@ui.test');
  await text(r, 'Your Pro plan renews on');
  await text(r, '₹999 / month');
  await shot(r, '14-renewal-notice');
  await r.context().close();
});

test('free plan: online store and online payments are locked, with a way to the plans', async () => {
  const page = await newPage('locked');
  await signIn(page, 'free@ui.test');
  await open(page, '/online-store');
  await text(page, 'Online store bookings are not in your Free plan');
  await shot(page, '15-store-locked');
  await page.getByRole('button', { name: 'View plans' }).first().click();
  await waitPath(page, (p) => p.startsWith('/settings/billing'), 'locked-view-plans');
  await semantics(page);
  await text(page, 'Choose Pro');
  await open(page, '/settings/payments');
  await text(page, 'Online payments are not in your Free plan');
  await shot(page, '16-payments-locked');
  await page.context().close();
  // A plan that includes the store shows no lock.
  const ok = await newPage('unlocked');
  await signIn(ok, 'renew@ui.test');
  await open(ok, '/online-store');
  await text(ok, 'Take bookings online');
  const shown = await ok.evaluate(() => (document.querySelector('flt-semantics-host')?.textContent || '').includes('not in your'));
  assert.equal(shown, false, 'no plan lock on a plan that includes the store');
  await ok.context().close();
});

test('billing page on a phone-sized screen', async () => {
  const page = await newPage('phone', { width: 390, height: 844 });
  await signIn(page, 'free@ui.test');
  await open(page, '/settings/billing');
  await text(page, 'CURRENT PLAN');
  await shot(page, '12-billing-phone');
  await page.context().close();
});

test('no page errors or unexpected console errors', () => {
  assert.deepEqual(problems, []);
});
