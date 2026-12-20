import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import {
  CREW_STEPS,
  checkpointPath,
  reporterOpening,
  resumePoint,
  runRepo,
  scoutQueue,
  stepNumber,
  withFallback,
  type CrewDeps,
} from '../src/crew.ts';
import { Ledger } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import { JOB, calls, fakeModel, fakeTools } from './fixtures/fake-crew.ts';

const CHILD = join(import.meta.dirname, 'fixtures', 'crew-child.ts');
const request = { agent: { id: 'scout' }, messages: [], tools: [] } as never;

function setup(model?: ModelProvider): CrewDeps & { dir: string; callsFile: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-crew-'));
  const callsFile = join(dir, 'calls.txt');
  return {
    dir,
    callsFile,
    ledger: new Ledger({ dir: join(dir, 'state') }),
    log: createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' }),
    tools: fakeTools(callsFile),
    model,
    now: () => new Date('2026-12-20T23:00:00Z'),
  };
}

const events = (dir: string) =>
  readFileSync(join(dir, 'runs', 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

test('withFallback answers with the fallback when there is no model, an error, an empty answer or a timeout', async () => {
  const failing: ModelProvider[] = [
    { id: 'x', supports: ['text'], generate: async () => Promise.reject(new Error('503')) },
    { id: 'x', supports: ['text'], generate: async () => ({ content: '  ' }) },
    { id: 'x', supports: ['text'], generate: () => new Promise(() => {}) },
  ];
  for (const model of [undefined, ...failing]) {
    const provider = withFallback('scout', model, 'plan B', { timeoutMs: 20 });
    assert.equal((await provider.generate(request)).content, 'plan B');
  }
});

test('withFallback passes a good answer through and logs its tokens', async () => {
  const { dir, callsFile, log } = setup();
  const provider = withFallback('scout', fakeModel(callsFile), 'plan B', { log });
  assert.equal((await provider.generate(request)).content, 'notes from scout');
  assert.deepEqual(events(dir)[0].data, { agent: 'scout', fallback: false, inputTokens: 10, outputTokens: 5, costUsd: 0 });
});

test('runRepo runs every crew step once, records each bomb outcome and skips a finished repo', async () => {
  const deps = setup();
  assert.equal(await runRepo(JOB, deps), 'done');
  assert.deepEqual(calls(deps.callsFile), ['traveller', 'bisect t1', 'bisect t2', 'fix t1', 'fix t2', 'gate t1 1', 'gate t2 1', 'fix t2 handback', 'gate t2 2']);
  assert.equal(deps.ledger.job(JOB.repo)?.status, 'done');
  const outcomes = deps.ledger.entries('outcome:').map(([, v]) => v as { testId: string; status: string; attempts: number; daysOfWarning: number });
  assert.deepEqual(outcomes.map((o) => [o.testId, o.status, o.attempts, o.daysOfWarning]), [['t1', 'fixed', 1, 10], ['t2', 'refused', 2, 10]]);
  assert.deepEqual(deps.ledger.get(`flaky:${JOB.repo}`), ['t3']);

  const finished = events(deps.dir).filter((e) => e.data?.event === 'step.finished').map((e) => e.data.step);
  assert.deepEqual(finished, [...CREW_STEPS]);
  const log = readFileSync(deps.log.humanPath, 'utf8');
  assert.match(log, /\d\d:\d\d traveller acme\/pki\.js: 2 tests fail at 2027-01-01, pass today/);
  assert.match(log, /scout acme\/pki\.js: No scout notes/); // no model: the fallback

  assert.equal(await runRepo(JOB, deps), 'skipped');
  assert.equal(calls(deps.callsFile).length, 9);
});

test('a crew killed mid-workflow resumes from its checkpoint and never re-runs a finished step', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-crash-'));
  const killed = spawnSync(process.execPath, ['--no-warnings', CHILD, dir, 'crash'], { encoding: 'utf8' });
  assert.equal(killed.signal, 'SIGKILL');
  assert.deepEqual(resumePoint(join(dir, 'state')), { repo: JOB.repo, step: 6, of: 7 });

  const resumed = spawnSync(process.execPath, ['--no-warnings', CHILD, dir], { encoding: 'utf8' });
  assert.equal(resumed.stdout.trim(), 'done', resumed.stderr);
  // Only the gate call that was cut off runs again; every finished step and decided bomb is not repeated.
  assert.deepEqual(calls(join(dir, 'calls.txt')), [
    'model scout', 'traveller', 'bisect t1', 'bisect t2', 'model diagnoser', 'fix t1', 'fix t2',
    'gate t1 1', 'gate t2 1', 'fix t2 handback', 'gate t2 2', 'gate t2 2',
  ]);
  const finished = events(dir).filter((e) => e.data?.event === 'step.finished').map((e) => e.data.step);
  assert.deepEqual(finished, [...CREW_STEPS]);
  assert.ok(events(dir).some((e) => e.data?.event === 'resume' && e.data.step === 6));
  assert.equal(resumePoint(join(dir, 'state')), undefined);
});

test('stepNumber counts crew steps from the next node of a checkpoint', () => {
  const at = (next: string[]) => ({ phase: 'after_superstep', completedNodeIds: [], nextNodeIds: next, state: {} });
  assert.equal(stepNumber(at(['scout'])), 1);
  assert.equal(stepNumber(at(['gate'])), 6);
  assert.equal(stepNumber(at(['done'])), CREW_STEPS.length);
  assert.equal(checkpointPath('state', 'a/b'), join('state', 'a_b.checkpoint.json'));
});

test('scoutQueue puts repos with more date-risk signals first and keeps the fleet order on ties', () => {
  const entry = (repo: string) => ({ ...JOB, repo });
  const queue = scoutQueue([entry('a/a'), entry('b/b'), entry('c/c')], { 'c/c': ['x', 'y'], 'b/b': ['z'] }, ['2027-01-01T00:00:05Z']);
  assert.deepEqual(queue.map((j) => [j.repo, j.signals.length]), [['c/c', 2], ['b/b', 1], ['a/a', 0]]);
});

test('reporterOpening uses the Reporter agent and falls back to the code-written opening', async () => {
  const callsFile = join(mkdtempSync(join(tmpdir(), 'tbn-rep-')), 'calls.txt');
  assert.equal(await reporterOpening('1 found', 'Fallback.', { model: fakeModel(callsFile) }), 'notes from reporter');
  assert.equal(await reporterOpening('1 found', 'Fallback.'), 'Fallback.');
});
