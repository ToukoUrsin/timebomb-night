import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TODAY, type TestResults } from '../src/clock.ts';
import { causedByFix, decide, flakyCandidates, groupProblems, speedProblems, policyProblems, suiteCheck, type GateDecision } from '../src/gatekeeper.ts';
import type { PolicyResult } from '../src/policy.ts';

const D1 = '2027-01-01T00:00:05.000Z';
const D2 = '2038-01-19T03:14:10.000Z';
const green: TestResults = { cert: 'pass', math: 'pass', old: 'fail' };
const before = { [TODAY]: green, [D1]: { ...green, cert: 'fail' }, [D2]: { ...green, cert: 'fail' } } as Record<string, TestResults>;
const fixed = { [TODAY]: green, [D1]: green, [D2]: green } as Record<string, TestResults>;
const policyOk = { ok: true, violations: [] };
const dateBump = { ok: false, violations: [{ rule: 'date-bump' as const, file: 'test/cert.js', line: 12, text: '' }] };

interface Case {
  before: Record<string, TestResults>;
  after: Record<string, TestResults>;
  /** The fixed group's tests. */
  fix: string[];
  policy: PolicyResult;
  qualityGate: string | null;
  attempt: number;
}

const base: Case = { before, after: fixed, fix: ['cert'], policy: policyOk, qualityGate: 'OK', attempt: 1 };
const gate = ({ before, after, fix, policy, qualityGate, attempt }: Case) =>
  decide({ problems: [...suiteCheck(before, after, { tests: fix, dates: [TODAY, D1] }).problems, ...policyProblems(policy)], qualityGate, attempt });
const many = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`t${i}`, 'pass' as const]));

const table: Array<[string, Partial<Case>, GateDecision]> = [
  ['all green, policy ok, gate OK: merge', {}, { action: 'merge' }],
  ['all green on the second attempt: merge', { attempt: 2 }, { action: 'merge' }],
  ['the bomb still fails at its date: retry', { after: { ...fixed, [D1]: before[D1] } }, { action: 'retry', reason: `1 test(s) fail at ${D1}: cert` }],
  ['a failure already there at a later date before the fix: merge', { after: { ...fixed, [D2]: before[D2] } }, { action: 'merge' }],
  ['a test that passed today now fails today: refuse on attempt 2', { attempt: 2, after: { ...fixed, [TODAY]: { ...green, math: 'fail' } } }, { action: 'refuse', reason: `1 test(s) fail at ${TODAY}: math` }],
  ['a test vanished: retry', { after: { ...fixed, [D1]: { cert: 'pass', old: 'fail' } } }, { action: 'retry', reason: `1 test(s) fail at ${D1}: math` }],
  ['a date was not run: retry', { after: { [TODAY]: green, [D1]: green } }, { action: 'retry', reason: `no suite run at ${D2}` }],
  ['an old failure still fails: merge', { after: { ...fixed, [D1]: { ...green, old: 'fail' } } }, { action: 'merge' }],
  ['policy violation: retry with rule and line', { policy: dateBump }, { action: 'retry', reason: 'policy date-bump at test/cert.js:12' }],
  ['suite and policy both fail: both reasons', { attempt: 2, policy: dateBump, after: { ...fixed, [D1]: before[D1] } }, { action: 'refuse', reason: `1 test(s) fail at ${D1}: cert; policy date-bump at test/cert.js:12` }],
  ['quality gate ERROR: retry', { qualityGate: 'ERROR' }, { action: 'retry', reason: 'quality gate ERROR' }],
  ['quality gate missing on attempt 2: refuse', { attempt: 2, qualityGate: null }, { action: 'refuse', reason: 'quality gate missing' }],
  ['a red suite is reported, not the gate', { qualityGate: 'ERROR', policy: dateBump }, { action: 'retry', reason: 'policy date-bump at test/cert.js:12' }],
  ['long failure lists are shortened', { before: { [TODAY]: many }, after: { [TODAY]: {} }, fix: [] }, { action: 'retry', reason: `7 test(s) fail at ${TODAY}: t0, t1, t2, t3, t4 and 2 more` }],
];

for (const [name, change, expected] of table) {
  test(`gatekeeper: ${name}`, () => {
    assert.deepEqual(gate({ ...base, ...change }), expected);
  });
}

test('gatekeeper: the group\'s tests must pass at its own dates even where they failed before the fix', () => {
  const stillOld = { ...fixed, [D1]: { ...green, old: 'fail' as const } };
  assert.deepEqual(suiteCheck(before, stillOld, { tests: ['cert', 'old'], dates: [D1] }, [D1]).problems, [`1 test(s) fail at ${D1}: old`]);
});

test('gatekeeper: at a date no run covered, every test that never failed must pass', () => {
  const D0 = '2026-12-31T00:00:00.000Z';
  const check = suiteCheck(before, { [D0]: { cert: 'pass', math: 'fail', old: 'fail' } }, { tests: ['cert'], dates: [D0] }, [D0]);
  assert.deepEqual(check.problems, [`1 test(s) fail at ${D0}: math`]);
});

