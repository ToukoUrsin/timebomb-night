import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import {
  CREW_STEPS,
  baselineOf,
  checkpointPath,
  nightPath,
  regate,
  regateSummary,
  reporterOpening,
  resumePoint,
  runRepo,
  scoutQueue,
  stepNumber,
  stepTimeoutMs,
  withFallback,
  type CrewDeps,
} from '../src/crew.ts';
import { CLOCK_SENSITIVE } from '../src/bisect.ts';
import { DISMISS_REASON } from '../src/clock.ts';
import { Ledger } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import { collectReport, renderMarkdown, repeats } from '../src/report.ts';
import { ALREADY_FAILING, JOB, calls, fakeModel, fakeTools } from './fixtures/fake-crew.ts';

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

/** A regate with nothing to re-open. */
const NOTHING = { reopened: 0, decided: [], undecided: [], dismissed: [] };

/** The dismissal of test/b.js as clock-sensitive: its first failing date is tomorrow and it failed again there. */
const CLOCK_SENSITIVE_B = { file: 'test/b.js', date: '2026-12-23T00:00:00.000Z', testIds: ['test/b.js::t2'], nodeCommand: 'node cmd', faketimeCommand: 'faketime cmd', reason: CLOCK_SENSITIVE };

/** The fake's three groups, one bisect each, in nearest-first order. */
const BISECTS = ['bisect test/a.js', 'bisect test/b.js', 'bisect test/c.js'];

test('runRepo runs every crew step once, records each bomb outcome and skips a finished repo', async () => {
  const deps = setup();
  assert.equal(await runRepo(JOB, deps), 'done');
  assert.deepEqual(calls(deps.callsFile), ['traveller', ...BISECTS, 'fix test/a.js', 'fix test/b.js', 'gate test/a.js 1', 'gate test/b.js 1', 'fix test/b.js handback', 'gate test/b.js 2']);
  assert.equal(deps.ledger.job(JOB.repo)?.status, 'done');
  const outcomes = deps.ledger.entries('outcome:').map(([, v]) => v as { group: string; status: string; attempts: number; daysOfWarning: number });
  assert.deepEqual(outcomes.map((o) => [o.group, o.status, o.attempts, o.daysOfWarning]), [['test/a.js@2027-01-01', 'fixed', 1, 10], ['test/b.js@2027-01-01', 'refused', 2, 10]]);
  // Nearest first; the third group is past MAX_FIXES_PER_REPO (2): found, not fixed tonight.
  const found = deps.ledger.get(`found:${JOB.repo}`) as Array<{ group: string; testIds: string[]; tonight: boolean }>;
  assert.deepEqual(found.map((g) => [g.group, g.testIds, g.tonight]), [
    ['test/a.js@2027-01-01', ['test/a.js::t1'], true],
    ['test/b.js@2027-01-01', ['test/b.js::t2'], true],
    ['test/c.js@2038-01-19', ['test/c.js::t4'], false],
  ]);
  assert.deepEqual(deps.ledger.get(`flaky:${JOB.repo}`), ['t3']);

  const finished = events(deps.dir).filter((e) => e.data?.event === 'step.finished').map((e) => e.data.step);
  assert.deepEqual(finished, [...CREW_STEPS]);
  const log = readFileSync(deps.log.humanPath, 'utf8');
  assert.match(log, /\d\d:\d\d traveller acme\/pki\.js: 2 tests fail at 2027-01-01, pass today/);
  assert.match(log, /scout acme\/pki\.js: No scout notes/); // no model: the fallback

  assert.equal(await runRepo(JOB, deps), 'skipped');
  assert.equal(calls(deps.callsFile).length, 10);
});

test('regate re-opens only the refusals of rule a, gates the saved fix again without Tirion and logs it', async () => {
  const deps = { ...setup(), stateDir: undefined };
  deps.tools = fakeTools(deps.callsFile, { suiteRefusal: true });
  assert.equal(await runRepo(JOB, deps), 'done');
  const night = calls(deps.callsFile).length;
  assert.deepEqual(await regate(deps, { repo: 'other/repo' }), NOTHING);

  const result = await regate(deps);
  assert.equal(result.reopened, 1);
  assert.deepEqual(result.decided.map((o) => [o.group, o.status, o.attempts, o.alreadyFailing]), [['test/b.js@2027-01-01', 'fixed', 2, [ALREADY_FAILING]]]);
  assert.deepEqual(calls(deps.callsFile).slice(night), ['regate test/b.js 2']); // no fix: Tirion is not run again
  const outcome = deps.ledger.get(`outcome:${JOB.repo}:test/b.js@2027-01-01`) as { status: string };
  assert.equal(outcome.status, 'fixed');
  const reopened = events(deps.dir).filter((e) => e.data?.event === 'regate.reopened');
  assert.equal(reopened.length, 1);
  assert.match(reopened[0].message, /re-opened test\/b\.js@2027-01-01, refused by rule a suite at attempt 2/);
  // The new decision is not a repeat: a second regate finds nothing left to re-open.
  assert.deepEqual(await regate(deps), NOTHING);
  assert.deepEqual(repeats(events(deps.dir)), []);
});

