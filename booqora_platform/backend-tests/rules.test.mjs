// Firestore rules tests for subscription plans. Run through run-tests.mjs (needs the emulator).
import { test, before, after, beforeEach } from 'node:test';
import fs from 'node:fs';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc, writeBatch, increment, serverTimestamp, Timestamp, collection, addDoc } from 'firebase/firestore';

const PROJECT = 'demo-booqora';
let env;
const W = 'ws1';
const OWNER = 'owner1';
const MEMBER = 'member1';
const STRANGER = 'stranger1';

const ctx = (uid, extra = {}) => env.authenticatedContext(uid, { email: `${uid}@test.dev`, email_verified: true, ...extra }).firestore();
const seed = (fn) => env.withSecurityRulesDisabled((c) => fn(c.firestore()));
const future = () => Timestamp.fromMillis(Date.now() + 7 * 86400000);
const past = () => Timestamp.fromMillis(Date.now() - 60000);

async function seedWorkspace({ billing, products = 0, members = 2 } = {}) {
  await seed(async (db) => {
    await setDoc(doc(db, `workspaces/${W}`), { name: 'Shop', ownerId: OWNER, settings: {} });
    await setDoc(doc(db, `workspaces/${W}/members/${OWNER}`), { uid: OWNER, role: 'owner', name: 'O' });
    if (members > 1) await setDoc(doc(db, `workspaces/${W}/members/${MEMBER}`), { uid: MEMBER, role: 'member', name: 'M' });
    for (let i = 0; i < products; i++) await setDoc(doc(db, `workspaces/${W}/products/p${i}`), { name: `P${i}` });
    await setDoc(doc(db, `usage/${W}`), { products, members });
    if (billing) await setDoc(doc(db, `billing/${W}`), billing);
  });
}

const trial = (limits = { members: 3, products: 2 }, trialEndsAt = future()) => ({ status: 'trialing', planId: 'pro', limits, features: { onlineStore: true, onlinePayments: true }, trialEndsAt });

/** A product create the way the apps do it: the product plus the paired usage change. */
function createProduct(db, id) {
  const b = writeBatch(db);
  b.set(doc(db, `workspaces/${W}/products/${id}`), { name: id, createdAt: serverTimestamp() });
  b.update(doc(db, `usage/${W}`), { products: increment(1), op: { col: 'products', id, delta: 1 }, updatedAt: serverTimestamp() });
  return b.commit();
}
function deleteProduct(db, id) {
  const b = writeBatch(db);
  b.delete(doc(db, `workspaces/${W}/products/${id}`));
  b.update(doc(db, `usage/${W}`), { products: increment(-1), op: { col: 'products', id, delta: -1 }, updatedAt: serverTimestamp() });
  return b.commit();
}

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT,
    firestore: { rules: fs.readFileSync(new URL('../firestore.rules', import.meta.url), 'utf8'), host: '127.0.0.1', port: 8080 },
  });
});
after(() => env?.cleanup());
beforeEach(() => env.clearFirestore());

// ---------------------------------------------------------------- server-only data
test('plans and the public billing config are readable by anyone but writable by nobody', async () => {
  await seed((db) => Promise.all([setDoc(doc(db, 'plans/pro'), { name: 'Pro' }), setDoc(doc(db, 'platform/billing'), { enabled: true })]));
  const anon = env.unauthenticatedContext().firestore();
  await assertSucceeds(getDoc(doc(anon, 'plans/pro')));
  await assertSucceeds(getDoc(doc(anon, 'platform/billing')));
  const admin = ctx('boss', { platformAdmin: true });
  await assertFails(setDoc(doc(admin, 'plans/pro'), { name: 'Hacked', prices: { month: 0 } }));
  await assertFails(setDoc(doc(admin, 'plans/new'), { name: 'New' }));
  await assertFails(setDoc(doc(admin, 'platform/billing'), { enabled: false }));
  await assertFails(getDoc(doc(anon, 'platform/other')));
});

