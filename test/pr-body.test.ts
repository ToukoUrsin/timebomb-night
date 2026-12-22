import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TODAY } from '../src/clock.ts';
import { firstLine, prBody, type PrBodyInput } from '../src/pr-body.ts';

const INPUT: PrBodyInput = {
  group: {
    testIds: ['test/cert.test.js::cert valid', 'test/cert.test.js::chain'],
    firstFailingDate: '2027-01-01T00:00:00.000Z',
    daysOfWarning: 12,
    foundOn: '2026-12-20',
    output: '\n  AssertionError: certificate expired\n    at test/cert.test.js:12',
  },
  explanation: 'The fixture certificate is now issued relative to now, valid for a year.',
  files: [{ path: 'test/fixtures/cert.js', added: 4, removed: 2 }],
  gatePath: 'test files only: the fix changes only test files (test/fixtures/cert.js), so those run at every date',
  runs: [
    { what: "The group's file test/cert.test.js", date: '2027-01-01T00:00:00.000Z', passed: 2, total: 2 },
    { what: 'Whole suite', date: TODAY, passed: 40, total: 40 },
  ],
  speed: { beforeMs: 1200, afterMs: 1350 },
};

test('the pull request body tells a maintainer everything on one screen', () => {
  const body = prBody({ ...INPUT, qualityGate: { status: 'OK', url: 'https://sonarcloud.io/summary/new_code?id=k&pullRequest=3' } });
  const lines = body.split('\n');
  assert.equal(lines[0], 'These tests will start failing on 2027-01-01 (12 days from 2026-12-20).');
  assert.ok(lines.includes('- `test/cert.test.js::cert valid`') && lines.includes('- `test/cert.test.js::chain`'));
  assert.ok(lines.includes('Failure: AssertionError: certificate expired'));
  assert.ok(lines.includes('The fixture certificate is now issued relative to now, valid for a year.'));
  assert.ok(lines.includes('- `test/fixtures/cert.js` +4 -2'));
  assert.ok(lines.includes(`- Gate path: ${INPUT.gatePath}`));
  assert.ok(lines.includes("- The group's file test/cert.test.js at 2027-01-01: 2 of 2 tests passed"));
  assert.ok(lines.includes('- Whole suite at today: 40 of 40 tests passed'));
  assert.ok(lines.some((l) => l.startsWith('- Fix policy: passed')));
  assert.ok(lines.includes("- Speed check: the group's tests took 1.2 s before the fix and 1.4 s with it"));
  assert.ok(lines.includes('- SonarQube quality gate of this pull request: **OK** ([analysis](https://sonarcloud.io/summary/new_code?id=k&pullRequest=3))'));
  assert.equal(lines.at(-1), 'Found and fixed overnight by Time Bomb Night (Omega crew, fix written by Tirion).');
});

test('before the analysis the quality gate is pending; without a speed check or a summary the body says so', () => {
  const body = prBody({ ...INPUT, explanation: ' ', speed: undefined, group: { ...INPUT.group, daysOfWarning: 1, output: '' } });
  assert.match(body, /^These tests will start failing on 2027-01-01 \(1 day from 2026-12-20\)\./);
  assert.match(body, /\nFailure: not recorded\n/);
  assert.match(body, /\nTirion left no summary\.\n/);
  assert.match(body, /\n- Speed check: not run/);
  assert.match(body, /\n- SonarQube quality gate of this pull request: analysis pending\n/);
  assert.doesNotMatch(body, /SonarQube rounds/);
});

test('the kind-of-fix line opens "What changed", even when Tirion wrote it after other text', () => {
  const kind = 'Kind of fix: test assumption - dateutil resolves two-digit years within 50 years of today by design.';
  const lines = prBody({ ...INPUT, explanation: `${kind}\nThe test now computes the expected year from the same rule.` }).split('\n');
  const at = lines.indexOf('## What changed');
  assert.deepEqual(lines.slice(at + 2, at + 5), [kind, '', 'The test now computes the expected year from the same rule.']);
  const late = prBody({ ...INPUT, explanation: `Done.\n${kind}` }).split('\n');
  assert.deepEqual(late.slice(at + 2, at + 5), [kind, '', 'Done.']);
  const none = prBody(INPUT).split('\n');
  assert.equal(none[at + 2], 'Kind of fix: not stated by Tirion');
});

test('the SonarQube rounds are listed with the issues each round handed to Tirion', () => {
  const issue = { rule: 'javascript:S1481', severity: 'MINOR', file: 'test/fixtures/cert.js', line: 3, message: 'Remove the unused local variable' };
  const round = { round: 1, found: { gate: 'ERROR', conditions: [], issues: [issue] }, commit: 'abcdef1234', after: { gate: 'OK', conditions: [], issues: [] } };
  const lines = prBody({ ...INPUT, sonarRounds: [round] }).split('\n');
  const at = lines.indexOf('## SonarQube rounds');
  assert.ok(at > 0);
  assert.deepEqual(lines.slice(at + 2, at + 4), [
    "- round 1: gate failed (ERROR), 1 issue(s): javascript:S1481; Tirion's commit abcdef1; then gate passed, 0 issue(s)",
    '  - `javascript:S1481` test/fixtures/cert.js:3: Remove the unused local variable',
  ]);
});

test('a failed gate names its failed conditions, and skipped rounds say why', () => {
  const url = 'https://sonarcloud.io/summary/new_code?id=k&pullRequest=1';
  const skipped = 'the only failing condition is coverage and there are no issues (new_coverage 0.0 < 80)';
  const lines = prBody({ ...INPUT, qualityGate: { status: 'ERROR', url, conditions: ['new_coverage 0.0 < 80'] }, sonarSkipped: skipped }).split('\n');
  assert.ok(lines.includes(`- SonarQube quality gate of this pull request: **ERROR** (failed: new_coverage 0.0 < 80) ([analysis](${url}))`));
  const at = lines.indexOf('## SonarQube rounds');
  assert.equal(lines[at + 2], `- skipped: ${skipped}`);
});

test('firstLine keeps the first non-empty line, cut short', () => {
  assert.equal(firstLine('\n\n  boom  \nmore'), 'boom');
  assert.equal(firstLine('x'.repeat(250)), `${'x'.repeat(200)}...`);
});