test('regate rebuilds a night whose files are gone and runs Tirion again when there is no saved diff', async () => {
  const deps = { ...setup(), stateDir: undefined };
  deps.tools = fakeTools(deps.callsFile, { suiteRefusal: true });
  assert.equal(await runRepo(JOB, deps), 'done');
  rmSync(nightPath(deps.ledger.dir, JOB.repo), { force: true });
  rmSync(checkpointPath(deps.ledger.dir, JOB.repo), { force: true });
  const night = calls(deps.callsFile).length;
  deps.tools = { ...fakeTools(deps.callsFile, { suiteRefusal: true }), regate: async () => undefined };
  const result = await regate(deps, { jobs: [JOB] });
  assert.deepEqual(calls(deps.callsFile).slice(night), ['traveller', 'fix test/b.js handback', 'gate test/b.js 2']);
  assert.deepEqual([result.reopened, result.decided.map((o) => [o.status, o.regated]), result.undecided], [1, [['refused', true]], []]);
  assert.match(regateSummary(result), /^1 re-opened, 1 decided again, 0 fixed, 1 refused, 0 dismissed, 0 undecided: acme\/pki\.js test\/b\.js@2027-01-01: refused \(1 test\(s\) fail/);
  assert.deepEqual(await regate(deps), NOTHING, 'a regated refusal is not re-opened again');
});

test('a re-opened group the regate cannot decide stays re-opened, with its reason, until a later regate decides it', async () => {
  const deps = { ...setup(), stateDir: undefined };
  deps.tools = fakeTools(deps.callsFile, { suiteRefusal: true });
  assert.equal(await runRepo(JOB, deps), 'done');
  deps.tools = { ...fakeTools(deps.callsFile, { suiteRefusal: true }), regate: async () => Promise.reject(new Error('disk on fire')) };
  const failed = await regate(deps);
  assert.deepEqual(failed.undecided, [{ repo: JOB.repo, group: 'test/b.js@2027-01-01', reason: 'the gate could not finish: disk on fire' }]);
  assert.match(regateSummary(failed), /0 decided again, 0 fixed, 0 refused, 0 dismissed, 1 undecided: acme\/pki\.js test\/b\.js@2027-01-01: undecided \(the gate could not finish: disk on fire\)$/);
  deps.tools = fakeTools(deps.callsFile, { suiteRefusal: true });
  const again = await regate(deps);
  assert.deepEqual(again.decided.map((o) => [o.group, o.status]), [['test/b.js@2027-01-01', 'fixed']]);
  assert.deepEqual(await regate(deps), NOTHING);
});

test('the regate summary lists every group with its outcome, long reasons cut to their first line', () => {
  const decided = [{ repo: 'a/a', group: 'g1', status: 'fixed' }, { repo: 'b/b', group: 'g2', status: 'refused', reason: `${'x'.repeat(200)}\nmore` }] as never[];
  const summary = regateSummary({ reopened: 4, decided, dismissed: [{ repo: 'c/c', group: 'g3', dismissed: CLOCK_SENSITIVE }], undecided: [{ repo: 'd/d', group: 'g4', reason: 'no disk' }] });
  assert.equal(summary, `4 re-opened, 2 decided again, 1 fixed, 1 refused, 1 dismissed, 1 undecided: a/a g1: fixed; b/b g2: refused (${'x'.repeat(119)}…); c/c g3: dismissed (${CLOCK_SENSITIVE}); d/d g4: undecided (no disk)`);
  assert.equal(regateSummary(NOTHING), '0 re-opened, 0 decided again, 0 fixed, 0 refused, 0 dismissed, 0 undecided');
});

test('a saved diff that fails the gate again gets one new Tirion attempt in a fresh worktree, gated and stored as a new attempt', async () => {
  const deps = { ...setup(), stateDir: undefined };
  deps.tools = fakeTools(deps.callsFile, { suiteRefusal: true });
  assert.equal(await runRepo(JOB, deps), 'done');
  const night = calls(deps.callsFile).length;
  const base = fakeTools(deps.callsFile, { suiteRefusal: true });
  const refusal = { action: 'refuse' as const, rule: 'a suite', reason: '1 test(s) fail at 2027-01-01: test/b.js::t2' };
  const fixes: unknown[] = [];
  deps.tools = {
    ...base,
    regate: async (job, group, before, attempt) => (await base.regate(job, group, before, attempt), refusal),
    fix: async (job, group, diagnosis, handBack, attempt, fresh) => (fixes.push([handBack, attempt, fresh]), base.fix(job, group, diagnosis, handBack, attempt)),
  };
  const result = await regate(deps);
  assert.deepEqual(calls(deps.callsFile).slice(night), ['regate test/b.js 2', 'fix test/b.js handback', 'gate test/b.js 3']);
  assert.deepEqual(fixes, [[refusal.reason, 3, true]], 'the saved diff\'s failure is handed back, in a fresh worktree');
  assert.deepEqual(result.decided.map((o) => [o.status, o.attempts]), [['refused', 3]], 'refused only after the new attempt');
  assert.equal(deps.ledger.get(`fixer:${JOB.repo}:test/b.js@2027-01-01:3`), 'edited src/cert.js');
  assert.equal((deps.ledger.get(`verdict:${JOB.repo}:test/b.js@2027-01-01:3`) as { action: string }).action, 'refuse');
  assert.match(events(deps.dir).find((e) => e.data?.event === 'regate.refix')?.message ?? '', /saved Tirion diff failed the gate again \(1 test\(s\) fail at 2027-01-01[^)]*\): Tirion makes attempt 3/);
  assert.deepEqual(await regate(deps), NOTHING);
});

