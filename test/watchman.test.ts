import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isQuarantined, Ledger, writeJsonAtomic } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import { killTimes, lastError, watch, type WatchmanOptions } from '../src/watchman.ts';

const CHILD = join(import.meta.dirname, 'fixtures', 'watch-child.ts');

function setup(mode: string, kills: number, extra: Partial<WatchmanOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-watch-'));
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  const options: WatchmanOptions = {
    command: process.execPath,
    args: ['--no-warnings', CHILD, join(dir, 'starts'), mode],
    until: new Date(Date.now() + 4000),
    kills,
    log,
    stateDir: join(dir, 'state'),
    quiet: true,
    ...extra,
  };
  return { dir, log, options, starts: () => readFileSync(join(dir, 'starts'), 'utf8').length };
}

test('killTimes plans N moments between now and the deadline, in order', () => {
  const values = [0.75, 0.25];
  assert.deepEqual(killTimes(1000, 2000, 2, () => values.shift() ?? 0), [1250, 1750]);
  assert.deepEqual(killTimes(2000, 1000, 1, () => 0.5), [2000]);
});

test('the watchman kills the crew N times, restarts it each time and logs where it picked up again', async () => {
  const values = [0.2, 0.6];
  const { dir, log, options, starts } = setup('sleep', 2, { random: () => values.shift() ?? 0 });
  // A crew mid-way through acme/pki.js: the restart picks up at the gate, step 6 of 7.
  writeJsonAtomic(join(dir, 'state', 'acme_pki.js.checkpoint.json'), {
    phase: 'after_superstep',
    completedNodeIds: ['input'],
    nextNodeIds: ['gate'],
    state: { steps: [{ nodeId: 'input', status: 'succeeded', output: { repo: 'acme/pki.js' } }] },
  });
  assert.deepEqual(await watch(options), { kills: 2, crashes: 0, exitCode: 0 });
  assert.equal(starts(), 3);
  const lines = readFileSync(log.humanPath, 'utf8').trim().split('\n').map((l) => l.slice(6));
  assert.deepEqual(lines.slice(1), [
    'system process stopped',
    'system picked up again from step 6 of 7 (acme/pki.js)',
    'system process stopped',
    'system picked up again from step 6 of 7 (acme/pki.js)',
  ]);
});

test('a crash is restarted too, and the watchman gives up after too many crashes', async () => {
  const once = setup('crash-once', 0);
  assert.deepEqual(await watch(once.options), { kills: 0, crashes: 1, exitCode: 0 });
  const log = readFileSync(once.log.humanPath, 'utf8');
  assert.match(log, /system process stopped \(crashed: exit 3\)/);
  assert.match(log, /system picked up again; no repo was mid-way/);

  const always = setup('crash', 0, { maxCrashes: 2 });
  assert.deepEqual(await watch(always.options), { kills: 0, crashes: 3, exitCode: 3 });
  assert.equal(always.starts(), 3);
  assert.match(readFileSync(always.log.humanPath, 'utf8'), /system gave up after 3 crashes/);
});

test('a repo in progress at two crashes in a row is quarantined with the last error, and the night goes on', async () => {
  const { dir, log, options } = setup('crash-repo', 0);
  options.args.push(join(dir, 'state'));
  assert.deepEqual(await watch(options), { kills: 0, crashes: 2, exitCode: 0 });
  const job = new Ledger({ dir: join(dir, 'state') }).job('acme/pki.js');
  assert.equal(isQuarantined(job), true);
  assert.match(String(job?.detail?.error), /crashed the crew twice \(FATAL ERROR: Reached heap limit/);
  assert.match(readFileSync(log.humanPath, 'utf8'), /acme\/pki\.js: failed: crashed the crew twice .*; skipped for the rest of the night/);
});

test('lastError prefers the fatal error line, then an error line, then the exit', () => {
  assert.equal(lastError('Error: x\nFATAL ERROR: heap\nat y', { code: 134, signal: null }), 'FATAL ERROR: heap');
  assert.equal(lastError('warn\nTypeError: z\nat y', { code: 1, signal: null }), 'TypeError: z');
  assert.equal(lastError('', { code: null, signal: 'SIGSEGV' }), 'killed by SIGSEGV');
});

test('a crew that fails after the deadline is not restarted', async () => {
  const late = setup('crash', 0, { until: new Date(Date.now() - 1000) });
  assert.deepEqual(await watch(late.options), { kills: 0, crashes: 1, exitCode: 3 });
  assert.equal(late.starts(), 1);
  const log = readFileSync(late.log.humanPath, 'utf8');
  assert.match(log, /system the deadline has passed; not restarting the crew/);
  assert.doesNotMatch(log, /picked up again/);
});
