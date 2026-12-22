// A small fake of the Stripe and Razorpay APIs used by functions/billing.js, for the emulator
// tests only. It keeps state in memory, checks the API keys, and can send signed webhooks to the
// functions emulator the way the real gateways do.
import http from 'node:http';
import crypto from 'node:crypto';

export const KEYS = {
  stripe: { secretKey: 'sk_test_fakeplatform123', webhookSecret: 'whsec_fakeplatform123' },
  razorpay: { keyId: 'rzp_test_fakeplatform', keySecret: 'fakeRazorpaySecret123', webhookSecret: 'rzpWebhookSecret123' },
};

const now = () => Math.floor(Date.now() / 1000);
let seq = 0;
const id = (p) => `${p}_${Date.now().toString(36)}${(++seq).toString(36)}`;

function parseForm(body) {
  const out = {};
  for (const pair of body.split('&').filter(Boolean)) {
    const [k, v = ''] = pair.split('=').map(decodeURIComponent);
    const path = k.replace(/\]/g, '').split('[');
    let o = out;
    path.forEach((p, i) => {
      if (i === path.length - 1) o[p] = v;
      else o = o[p] ??= {};
    });
  }
  return out;
}

export function createFakeGateway({ port = 4950, functionsBase }) {
  const s = { products: {}, prices: {}, customers: {}, sessions: {}, subs: {}, invoices: {}, rzPlans: {}, rzSubs: {}, rzInvoices: {}, charges: {}, rzPayments: {}, calls: [] };

  // ---------------- Stripe helpers
  function stripeSub(sub) {
    const price = s.prices[sub.price];
    return {
      id: sub.id, object: 'subscription', status: sub.status, customer: sub.customer, metadata: sub.metadata,
      cancel_at_period_end: sub.cancel_at_period_end, cancel_at: null,
      items: { data: [{ id: sub.itemId, price: { id: price.id, unit_amount: price.unit_amount, currency: price.currency, recurring: { interval: price.interval }, metadata: price.metadata }, current_period_start: sub.current_period_start, current_period_end: sub.current_period_end }] },
    };
  }
  function stripeInvoice(subId, status = 'paid') {
    const sub = s.subs[subId];
    const price = s.prices[sub.price];
    const inv = {
      id: id('in'), object: 'invoice', subscription: subId, status, number: `INV-${seq}`, currency: price.currency,
      amount_paid: status === 'paid' ? price.unit_amount : 0, amount_due: price.unit_amount, created: now(),
      status_transitions: { paid_at: status === 'paid' ? now() : null }, hosted_invoice_url: `https://fake.stripe/invoice/${seq}`,
    };
    if (status === 'paid') {
      inv.charge = id('ch');
      s.charges[inv.charge] = { id: inv.charge, object: 'charge', payment_method_details: { type: 'card', card: { brand: 'visa', last4: '4242' } } };
    }
    s.invoices[inv.id] = inv;
    return inv;
  }
  async function stripeWebhook(type, object) {
    const payload = JSON.stringify({ id: id('evt'), object: 'event', type, data: { object } });
    const t = now();
    const sig = crypto.createHmac('sha256', KEYS.stripe.webhookSecret).update(`${t}.${payload}`).digest('hex');
    const res = await fetch(`${functionsBase}/stripeBillingWebhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${sig}` }, body: payload });
    return { status: res.status, body: await res.text(), payload };
  }

  // ---------------- Razorpay helpers
  function rzInvoice(subId, status = 'paid') {
    const sub = s.rzSubs[subId];
    const plan = s.rzPlans[sub.plan_id];
    const payment_id = status === 'paid' ? id('pay') : null;
    if (payment_id) s.rzPayments[payment_id] = { id: payment_id, entity: 'payment', method: 'card', card: { network: 'Visa', last4: '4366' } };
    const inv = { id: id('inv'), subscription_id: subId, payment_id, status, amount: plan.item.amount, amount_paid: status === 'paid' ? plan.item.amount : 0, currency: plan.item.currency, paid_at: status === 'paid' ? now() : null, created_at: now(), receipt: `R-${seq}`, short_url: `https://fake.rzp/i/${seq}` };
    s.rzInvoices[inv.id] = inv;
    return inv;
  }
  async function razorpayWebhook(event, subId) {
    const payload = JSON.stringify({ entity: 'event', event, created_at: now(), payload: { subscription: { entity: { ...s.rzSubs[subId] } } } });
    const sig = crypto.createHmac('sha256', KEYS.razorpay.webhookSecret).update(payload).digest('hex');
    const res = await fetch(`${functionsBase}/razorpayBillingWebhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': id('evt') }, body: payload });
    return { status: res.status, body: await res.text() };
  }

  // ---------------- control API used by the tests
  const control = {
    state: s,
    /** Customer completes Stripe Checkout: the subscription starts and its first invoice is paid. */
    async stripePay(csId, { webhook = true } = {}) {
      const cs = s.sessions[csId];
      const subId = id('sub');
      s.subs[subId] = { id: subId, status: 'active', customer: cs.customer, price: cs.price, itemId: id('si'), metadata: cs.subscription_metadata, cancel_at_period_end: false, current_period_start: now(), current_period_end: now() + 30 * 86400 };
      cs.subscription = subId;
      cs.status = 'complete';
      stripeInvoice(subId);
      const hook = webhook ? await stripeWebhook('checkout.session.completed', { id: cs.id, object: 'checkout.session', mode: 'subscription', subscription: subId, client_reference_id: cs.client_reference_id }) : null;
      return { subId, hook };
    },
    async stripeSetStatus(subId, status, { webhook = true, invoice } = {}) {
      s.subs[subId].status = status;
      if (invoice) stripeInvoice(subId, invoice);
      return webhook ? stripeWebhook(status === 'canceled' ? 'customer.subscription.deleted' : 'customer.subscription.updated', stripeSub(s.subs[subId])) : null;
    },
    async stripeRenew(subId) {
      s.subs[subId].current_period_start = s.subs[subId].current_period_end;
      s.subs[subId].current_period_end += 30 * 86400;
      const inv = stripeInvoice(subId);
      return stripeWebhook('invoice.paid', inv);
    },
    stripeWebhook,
    /** Customer pays the Razorpay subscription in Checkout. Returns what Checkout gives the page. */
    async razorpayPay(subId, { webhook = true } = {}) {
      const sub = s.rzSubs[subId];
      sub.status = 'active';
      sub.current_start = now();
      sub.current_end = now() + (s.rzPlans[sub.plan_id].period === 'yearly' ? 365 : 30) * 86400;
      sub.paid_count = 1;
      rzInvoice(subId);
      const paymentId = id('pay');
      const signature = crypto.createHmac('sha256', KEYS.razorpay.keySecret).update(`${paymentId}|${subId}`).digest('hex');
      const hook = webhook ? await razorpayWebhook('subscription.activated', subId) : null;
      return { paymentId, subscriptionId: subId, signature, hook };
    },
    async razorpaySetStatus(subId, status, { webhook = true } = {}) {
      s.rzSubs[subId].status = status;
      return webhook ? razorpayWebhook(`subscription.${status}`, subId) : null;
    },
    razorpayWebhook,
  };

  // ---------------- HTTP server
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    s.calls.push(`${req.method} ${url.pathname}`);
    try {
      if (url.pathname.startsWith('/stripe/v1/')) {
        if (req.headers.authorization !== `Bearer ${KEYS.stripe.secretKey}`) return send(401, { error: { message: 'Invalid API Key provided' } });
        const p = url.pathname.slice('/stripe/v1'.length).split('/').filter(Boolean);
        const f = parseForm(body);
        if (p[0] === 'balance') return send(200, { object: 'balance' });
        if (p[0] === 'products' && req.method === 'POST') {
          const o = { id: id('prod'), name: f.name, metadata: f.metadata || {} };
          s.products[o.id] = o;
          return send(200, o);
        }
        if (p[0] === 'prices' && req.method === 'POST') {
          const o = { id: id('price'), product: f.product, currency: f.currency, unit_amount: Number(f.unit_amount), interval: f.recurring?.interval, metadata: f.metadata || {} };
          s.prices[o.id] = o;
          return send(200, o);
        }
        if (p[0] === 'customers' && req.method === 'POST') {
          const o = { id: id('cus'), name: f.name, email: f.email, metadata: f.metadata || {} };
          s.customers[o.id] = o;
          return send(200, o);
        }
        if (p[0] === 'checkout' && p[1] === 'sessions') {
          if (req.method === 'POST') {
            const price = f.line_items?.['0']?.price;
            if (!s.prices[price]) return send(400, { error: { message: `No such price: ${price}` } });
            const o = { id: id('cs'), object: 'checkout.session', mode: f.mode, customer: f.customer, client_reference_id: f.client_reference_id, price, subscription_metadata: f.subscription_data?.metadata || {}, success_url: f.success_url, cancel_url: f.cancel_url, status: 'open', subscription: null };
            o.url = `http://127.0.0.1:${port}/stripe/checkout/${o.id}`;
            s.sessions[o.id] = o;
            return send(200, o);
          }
          const cs = s.sessions[p[2]];
          return cs ? send(200, cs) : send(404, { error: { message: 'No such checkout session' } });
        }
        if (p[0] === 'subscriptions' && p[1]) {
          const sub = s.subs[p[1]];
          if (!sub) return send(404, { error: { message: 'No such subscription' } });
          if (req.method === 'DELETE') sub.status = 'canceled';
          if (req.method === 'POST') {
            if (f.cancel_at_period_end !== undefined) sub.cancel_at_period_end = f.cancel_at_period_end === 'true';
            if (f.items?.['0']?.price) sub.price = f.items['0'].price;
            if (f.metadata) sub.metadata = { ...sub.metadata, ...f.metadata };
          }
          return send(200, stripeSub(sub));
        }
        if (p[0] === 'charges' && p[1]) return s.charges[p[1]] ? send(200, s.charges[p[1]]) : send(404, { error: { message: 'No such charge' } });
        if (p[0] === 'invoices') {
          const subId = url.searchParams.get('subscription');
          return send(200, { data: Object.values(s.invoices).filter((i) => i.subscription === subId).reverse() });
        }
        return send(404, { error: { message: `Unknown Stripe path ${url.pathname}` } });
      }

      if (url.pathname.startsWith('/stripe/checkout/')) {
        // The hosted checkout page: the browser test "pays" by opening it.
        const cs = s.sessions[url.pathname.split('/').pop()];
        if (!cs) return send(404, { error: 'unknown session' });
        await control.stripePay(cs.id);
        res.writeHead(302, { location: cs.success_url.replace('{CHECKOUT_SESSION_ID}', cs.id) });
        return res.end();
      }

      if (url.pathname.startsWith('/razorpay/v1/')) {
        const want = `Basic ${Buffer.from(`${KEYS.razorpay.keyId}:${KEYS.razorpay.keySecret}`).toString('base64')}`;
        if (req.headers.authorization !== want) return send(401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
        const p = url.pathname.slice('/razorpay/v1'.length).split('/').filter(Boolean);
        const j = body ? JSON.parse(body) : {};
        if (p[0] === 'plans') {
          if (req.method === 'POST') {
            if (j.item?.currency !== 'INR') return send(400, { error: { description: 'Currency not supported' } });
            const o = { id: id('plan'), period: j.period, interval: j.interval, item: j.item, notes: j.notes || {} };
            s.rzPlans[o.id] = o;
            return send(200, o);
          }
          if (p[1]) return s.rzPlans[p[1]] ? send(200, s.rzPlans[p[1]]) : send(404, { error: { description: 'not found' } });
          return send(200, { entity: 'collection', count: 0, items: [] });
        }
        if (p[0] === 'subscriptions') {
          if (req.method === 'POST' && !p[1]) {
            if (!s.rzPlans[j.plan_id]) return send(400, { error: { description: 'The id provided does not exist' } });
            const o = { id: id('sub'), entity: 'subscription', plan_id: j.plan_id, status: 'created', total_count: j.total_count, notes: j.notes || {}, customer_id: null, current_end: null };
            o.short_url = `https://fake.rzp/l/${o.id}`;
            s.rzSubs[o.id] = o;
            return send(200, o);
          }
          const sub = s.rzSubs[p[1]];
          if (!sub) return send(400, { error: { description: 'The id provided does not exist' } });
          if (p[2] === 'cancel') {
            if (j.cancel_at_cycle_end === 1) sub.cancel_at_cycle_end = true;
            else sub.status = 'cancelled';
          }
          return send(200, sub);
        }
        if (p[0] === 'payments' && p[1]) return s.rzPayments[p[1]] ? send(200, s.rzPayments[p[1]]) : send(400, { error: { description: 'The id provided does not exist' } });
        if (p[0] === 'invoices') {
          const subId = url.searchParams.get('subscription_id');
          return send(200, { items: Object.values(s.rzInvoices).filter((i) => i.subscription_id === subId).reverse() });
        }
        return send(404, { error: { description: `Unknown Razorpay path ${url.pathname}` } });
      }
      send(404, { error: 'unknown' });
    } catch (e) {
      send(500, { error: { message: e.message } });
    }
  });

  return {
    control,
    start: () => new Promise((r) => server.listen(port, '127.0.0.1', r)),
    stop: () => new Promise((r) => server.close(r)),
  };
}