test('a group the bisect finds clock-sensitive is dismissed in the night: never fixed nor gated', async () => {
  const deps = setup();
  const base = fakeTools(deps.callsFile);
  deps.tools = { ...base, bisect: async (job, group) => (group.file === 'test/b.js' ? { firstFailingDate: CLOCK_SENSITIVE_B.date, clockSensitive: CLOCK_SENSITIVE_B } : base.bisect(job, group)) };
  assert.equal(await runRepo(JOB, deps), 'done');
  assert.deepEqual(calls(deps.callsFile).filter((c) => c.includes('test/b.js')), []);
  assert.equal(deps.ledger.get(`outcome:${JOB.repo}:test/b.js@2027-01-01`), undefined);
  assert.ok(!(deps.ledger.get(`found:${JOB.repo}`) as Array<{ group: string }>).some((g) => g.group === 'test/b.js@2027-01-01'));
  assert.deepEqual(deps.ledger.get(`dismissed:${JOB.repo}`), [{ repo: JOB.repo, ...CLOCK_SENSITIVE_B }]);
});

test('regate dismisses a group whose re-bisect finds it failing at any date after today: not fixed nor gated, its refusal dropped', async () => {
  const deps = { ...setup(), stateDir: undefined };
  deps.tools = fakeTools(deps.callsFile, { suiteRefusal: true });
  assert.equal(await runRepo(JOB, deps), 'done');
  const night = calls(deps.callsFile).length;
  deps.tools = {
    ...fakeTools(deps.callsFile, { suiteRefusal: true }),
    probedWithoutResults: async () => true,
    bisect: async () => ({ firstFailingDate: CLOCK_SENSITIVE_B.date, clockSensitive: CLOCK_SENSITIVE_B }),
  };
  const result = await regate(deps);
  assert.deepEqual([result.decided, result.undecided, result.dismissed], [[], [], [{ repo: JOB.repo, group: 'test/b.js@2027-01-01', dismissed: CLOCK_SENSITIVE }]]);
  assert.deepEqual(calls(deps.callsFile).slice(night), [], 'no regate, fix or gate');
  for (const key of ['outcome', 'reopened']) assert.equal(deps.ledger.get(`${key}:${JOB.repo}:test/b.js@2027-01-01`), undefined);
  for (const attempt of [1, 2]) assert.equal(deps.ledger.get(`fixer:${JOB.repo}:test/b.js@2027-01-01:${attempt}`), undefined);
  assert.ok(!(deps.ledger.get(`found:${JOB.repo}`) as Array<{ group: string }>).some((g) => g.group === 'test/b.js@2027-01-01'));
  assert.match(regateSummary(result), /1 dismissed, 0 undecided: acme\/pki\.js test\/b\.js@2027-01-01: dismissed \(clock-sensitive: fails at any date after today, not a dated bomb\)$/);

  const report = collectReport(deps.ledger, events(deps.dir));
  assert.deepEqual([report.refused, report.dismissed], [[], [{ repo: JOB.repo, ...CLOCK_SENSITIVE_B }]]);
  assert.ok(renderMarkdown(report, 'opening').includes(`| acme/pki.js | test/b.js | 2026-12-23 | 1 | ${CLOCK_SENSITIVE} |`));
  assert.deepEqual(await regate(deps), NOTHING);
});

