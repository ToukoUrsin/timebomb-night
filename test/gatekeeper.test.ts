import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TODAY, type TestResults } from '../src/clock.ts';
import { decide, type GateDecision, type GateInput } from '../src/gatekeeper.ts';

const D1 = '2027-01-01T00:00:05.000Z';
const D2 = '2038-01-19T03:14:10.000Z';
const green: TestResults = { cert: 'pass', math: 'pass', old: 'fail' };
const before = { [TODAY]: green, [D1]: { ...green, cert: 'fail' }, [D2]: { ...green, cert: 'fail' } } as Record<string, TestResults>;
const fixed = { [TODAY]: green, [D1]: green, [D2]: green } as Record<string, TestResults>;
const policyOk = { ok: true, violations: [] };
const dateBump = { ok: false, violations: [{ rule: 'date-bump' as const, file: 'test/cert.js', line: 12, text: '' }] };

const base: GateInput = { before, after: fixed, policy: policyOk, qualityGate: 'OK', attempt: 1 };
const many = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`t${i}`, 'pass' as const]));

const table: Array<[string, Partial<GateInput>, GateDecision]> = [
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
  ['long failure lists are shortened', { before: { [TODAY]: many }, after: { [TODAY]: {} } }, { action: 'retry', reason: `7 test(s) fail at ${TODAY}: t0, t1, t2, t3, t4 and 2 more` }],
];

for (const [name, change, expected] of table) {
  test(`gatekeeper: ${name}`, () => {
    assert.deepEqual(decide({ ...base, ...change }), expected);
  });
}