test('gateway keys, invoices, webhook ledger and trial records are server-only', async () => {
  await seed((db) => Promise.all([
    setDoc(doc(db, 'platformSecrets/billing'), { stripe: { secretKey: 'sk_test_x' } }),
    setDoc(doc(db, 'billingInvoices/i1'), { workspaceId: W }),
    setDoc(doc(db, 'billingHistory/h1'), { workspaceId: W }),
    setDoc(doc(db, 'billingEvents/e1'), { type: 'x' }),
  ]));
  const admin = ctx('boss', { platformAdmin: true });
  for (const p of ['platformSecrets/billing', 'billingInvoices/i1', 'billingHistory/h1', 'billingEvents/e1', 'platformSecrets/trials_owner1']) {
    await assertFails(getDoc(doc(admin, p)));
    await assertFails(setDoc(doc(admin, p), { x: 1 }));
  }
});

test('members can read their billing doc; nobody but the server can change it', async () => {
  await seedWorkspace({ billing: trial() });
  await assertSucceeds(getDoc(doc(ctx(OWNER), `billing/${W}`)));
  await assertSucceeds(getDoc(doc(ctx(MEMBER), `billing/${W}`)));
  await assertFails(getDoc(doc(ctx(STRANGER), `billing/${W}`)));
  await assertSucceeds(getDoc(doc(ctx('boss', { platformAdmin: true }), `billing/${W}`)));
  await assertFails(updateDoc(doc(ctx(OWNER), `billing/${W}`), { status: 'complimentary' }));
  await assertFails(setDoc(doc(ctx(OWNER), `billing/${W}`), { status: 'active', limits: { products: -1 } }));
  await assertFails(deleteDoc(doc(ctx(OWNER), `billing/${W}`)));
  // A fake platformAdmin claim cannot be set by the user; even a real one cannot write billing.
  await assertFails(updateDoc(doc(ctx('boss', { platformAdmin: true }), `billing/${W}`), { status: 'active' }));
});

// ---------------------------------------------------------------- onboarding
test('a new owner can create a workspace with its usage counters in one batch', async () => {
  const db = ctx(OWNER);
  const b = writeBatch(db);
  b.set(doc(db, 'workspaces/new1'), { name: 'New', ownerId: OWNER });
  b.set(doc(db, 'workspaces/new1/members/' + OWNER), { uid: OWNER, role: 'owner' });
  b.set(doc(db, 'usage/new1'), { products: 0, members: 1, updatedAt: serverTimestamp() });
  b.set(doc(db, 'workspaces/new1/collections/all-products'), { name: 'All products' });
  b.set(doc(db, 'workspaces/new1/locations/main'), { name: 'Main' });
  await assertSucceeds(b.commit());
});

test('usage cannot be created with fake counts or for a workspace that already exists', async () => {
  await seedWorkspace();
  const db = ctx(OWNER);
  const b = writeBatch(db);
  b.set(doc(db, 'workspaces/new2'), { name: 'New', ownerId: OWNER });
  b.set(doc(db, 'workspaces/new2/members/' + OWNER), { uid: OWNER, role: 'owner' });
  b.set(doc(db, 'usage/new2'), { products: -50, members: 1 });
  await assertFails(b.commit());
  await seed((d) => deleteDoc(doc(d, `usage/${W}`)));
  await assertFails(setDoc(doc(db, `usage/${W}`), { products: 0, members: 1 }));
});

// ---------------------------------------------------------------- product limit
test('products: counted creates succeed up to the plan limit, then are refused', async () => {
  await seedWorkspace({ billing: trial({ members: 3, products: 2 }) });
  const db = ctx(MEMBER);
  await assertSucceeds(createProduct(db, 'a'));
  await assertSucceeds(createProduct(db, 'b'));
  await assertFails(createProduct(db, 'c')); // 3rd product on a 2-product plan
  const u = await getDoc(doc(db, `usage/${W}`));
  if (u.data().products !== 2) throw new Error(`usage should be 2, is ${u.data().products}`);
});