test('the gate baseline leaves out flaky tests', () => {
  const before = { today: { t1: 'pass', t3: 'fail' }, '2027-01-01': { t1: 'fail', t3: 'pass' } } as const;
  assert.deepEqual(baselineOf({ before, flaky: ['t3'] }), { today: { t1: 'pass' }, '2027-01-01': { t1: 'fail' } });
});

test('regate bisects a group dated by probes without results again before gating it, and keeps the new date', async () => {
  const deps = { ...setup(), stateDir: undefined };
  deps.tools = fakeTools(deps.callsFile, { suiteRefusal: true });
  assert.equal(await runRepo(JOB, deps), 'done');
  const kept = { firstFailingDate: '2027-01-01T00:00:05.000Z', notNarrowed: 'first failing date not narrowed (no results)' };
  const bisected: string[] = [];
  deps.tools = {
    ...fakeTools(deps.callsFile, { suiteRefusal: true }),
    probedWithoutResults: async (_job, group) => !group.notNarrowed,
    bisect: async (_job, group) => (bisected.push(group.id), kept),
  };
  const result = await regate(deps);
  assert.deepEqual(bisected, ['test/b.js@2027-01-01']);
  assert.equal(result.decided[0].daysOfWarning, 11, 'the gate saw the moved date (10 days of warning before)');
  type Found = { group: string; firstFailingDate: string; notNarrowed?: string };
  const b = (deps.ledger.get(`found:${JOB.repo}`) as Found[]).find((g) => g.group === 'test/b.js@2027-01-01');
  assert.deepEqual([b?.firstFailingDate, b?.notNarrowed], [kept.firstFailingDate, kept.notNarrowed]);
  assert.equal((deps.ledger.get(`bisect:${JOB.repo}:test/b.js@2027-01-01`) as Found).firstFailingDate, kept.firstFailingDate);
  assert.equal(events(deps.dir).filter((e) => e.data?.event === 'regate.rebisected').length, 1);
});

