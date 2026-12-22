import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../src/ledger.ts';
import { readFindings, solveLoop, solveTask, solvedIssues, solvedVerdict, type RoundResult, type SonarFindings } from '../src/solve.ts';
import { unitsOnce } from '../src/units.ts';

const UNUSED = { rule: 'javascript:S1481', severity: 'MINOR', file: 'src/a.js', line: 3, message: 'Remove the unused local variable' };
const COMMENTED = { rule: 'javascript:S125', file: 'src/a.js', message: 'Remove this commented out code' };
const failing = (issues = [UNUSED, COMMENTED]): SonarFindings => ({ gate: 'ERROR', conditions: ['new_violations GT 0 (actual 2)'], issues });
const PASSED: SonarFindings = { gate: 'OK', conditions: [], issues: [] };

function setup() {
  const ledger = new Ledger({ dir: join(mkdtempSync(join(tmpdir(), 'tbn-solve-')), 'state') });
  return { ledger, logged: [] as string[] };
}

/** A loop over the given rounds' results; `calls` counts the rounds that really ran. */
function loop(ledger: Ledger, logged: string[], results: RoundResult[], findings = failing()) {
  const calls: number[] = [];
  const run = () => solveLoop({
    once: unitsOnce(ledger),
    repo: 'acme/pki.js',
    group: 'cert > is valid',
    commit: 'diffhash',
    findings,
    work: async (round) => {
      calls.push(round);
      const result = results[round - 1];
      if (!result) throw new Error(`stopped during round ${round}`);
      return result;
    },
    log: (line) => logged.push(line),
  });
  return { run, calls };
}

test('readFindings keeps the failed conditions and the new issues, with the file path out of the component', async () => {
  const sonar = {
    qualityGateStatus: async () => ({ status: 'ERROR', conditions: [{ status: 'ERROR', metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', actualValue: '41.2' }, { status: 'OK', metricKey: 'x' }] }),
    searchIssues: async () => [{ key: 'k', rule: UNUSED.rule, severity: 'MINOR', component: 'us_pki.js:src/a.js', line: 3, message: UNUSED.message }],
  };
  assert.deepEqual(await readFindings(sonar, 'us_pki.js', '4'), { gate: 'ERROR', conditions: ['new_coverage LT 80 (actual 41.2)'], issues: [UNUSED] });
});

test('a gate fixed in the second round merges, and the issues Tirion fixed are listed', async () => {
  const { ledger, logged } = setup();
  const { run, calls } = loop(ledger, logged, [
    { commit: 'c1', diff: 'd1', after: failing([COMMENTED]) },
    { commit: 'c2', diff: 'd2', after: PASSED },
  ]);
  const solved = await run();
  assert.deepEqual(calls, [1, 2]);
  assert.deepEqual(solvedVerdict(solved), { action: 'merge' });
  assert.deepEqual(solvedIssues(solved.rounds), [UNUSED, COMMENTED]);
  assert.equal(logged.length, 2);
  assert.match(logged[0], /^SonarQube round 1: gate failed \(ERROR\), 2 issue\(s\)/);
});

test('a gate still failing after the last round is refused with what remains; a round stopped by a local check refuses for it', async () => {
  const { ledger, logged } = setup();
  const still = await loop(ledger, logged, [
    { commit: 'c1', diff: 'd1', after: failing() },
    { commit: 'c2', diff: 'd2', after: failing([COMMENTED]) },
  ]).run();
  assert.equal(still.rounds.length, 2);
  const verdict = solvedVerdict(still);
  assert.equal(verdict.action, 'refuse');
  assert.match(verdict.action === 'refuse' ? verdict.reason : '', /^quality gate ERROR after 2 SonarQube round\(s\): failed condition new_violations GT 0 \(actual 2\); javascript:S125 src\/a\.js Remove this commented out code$/);

  const stopped = await loop(setup().ledger, [], [{ problems: ['policy sonar-suppression at src/a.js:3'], rule: 'b policy sonar-suppression' }]).run();
  assert.equal(stopped.rounds.length, 1);
  assert.deepEqual(solvedVerdict(stopped), { action: 'refuse', rule: 'b policy sonar-suppression', reason: 'policy sonar-suppression at src/a.js:3' });
});

test('no round runs when the first analysis passed with no new issues', async () => {
  const { ledger, logged } = setup();
  const { run, calls } = loop(ledger, logged, [], PASSED);
  assert.deepEqual(await run(), { rounds: [], findings: PASSED });
  assert.deepEqual(calls, []);
});

test('a resume after a stop mid-loop reads the finished round back and runs only the next one', async () => {
  const { ledger, logged } = setup();
  const results: RoundResult[] = [{ commit: 'c1', diff: 'd1', after: failing([COMMENTED]) }, { commit: 'c2', diff: 'd2', after: PASSED }];
  // The first process finished round 1 and stopped during round 2.
  const first = loop(ledger, logged, [results[0]]);
  await assert.rejects(first.run(), /stopped during round 2/);
  assert.deepEqual(first.calls, [1, 2]);

  const resumed = loop(ledger, logged, results);
  const solved = await resumed.run();
  assert.deepEqual(resumed.calls, [2]);
  assert.deepEqual(solved.rounds.map((r) => r.commit), ['c1', 'c2']);
  assert.deepEqual(solvedVerdict(solved), { action: 'merge' });
});

test('the round task lists every condition and issue and forbids suppressing rules', () => {
  const task = solveTask('acme/pki.js', failing(), 'POLICY');
  assert.match(task, /- failed condition: new_violations GT 0 \(actual 2\)/);
  assert.match(task, /- javascript:S1481 \(MINOR\) src\/a\.js:3 Remove the unused local variable/);
  assert.match(task, /no NOSONAR/);
  assert.ok(task.endsWith('POLICY'));
});
