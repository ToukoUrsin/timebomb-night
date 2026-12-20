// A crew process for the crash-and-resume tests: node crew-child.ts <dir> [crash | crash-traveller]
import { join } from 'node:path';
import { runRepo } from '../../src/crew.ts';
import { Ledger } from '../../src/ledger.ts';
import { createRunLog } from '../../src/log.ts';
import { JOB, fakeModel, fakeTools } from './fake-crew.ts';

const [dir, crash] = process.argv.slice(2);
const callsFile = join(dir, 'calls.txt');
const result = await runRepo(JOB, {
  ledger: new Ledger({ dir: join(dir, 'state') }),
  log: createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' }),
  tools: fakeTools(callsFile, { crashInGate: crash === 'crash', crashInTraveller: crash === 'crash-traveller' }),
  model: fakeModel(callsFile),
});
console.log(result);