test('products: a create without the paired usage change is refused (no bypass)', async () => {
  await seedWorkspace({ billing: trial({ members: 3, products: 10 }) });
  const db = ctx(OWNER);
  await assertFails(setDoc(doc(db, `workspaces/${W}/products/x`), { name: 'x' }));
  // Naming a different product in op does not count.
  const b = writeBatch(db);
  b.set(doc(db, `workspaces/${W}/products/x`), { name: 'x' });
  b.update(doc(db, `usage/${W}`), { products: increment(1), op: { col: 'products', id: 'other', delta: 1 } });
  await assertFails(b.commit());
  // Counting by more than one is refused.
  const b2 = writeBatch(db);
  b2.set(doc(db, `workspaces/${W}/products/y`), { name: 'y' });
  b2.update(doc(db, `usage/${W}`), { products: increment(2), op: { col: 'products', id: 'y', delta: 1 } });
  await assertFails(b2.commit());
});

test('products: the counter cannot be lowered without really deleting a product', async () => {
  await seedWorkspace({ billing: trial({ members: 3, products: 2 }), products: 2 });
  const db = ctx(OWNER);
  await assertFails(updateDoc(doc(db, `usage/${W}`), { products: increment(-1), op: { col: 'products', id: 'p0', delta: -1 } }));
  await assertFails(updateDoc(doc(db, `usage/${W}`), { products: 0 }));
  await assertFails(updateDoc(doc(db, `usage/${W}`), { products: increment(-1), op: { col: 'products', id: 'ghost', delta: -1 } }));
  await assertFails(updateDoc(doc(db, `usage/${W}`), { products: increment(1), op: { col: 'products', id: 'p0', delta: 1 } })); // exists already
  await assertFails(deleteDoc(doc(db, `workspaces/${W}/products/p0`))); // delete without count
  await assertSucceeds(deleteProduct(db, 'p0'));
  await assertSucceeds(createProduct(db, 'again')); // back at 2 of 2
  await assertFails(createProduct(db, 'over'));
});

test('products: stranger cannot touch usage, and members cannot fake the member counter', async () => {
  await seedWorkspace({ billing: trial() });
  await assertFails(updateDoc(doc(ctx(STRANGER), `usage/${W}`), { products: increment(1), op: { col: 'products', id: 'z', delta: 1 } }));
  await assertFails(updateDoc(doc(ctx(OWNER), `usage/${W}`), { members: increment(-1), op: { col: 'members', id: MEMBER, delta: -1 } }));
  await assertFails(updateDoc(doc(ctx(OWNER), `usage/${W}`), { extra: 1 }));
  await assertFails(deleteDoc(doc(ctx(OWNER), `usage/${W}`)));
});

test('products: complimentary and legacy (no billing doc) workspaces have no limit', async () => {
  await seedWorkspace({ billing: { status: 'complimentary', limits: { members: -1, products: -1 } }, products: 500 });
  await assertSucceeds(createProduct(ctx(OWNER), 'big'));
  await env.clearFirestore();
  await seedWorkspace({ products: 900 });
  await assertSucceeds(createProduct(ctx(OWNER), 'legacy'));
});

// ---------------------------------------------------------------- lapsed plans are read-only
test('an expired trial is read-only at once, even before the daily job runs', async () => {
  await seedWorkspace({ billing: trial({ members: 3, products: 10 }, past()), products: 1 });
  const db = ctx(OWNER);
  await assertSucceeds(getDoc(doc(db, `workspaces/${W}/products/p0`)));
  await assertSucceeds(getDoc(doc(db, `workspaces/${W}`)));
  await assertFails(createProduct(db, 'n'));
  await assertFails(updateDoc(doc(db, `workspaces/${W}/products/p0`), { name: 'changed' }));
  await assertFails(setDoc(doc(db, `workspaces/${W}/orders/o1`), { status: 'draft' }));
  await assertFails(addDoc(collection(db, `workspaces/${W}/customers`), { name: 'c' }));
  await assertFails(updateDoc(doc(db, `workspaces/${W}`), { name: 'Renamed' }));
  await assertFails(setDoc(doc(db, `workspaces/${W}/collections/c1`), { name: 'c' }));
});