test('regate first checks earlier Node-offset groups under libfaketime: a dismissed refusal drops out, a confirmed group moves to its libfaketime date', async () => {
  const deps = { ...setup(), stateDir: undefined };
  deps.tools = fakeTools(deps.callsFile, { suiteRefusal: true });
  assert.equal(await runRepo(JOB, deps), 'done');
  type Found = { group: string; firstFailingDate: string; daysOfWarning: number; confirmedBy?: string; reproduce?: string; unconfirmed?: string };
  const [a, , c] = deps.ledger.get(`found:${JOB.repo}`) as Found[];
  const reproduce = "FAKETIME='@2027-01-02 00:00:05' npx mocha 'test/a.js'";
  const dismissed = { file: 'test/b.js', date: '2027-01-01T00:00:05.000Z', testIds: ['test/b.js::t2'], nodeCommand: 'node offset cmd', faketimeCommand: 'faketime cmd', reason: DISMISS_REASON };
  deps.tools = fakeTools(deps.callsFile, {
    suiteRefusal: true,
    confirmations: {
      'test/a.js': { confirmedBy: 'libfaketime', reproduce, firstFailingDate: '2027-01-02T00:00:05.000Z' },
      'test/b.js': { dismissed },
      'test/c.js': { unconfirmed: 'not checked under libfaketime: /x.so does not exist' },
    },
  });
  const night = calls(deps.callsFile).length;
  assert.deepEqual(await regate(deps), NOTHING);
  assert.deepEqual(calls(deps.callsFile).slice(night), ['confirm test/a.js', 'confirm test/b.js', 'confirm test/c.js']);

  const found = deps.ledger.get(`found:${JOB.repo}`) as Found[];
  // test/a.js passed under libfaketime on its Node-offset first failing day: it moves to the first day that fails there.
  const moved = Math.round((Date.parse('2027-01-02T00:00:05.000Z') - Date.parse(a.firstFailingDate)) / 86_400_000);
  assert.ok(moved > 0);
  assert.deepEqual(found.map((g) => [g.group, g.firstFailingDate, g.daysOfWarning, g.confirmedBy, g.reproduce]), [
    ['test/a.js@2027-01-01', '2027-01-02T00:00:05.000Z', a.daysOfWarning + moved, 'libfaketime', reproduce],
    ['test/c.js@2038-01-19', c.firstFailingDate, c.daysOfWarning, undefined, undefined],
  ]);
  assert.match(found[1].unconfirmed ?? '', /does not exist/);
  assert.equal(deps.ledger.get(`outcome:${JOB.repo}:test/b.js@2027-01-01`), undefined, 'the dismissed refusal is gone');
  assert.equal(deps.ledger.get(`verdict:${JOB.repo}:test/b.js@2027-01-01:1`), undefined);
  assert.deepEqual(deps.ledger.get(`dismissed:${JOB.repo}`), [{ repo: JOB.repo, ...dismissed }]);

  const report = collectReport(deps.ledger, events(deps.dir));
  assert.deepEqual(report.refused, []);
  assert.deepEqual(report.dismissed, [{ repo: JOB.repo, ...dismissed }]);
  const markdown = renderMarkdown(report, 'opening');
  assert.match(markdown, /## Dismissed: not dated time bombs \(1\)/);
  assert.match(markdown, /\| acme\/pki\.js \| test\/b\.js \| 2027-01-01 \| 1 \| failed only under the Node Date offset; passed under libfaketime \|\n/);
  assert.match(markdown, /- acme\/pki\.js test\/b\.js, 2027-01-01\n {2}- Node offset: `node offset cmd`\n {2}- libfaketime: `faketime cmd`/);
  assert.ok(markdown.includes(`| libfaketime: \`${reproduce}\` |`));
  assert.match(markdown, /unconfirmed \(not checked under libfaketime: \/x\.so does not exist\)/);

  // Every group is checked now: a second regate checks nothing again.
  const after = calls(deps.callsFile).length;
  await regate(deps);
  assert.equal(calls(deps.callsFile).length, after);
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
    'model scout', 'traveller', ...BISECTS, 'model diagnoser', 'fix test/a.js', 'fix test/b.js',
    'gate test/a.js 1', 'gate test/b.js 1', 'fix test/b.js handback', 'gate test/b.js 2', 'gate test/b.js 2',
  ]);
  const finished = events(dir).filter((e) => e.data?.event === 'step.finished').map((e) => e.data.step);
  assert.deepEqual(finished, [...CREW_STEPS]);
  assert.ok(events(dir).some((e) => e.data?.event === 'resume' && e.data.step === 6));
  assert.equal(resumePoint(join(dir, 'state')), undefined);
});