test('gatekeeper: only new failures block; failures already there at that date are listed as already failing', () => {
  // PKI.js: at 2038 a speed test failed before the fix too; the fix breaks nothing that passed there.
  const speed = { ...before, [D2]: { ...green, cert: 'fail' as const, speed: 'fail' as const } };
  const after = { ...fixed, [D2]: { ...green, speed: 'fail' as const } };
  const check = suiteCheck(speed, after, { tests: ['cert'], dates: [TODAY, D1] });
  assert.deepEqual(check.problems, []);
  assert.deepEqual(check.notes, [TODAY, D1].map((d) => `1 test(s) already failing before the fix at ${d}: old`).concat(`2 test(s) already failing before the fix at ${D2}: old, speed`));
  const broken = suiteCheck(speed, { ...after, [D2]: { ...green, math: 'fail', speed: 'fail' } }, { tests: ['cert'], dates: [TODAY, D1] });
  assert.deepEqual(broken.problems, [`1 test(s) fail at ${D2}: math`]);
  assert.deepEqual(broken.broken, ['math']);
});

test('gatekeeper: the flaky guard runs again only new failures outside the group and the fix\'s files; they block only when the fix causes them', () => {
  // PKI.js: the fix changed src/BasicOCSPResponse.ts; a speed test in src/PFX.example.spec.ts failed once after it.
  const speed = 'src/PFX.example.spec.ts::Speed test';
  const own = 'src/Cert.spec.ts::cert valid';
  const changed = 'test/helper.spec.ts::uses the helper';
  assert.deepEqual(flakyCandidates([speed, own, changed], [own], ['src/BasicOCSPResponse.ts', 'test/helper.spec.ts']), [speed]);
  assert.equal(causedByFix(speed, { [speed]: 'fail' }, { [speed]: 'pass' }), true);
  assert.equal(causedByFix(speed, null, { [speed]: 'pass' }), true, 'no result with the fix counts as failing');
  assert.equal(causedByFix(speed, { [speed]: 'pass' }, { [speed]: 'pass' }), false, 'passes again with the fix: flaky');
  assert.equal(causedByFix(speed, { [speed]: 'fail' }, { [speed]: 'fail' }), false, 'fails without the fix too: not caused by it');
  assert.equal(causedByFix(speed, { [speed]: 'fail' }, null), false);
});

test('gatekeeper: a suite-level group is unknown where the suite already failed, and must pass at its dates and where it passed', () => {
  // croner: "npm test" failed at 2038 before the fix and still does.
  const suite = { [TODAY]: { 'npm test': 'pass' as const }, [D1]: { 'npm test': 'fail' as const }, [D2]: { 'npm test': 'fail' as const } };
  const group = { tests: ['npm test'], dates: [TODAY, D1], suiteLevel: true };
  const after = { [TODAY]: { 'npm test': 'pass' as const }, [D1]: { 'npm test': 'pass' as const }, [D2]: { 'npm test': 'fail' as const } };
  assert.deepEqual(suiteCheck(suite, after, group), { problems: [], notes: [`unknown at ${D2}: the suite already failed there before the fix`], broken: [] });
  assert.deepEqual(suiteCheck(suite, { ...after, [D1]: { 'npm test': 'fail' } }, group).problems, [`1 test(s) fail at ${D1}: npm test`]);
  assert.deepEqual(suiteCheck(suite, { ...after, [TODAY]: { 'npm test': 'fail' } }, group).problems, [`1 test(s) fail at ${TODAY}: npm test`]);
});

test('gatekeeper: the cheap group check needs every test of the group to pass at its date', () => {
  assert.deepEqual(groupProblems({ cert: 'pass', crl: 'fail' }, ['cert', 'crl'], D1), [`1 test(s) fail at ${D1}: crl`]);
  assert.deepEqual(groupProblems({ cert: 'pass' }, ['cert'], D1), []);
  assert.deepEqual(groupProblems(null, ['cert'], D1), [`no results for the group's files at ${D1}`]);
});

test('gatekeeper: a source fix may make the group\'s tests up to twice as slow or 5 s slower, whichever allows more', () => {
  assert.deepEqual(speedProblems(10_000, 20_000), []);
  assert.deepEqual(speedProblems(10_000, 21_000), ["the group's tests take 21s at today with the fix, 10s before it (more than 2x and 5s slower)"]);
  assert.deepEqual(speedProblems(1_000, 6_000), [], 'a second of noise or a cold run is within the 5 s slack');
  assert.equal(speedProblems(1_000, 6_100).length, 1);
});

test('gatekeeper: a fix of test files only may make them up to three times as slow or 30 s slower', () => {
  // PKI.js: regenerated test certificates cost key generation time: 1 s before, 13 s after.
  assert.deepEqual(speedProblems(1_000, 13_000, true), []);
  assert.deepEqual(speedProblems(1_000, 31_000, true), []);
  assert.deepEqual(speedProblems(20_000, 60_000, true), []);
  assert.deepEqual(speedProblems(20_000, 61_000, true), ["the group's tests take 1m 1s at today with the fix, 20s before it (more than 3x and 30s slower)"]);
  assert.equal(speedProblems(1_000, 13_000).length, 1, 'a source fix keeps the tighter limit');
});