test('expired status blocks writes; active, past_due and complimentary allow them', async () => {
  for (const [status, ok] of [['expired', false], ['active', true], ['past_due', true], ['complimentary', true]]) {
    await env.clearFirestore();
    await seedWorkspace({ billing: { status, limits: { members: -1, products: -1 } } });
    const write = setDoc(doc(ctx(OWNER), `workspaces/${W}/orders/o1`), { status: 'draft' });
    await (ok ? assertSucceeds(write) : assertFails(write));
  }
});

// ---------------------------------------------------------------- team seats
test('invites are refused when every seat is taken, allowed when one is free', async () => {
  await seedWorkspace({ billing: trial({ members: 2, products: 5 }) }); // owner + member = 2 of 2
  const invite = (db, email) => setDoc(doc(db, `invites/${email}`), { workspaceId: W, role: 'member', workspaceName: 'Shop' });
  await assertFails(invite(ctx(OWNER), 'new@test.dev'));
  await env.clearFirestore();
  await seedWorkspace({ billing: trial({ members: 3, products: 5 }) });
  await assertSucceeds(invite(ctx(OWNER), 'new@test.dev'));
});

test('accepting an invite counts a seat, and is refused when the team is full', async () => {
  await seedWorkspace({ billing: trial({ members: 3, products: 5 }) });
  const accept = (uid) => {
    const db = ctx(uid);
    const b = writeBatch(db);
    b.set(doc(db, `workspaces/${W}/members/${uid}`), { uid, role: 'member', name: uid });
    b.update(doc(db, `usage/${W}`), { members: increment(1), op: { col: 'members', id: uid, delta: 1 } });
    b.set(doc(db, `users/${uid}`), { workspaceId: W }, { merge: true });
    return b.commit();
  };
  await seed((db) => Promise.all([
    setDoc(doc(db, 'invites/joiner@test.dev'), { workspaceId: W, role: 'member' }),
    setDoc(doc(db, 'invites/late@test.dev'), { workspaceId: W, role: 'member' }),
  ]));
  // Without the counter: refused.
  await assertFails(setDoc(doc(ctx('joiner'), `workspaces/${W}/members/joiner`), { uid: 'joiner', role: 'member' }));
  await assertSucceeds(accept('joiner')); // 3 of 3
  await assertFails(accept('late')); // full
});

test('removing a member frees a seat only with the paired counter change', async () => {
  await seedWorkspace({ billing: trial({ members: 2, products: 5 }) });
  const db = ctx(OWNER);
  await assertFails(deleteDoc(doc(db, `workspaces/${W}/members/${MEMBER}`)));
  const b = writeBatch(db);
  b.delete(doc(db, `workspaces/${W}/members/${MEMBER}`));
  b.update(doc(db, `usage/${W}`), { members: increment(-1), op: { col: 'members', id: MEMBER, delta: -1 } });
  await assertSucceeds(b.commit());
  // The owner can never be removed.
  const b2 = writeBatch(db);
  b2.delete(doc(db, `workspaces/${W}/members/${OWNER}`));
  b2.update(doc(db, `usage/${W}`), { members: increment(-1), op: { col: 'members', id: OWNER, delta: -1 } });
  await assertFails(b2.commit());
});

test('existing behaviour still works: member profile edit, storefront reads', async () => {
  await seedWorkspace({ billing: trial() });
  await seed((db) => setDoc(doc(db, `workspaces/${W}/products/shown`), { name: 's', showInStore: true }));
  await assertSucceeds(updateDoc(doc(ctx(MEMBER), `workspaces/${W}/members/${MEMBER}`), { name: 'New name', updatedAt: serverTimestamp() }));
  await assertSucceeds(getDoc(doc(env.unauthenticatedContext().firestore(), `workspaces/${W}/products/shown`)));
  await assertFails(updateDoc(doc(ctx(MEMBER), `workspaces/${W}/members/${MEMBER}`), { role: 'owner' }));
});