test('a crew killed inside a tool step releases the dead claim on restart and runs that step again exactly once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-claim-'));
  const killed = spawnSync(process.execPath, ['--no-warnings', CHILD, dir, 'crash-traveller'], { encoding: 'utf8' });
  assert.equal(killed.signal, 'SIGKILL');
  const journal = readFileSync(join(dir, 'state', 'acme_pki.js.journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(journal.some((r) => r.status === 'started' && r.metadata?.journalClaimId), 'the traveller left a started record with its claim');
  assert.deepEqual(calls(join(dir, 'calls.txt')), ['model scout']);

  const started = Date.now();
  const resumed = spawnSync(process.execPath, ['--no-warnings', CHILD, dir], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(resumed.stdout.trim(), 'done', resumed.stderr);
  assert.ok(Date.now() - started < 15_000, 'the resume does not wait on the dead claim');
  // The scout finished before the crash and is not asked again; the traveller runs once, then everything else once.
  assert.deepEqual(calls(join(dir, 'calls.txt')), [
    'model scout', 'traveller', ...BISECTS, 'model diagnoser', 'fix test/a.js', 'fix test/b.js',
    'gate test/a.js 1', 'gate test/b.js 1', 'fix test/b.js handback', 'gate test/b.js 2',
  ]);
  assert.ok(events(dir).some((e) => e.data?.event === 'claims.released' && e.data.released === 1));
});

test('the Scout keeps the fleet order without calling the model when a repo has no SonarQube signals', async () => {
  const deps = setup();
  deps.model = fakeModel(deps.callsFile);
  assert.equal(await runRepo({ ...JOB, signals: [] }, deps), 'done');
  assert.ok(!calls(deps.callsFile).includes('model scout'));
  assert.ok(calls(deps.callsFile).includes('model diagnoser'));
  assert.match(readFileSync(deps.log.humanPath, 'utf8'), /scout acme\/pki\.js: no SonarQube date\/time issues yet, keeping fleet order/);
});

test('a step that outlives the step timeout is stopped, logged, and its repo marked failed', async () => {
  const deps = setup();
  // A slow step holds a handle (like a running suite), far longer than the 50 ms limit.
  deps.tools.traveller = () => new Promise<never>(() => setTimeout(() => undefined, 2_000));
  deps.stepTimeoutMs = 50;
  assert.equal(await runRepo(JOB, deps), 'failed');
  assert.equal(deps.ledger.job(JOB.repo)?.status, 'failed');
  assert.ok(events(deps.dir).some((e) => e.role === 'traveller' && e.data?.event === 'timeout'));
  assert.equal(stepTimeoutMs({}), 120 * 60_000);
  assert.equal(stepTimeoutMs({ STEP_TIMEOUT_MIN: '2' }), 120_000);
  assert.equal(stepTimeoutMs({ STEP_TIMEOUT_MIN: 'x' }), 120 * 60_000);
});

test('a tool step that fails with an error marks the repo failed, never done with no time bombs', async () => {
  for (const step of ['traveller', 'bisect'] as const) {
    const deps = setup();
    deps.tools[step] = async () => Promise.reject(new Error('unexpected output: network down'));
    assert.equal(await runRepo(JOB, deps), 'failed');
    assert.equal(deps.ledger.job(JOB.repo)?.status, 'failed');
    assert.ok(!deps.ledger.has(`found:${JOB.repo}`), 'no "found nothing" is recorded');
    assert.ok(events(deps.dir).some((e) => e.data?.event === 'step.failed' && e.data.step === step && /network down/.test(e.data.error)));
    assert.deepEqual(collectReport(deps.ledger, events(deps.dir)).repos.failed, [JOB.repo]);
    assert.ok(!calls(deps.callsFile).some((c) => c.startsWith('fix')), 'nothing after the failed step runs');
  }
});

test('a suite that does not run here is recorded with its reason, skipped, and shown in the report', async () => {
  const deps = setup();
  const reason = 'no test passes today (0 passed, 21 failed): login failed';
  deps.tools.traveller = async () => ({ bombs: [], flaky: [], brokenDates: [], before: {}, summary: 'x', cannotRun: reason });
  assert.equal(await runRepo(JOB, deps), 'cannot-run');
  assert.deepEqual([deps.ledger.job(JOB.repo)?.status, deps.ledger.job(JOB.repo)?.detail], ['cannot-run', { reason }]);
  assert.ok(!calls(deps.callsFile).some((c) => c.startsWith('bisect')));
  assert.equal(await runRepo(JOB, deps), 'skipped');
  const data = collectReport(deps.ledger, events(deps.dir));
  assert.deepEqual([data.repos.cannotRun, data.repos.failed], [[{ repo: JOB.repo, reason }], []]);
  assert.match(renderMarkdown(data, ''), /Suites that do not run here \(skipped, no dates compared\): acme\/pki\.js \(no test passes today/);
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
  const ranBefore = (repo: string) => repo === 'a/a';
  const ordered = scoutQueue([entry('a/a'), entry('b/b'), entry('c/c')], { 'c/c': ['x', 'y'], 'b/b': ['z'] }, [], ranBefore);
  assert.deepEqual(ordered.map((j) => j.repo), ['a/a', 'c/c', 'b/b'], 'a repo whose suite ran before goes first');
});

test('reporterOpening uses the Reporter agent and falls back to the code-written opening', async () => {
  const callsFile = join(mkdtempSync(join(tmpdir(), 'tbn-rep-')), 'calls.txt');
  assert.equal(await reporterOpening('1 found', 'Fallback.', { model: fakeModel(callsFile) }), 'notes from reporter');
  assert.equal(await reporterOpening('1 found', 'Fallback.'), 'Fallback.');
});
