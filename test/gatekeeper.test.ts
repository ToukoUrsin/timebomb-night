import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TODAY, type TestResults } from '../src/clock.ts';
import { decide, gateDates, groupProblems, policyProblems, suiteProblems, type GateDecision } from '../src/gatekeeper.ts';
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
  decide({ problems: [...suiteProblems(before, after, fix), ...policyProblems(policy)], qualityGate, attempt });
const many = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`t${i}`, 'pass' as const]));

const table: Array<[string, Partial<Case>, GateDecision]> = [
  ['all green, policy ok, gate OK: merge', {}, { action: 'merge' }],
  ['all green on the second attempt: merge', { attempt: 2 }, { action: 'merge' }],
  ['the bomb still fails: retry', { after: { ...fixed, [D2]: before[D2] } }, { action: 'retry', reason: `1 test(s) fail at ${D2}: cert` }],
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

test('gatekeeper: the group\'s tests must pass even where they failed before the fix', () => {
  const stillOld = { ...fixed, [D1]: { ...green, old: 'fail' as const } };
  assert.deepEqual(suiteProblems(before, stillOld, ['cert', 'old'], [D1]), [`1 test(s) fail at ${D1}: old`]);
});

test('gatekeeper: at a date no run covered, every test that never failed must pass', () => {
  const D0 = '2026-12-31T00:00:00.000Z';
  assert.deepEqual(suiteProblems(before, { [D0]: { cert: 'pass', math: 'fail', old: 'fail' } }, ['cert'], [D0]), [`1 test(s) fail at ${D0}: math`]);
});

test('gatekeeper: the cheap group check needs every test of the group to pass at its date', () => {
  assert.deepEqual(groupProblems({ cert: 'pass', crl: 'fail' }, ['cert', 'crl'], D1), [`1 test(s) fail at ${D1}: crl`]);
  assert.deepEqual(groupProblems({ cert: 'pass' }, ['cert'], D1), []);
  assert.deepEqual(groupProblems(null, ['cert'], D1), [`no results for the group's files at ${D1}`]);
});

test('gatekeeper: full runs go first at today, the group\'s date and the dates with failures, the quiet dates last', () => {
  const D3 = '2028-02-29T00:00:05.000Z';
  const runs = { ...before, [D1]: green, [D3]: green };
  const firstFailing = '2027-12-31T00:00:00.000Z';
  assert.deepEqual(gateDates(runs, firstFailing), { urgent: [TODAY, firstFailing, D2], quiet: [D1, D3] });
  assert.deepEqual(gateDates(before, D1), { urgent: [TODAY, D1, D2], quiet: [] });
});
