// Booqora account emails (verify address, reset password): sent through SMTP in the Booqora
// design with a working Firebase link, rate limited, and never revealing whether an address has
// an account. Run through run-tests.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { initializeApp as adminInit, getApps } from 'firebase-admin/app';
import { getAuth as adminAuth } from 'firebase-admin/auth';
import { initializeApp, deleteApp } from 'firebase/app';
import { getAuth, connectAuthEmulator, signInWithEmailAndPassword } from 'firebase/auth';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';
import { createFakeSmtp } from './fake-smtp.mjs';

const PROJECT = 'demo-booqora';
if (!getApps().length) adminInit({ projectId: PROJECT });
const aauth = adminAuth();
const smtp = createFakeSmtp({ port: 4951 });
const apps = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client() {
  const app = initializeApp({ projectId: PROJECT, apiKey: 'fake-api-key', authDomain: `${PROJECT}.firebaseapp.com` }, `mail${apps.length}_${Date.now()}`);
  apps.push(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const fns = getFunctions(app, 'asia-south1');
  connectFunctionsEmulator(fns, '127.0.0.1', 5001);
  return { auth, call: async (data) => (await httpsCallable(fns, 'accountEmailSend', { timeout: 60000 })(data)).data };
}

async function rejects(promise, code) {
  await assert.rejects(promise, (e) => {
    assert.equal(e.code, `functions/${code}`, `${e.code}: ${e.message}`);
    return true;
  });
}

async function mailTo(addr, n = 1) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const list = smtp.messages.filter((m) => m.to.includes(addr));
    if (list.length >= n) return list[n - 1];
    await sleep(200);
  }
  throw new Error(`No email to ${addr}`);
}

before(async () => smtp.start());
after(async () => {
  await Promise.all(apps.map((a) => deleteApp(a).catch(() => {})));
  await smtp.stop();
});

test('verify: a signed-in, unverified user gets the Booqora email with a working link', async () => {
  const email = 'newbie@mail.test';
  await aauth.createUser({ email, password: 'secret123', emailVerified: false, displayName: 'Nina Shah' });
  const c = client();
  await signInWithEmailAndPassword(c.auth, email, 'secret123');
  assert.deepEqual(await c.call({ action: 'verify' }), { ok: true });
  const m = await mailTo(email);
  const t = smtp.text(m);
  assert.match(t, /Subject: Confirm your email address for Booqora/);
  assert.match(t, /From: "?Booqora"? </);
  assert.match(t, /Hi Nina,/);
  assert.match(t, /Confirm email address/);
  assert.match(t, /\/email\/booqora-logo\.png/);
  assert.match(t, /mode=verifyEmail/, 'the Firebase verification link is in the email');
  assert.doesNotMatch(t, /project-\d+/, 'no raw project id');
  // A second request within a minute is refused politely.
  await rejects(c.call({ action: 'verify' }), 'resource-exhausted');
});

test('verify: needs sign-in, and an already verified user gets no email', async () => {
  await rejects(client().call({ action: 'verify' }), 'unauthenticated');
  const email = 'done@mail.test';
  await aauth.createUser({ email, password: 'secret123', emailVerified: true });
  const c = client();
  await signInWithEmailAndPassword(c.auth, email, 'secret123');
  assert.equal((await c.call({ action: 'verify' })).alreadyVerified, true);
  await sleep(500);
  assert.equal(smtp.messages.filter((m) => m.to.includes(email)).length, 0);
});

test('reset: the owner of the address gets the Booqora reset email; unknown addresses get the same answer and no email', async () => {
  const email = 'forgetful@mail.test';
  await aauth.createUser({ email, password: 'secret123', displayName: 'Ravi' });
  const c = client();
  assert.deepEqual(await c.call({ action: 'reset', email: ' Forgetful@Mail.test ' }), { ok: true });
  const t = smtp.text(await mailTo(email));
  assert.match(t, /Subject: Reset your Booqora password/);
  assert.match(t, /Choose a new password/);
  assert.match(t, /mode=resetPassword/);
  assert.match(t, /expires in 1 hour/);
  assert.deepEqual(await c.call({ action: 'reset', email: 'nobody@mail.test' }), { ok: true });
  await sleep(500);
  assert.equal(smtp.messages.filter((m) => m.to.includes('nobody@mail.test')).length, 0);
  await rejects(c.call({ action: 'reset', email }), 'resource-exhausted');
});

test('when the mail server refuses the login, the app is told to use Firebase email and may retry at once', async () => {
  const email = 'smtpdown@mail.test';
  await aauth.createUser({ email, password: 'secret123', emailVerified: false, displayName: 'Ana' });
  const c = client();
  await signInWithEmailAndPassword(c.auth, email, 'secret123');
  smtp.state.failAuth = true;
  try {
    assert.deepEqual(await c.call({ action: 'verify' }), { ok: false, fallback: true });
    // The minute limit was released, so a retry is not refused.
    assert.deepEqual(await c.call({ action: 'verify' }), { ok: false, fallback: true });
    assert.deepEqual(await c.call({ action: 'reset', email }), { ok: false, fallback: true });
  } finally {
    smtp.state.failAuth = false;
  }
  assert.deepEqual(await c.call({ action: 'verify' }), { ok: true });
});

test('bad requests are refused', async () => {
  const c = client();
  await rejects(c.call({ action: 'reset', email: 'not-an-email' }), 'invalid-argument');
  await rejects(c.call({ action: 'something' }), 'invalid-argument');
});
