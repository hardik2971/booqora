// Runs the backend tests against the Firebase emulators (demo project, no real data or money).
//   node backend-tests/run-tests.mjs            all tests
//   node backend-tests/run-tests.mjs rules      rules tests only (Firestore emulator)
// Needs Java (the Android Studio runtime is used when JAVA_HOME is not set) and firebase-tools.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const fnDir = path.join(root, 'functions');
const only = process.argv[2];

const env = { ...process.env, FUNCTIONS_DISCOVERY_TIMEOUT: process.env.FUNCTIONS_DISCOVERY_TIMEOUT || '120' };
if (!env.JAVA_HOME) {
  for (const p of ['C:/Program Files/Android/Android Studio/jbr', '/Applications/Android Studio.app/Contents/jbr/Contents/Home']) {
    if (fs.existsSync(p)) {
      env.JAVA_HOME = p;
      env.PATH = `${path.join(p, 'bin')}${path.delimiter}${env.PATH}`;
      break;
    }
  }
}

// Emulator-only settings: the fake gateway, the fake SMTP server (fake-smtp.mjs) and placeholder SMTP secrets.
const temp = [
  [path.join(fnDir, '.env.local'), 'BILLING_STRIPE_API=http://127.0.0.1:4950/stripe\nBILLING_RAZORPAY_API=http://127.0.0.1:4950/razorpay\nMAIL_HOST=127.0.0.1\nMAIL_PORT=4951\n'],
  [path.join(fnDir, '.secret.local'), 'MAIL_USERNAME=test\nMAIL_PASSWORD=test\nMAIL_FROM_ADDRESS=test@example.com\n'],
];
const created = [];
for (const [file, body] of temp) {
  if (fs.existsSync(file)) {
    if (file.endsWith('.env.local')) {
      console.error(`${file} already exists. Remove it first (the tests write their own).`);
      process.exit(1);
    }
    continue; // keep a real .secret.local
  }
  fs.writeFileSync(file, body);
  created.push(file);
}

//   node backend-tests/run-tests.mjs ui         browser test (build/web-emulator must exist)
const files = only === 'rules' ? ['backend-tests/rules.test.mjs']
  : only === 'ui' ? ['backend-tests/ui.e2e.mjs']
  : ['backend-tests/rules.test.mjs', 'backend-tests/billing.test.mjs', 'backend-tests/account-email.test.mjs'];
const emulators = only === 'rules' ? 'firestore' : only === 'ui' ? 'auth,firestore,functions,storage' : 'auth,firestore,functions';
const testCmd = `node --test --test-concurrency=1 --test-reporter=spec ${files.join(' ')}`;
let code = 1;
try {
  const r = spawnSync('firebase', ['emulators:exec', '--project', 'demo-booqora', '--only', emulators, `"${testCmd}"`], { cwd: root, env, stdio: 'inherit', shell: true });
  code = r.status ?? 1;
} finally {
  for (const f of created) fs.rmSync(f, { force: true });
}
process.exit(code);
