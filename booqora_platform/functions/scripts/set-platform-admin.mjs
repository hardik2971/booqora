#!/usr/bin/env node
// Makes a Booqora user the platform owner (super-admin), or takes it away.
//
// The platform owner sets the subscription plans and prices, connects the Stripe or Razorpay
// account that receives the plan fees, and manages every workspace's plan. It is a Firebase Auth
// custom claim (platformAdmin: true), which only this script (Admin SDK) can set. No account is
// ever made platform owner automatically.
//
// Usage (from booqora_platform/functions):
//   set GOOGLE_APPLICATION_CREDENTIALS=path\to\service-account.json     (Windows)
//   export GOOGLE_APPLICATION_CREDENTIALS=path/to/service-account.json  (macOS / Linux)
//   node scripts/set-platform-admin.mjs owner@example.com --project your-firebase-project-id
//   node scripts/set-platform-admin.mjs owner@example.com --project your-firebase-project-id --remove
//   node scripts/set-platform-admin.mjs --list --project your-firebase-project-id
//
// The user must already have signed up. They sign out and in again (or wait up to an hour)
// before "Platform admin" appears in their menu.
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const email = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--project');
const projectId = opt('--project') || process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;

if (!projectId || (!email && !flag('--list'))) {
  console.error('Usage: node scripts/set-platform-admin.mjs <email> --project <firebase-project-id> [--remove]');
  console.error('       node scripts/set-platform-admin.mjs --list --project <firebase-project-id>');
  process.exit(1);
}

initializeApp(process.env.FIREBASE_AUTH_EMULATOR_HOST ? { projectId } : { credential: applicationDefault(), projectId });
const auth = getAuth();

try {
  if (flag('--list')) {
    let token;
    const found = [];
    do {
      const page = await auth.listUsers(1000, token);
      for (const u of page.users) if (u.customClaims?.platformAdmin === true) found.push(u.email || u.uid);
      token = page.pageToken;
    } while (token);
    console.log(found.length ? `Platform owners:\n  ${found.join('\n  ')}` : 'No platform owner is set.');
    process.exit(0);
  }
  const user = await auth.getUserByEmail(email.trim().toLowerCase());
  const claims = { ...(user.customClaims || {}) };
  if (flag('--remove')) delete claims.platformAdmin;
  else claims.platformAdmin = true;
  await auth.setCustomUserClaims(user.uid, claims);
  console.log(flag('--remove')
    ? `${user.email} is no longer a platform owner.`
    : `${user.email} is now the platform owner. Sign out and in again to see Platform admin.`);
} catch (e) {
  console.error(e.code === 'auth/user-not-found' ? `No user with the e-mail ${email}. They must sign up first.` : e.message);
  process.exit(1);
}
