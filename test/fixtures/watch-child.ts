// A tiny crew stand-in for the watchman test: node watch-child.ts <starts-file> <mode>
// "sleep": waits to be killed until its third start, then finishes; "crash": always exits 3;
// "crash-once": exits 3 on its first start, then finishes.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';

const [file, mode] = process.argv.slice(2);
const starts = existsSync(file) ? readFileSync(file, 'utf8').length : 0;
appendFileSync(file, 'x');
if (mode === 'crash' || (mode === 'crash-once' && starts === 0)) process.exit(3);
if (mode === 'sleep' && starts < 2) setTimeout(() => process.exit(0), 20_000);
