// A tiny crew stand-in for the watchman test: node watch-child.ts <starts-file> <mode>
// "sleep": waits to be killed until its third start, then finishes; "crash": always exits 3;
// "crash-once": exits 3 on its first start, then finishes; "crash-repo" <state-dir>: marks acme/pki.js running and
// crashes until the watchman quarantines it, then finishes.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { isQuarantined, Ledger } from '../../src/ledger.ts';

const [file, mode, stateDir] = process.argv.slice(2);
if (mode === 'crash-repo') {
  const ledger = new Ledger({ dir: stateDir });
  if (!isQuarantined(ledger.job('acme/pki.js'))) {
    ledger.saveJob('acme/pki.js', { status: 'running', step: 3 });
    console.error('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory');
    process.exit(134);
  }
}
const starts = existsSync(file) ? readFileSync(file, 'utf8').length : 0;
appendFileSync(file, 'x');
if (mode === 'crash' || (mode === 'crash-once' && starts === 0)) process.exit(3);
if (mode === 'sleep' && starts < 2) setTimeout(() => process.exit(0), 20_000);
