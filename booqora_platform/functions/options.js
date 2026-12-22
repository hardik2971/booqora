// Global options for every Cloud Function. Imported FIRST by index.js and billing.js: ES module
// imports run before the importing file's own code, so setting these in index.js alone would
// leave the functions of imported modules in the default region.
import { setGlobalOptions } from 'firebase-functions/v2';

setGlobalOptions({ region: 'asia-south1', maxInstances: 10, memory: '256MiB' });
