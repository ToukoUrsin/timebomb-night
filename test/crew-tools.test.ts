import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TODAY } from '../src/clock.ts';
import { realTools, refusalRule, sonarProjectKey } from '../src/crew-tools.ts';
import { Ledger } from '../src/ledger.ts';
import type { ProcessRequest, ProcessRunner } from '../src/process.ts';
import { JOB } from './fixtures/fake-crew.ts';

const TAP_TODAY = 'TAP version 13\nok 1 - cert valid\nok 2 - parse\n1..2\n';
const TAP_FUTURE = 'TAP version 13\nnot ok 1 - cert valid\nok 2 - parse\n1..2\n';
const DATE_BUMP = [
  'diff --git a/test/cert.test.js b/test/cert.test.js',
  '--- a/test/cert.test.js',
  '+++ b/test/cert.test.js',
  '@@ -1,1 +1,1 @@',
  "-const notAfter = '2026-12-31';",
  "+const notAfter = '2036-12-31';",
  '',
].join('\n');

function fakeRunner(seen: ProcessRequest[]): ProcessRunner {
  return async (request) => {
    seen.push(request);
    const faked = Boolean(request.env?.FAKETIME);
    const stdout = request.shell ? (faked ? TAP_FUTURE : TAP_TODAY) : request.args?.[0] === 'diff' ? DATE_BUMP : '';
    return { exitCode: request.shell && faked ? 1 : 0, stdout, stderr: '', timedOut: false };
  };
}

function tools(seen: ProcessRequest[]) {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-tools-'));
  const job = { ...JOB, format: 'tap' as const, install: 'npm ci' };
  const options = { ledger: new Ledger({ dir: join(dir, 'state') }), workDir: join(dir, 'work'), run: fakeRunner(seen), env: {} };
  return { job, tools: realTools({ ...options, now: () => new Date('2026-12-20T00:00:00Z') }) };
}

test('the traveller clones, installs with the real clock and finds the bomb in 2 of 2 runs', async () => {
  const seen: ProcessRequest[] = [];
  const { job, tools: t } = tools(seen);
  const travel = await t.traveller(job);
  assert.deepEqual(travel.bombs.map((b) => b.testId), ['cert valid']);
  assert.deepEqual(Object.keys(travel.before), [TODAY, '2027-01-01T00:00:05.000Z']);
  assert.match(travel.summary, /1 test\(s\) pass today and fail at 2027-01-01/);
  assert.deepEqual(seen[0].args?.slice(0, 3), ['clone', '--depth', '1']);
  assert.equal(seen[1].command, 'npm ci');
  assert.equal(seen[1].env, undefined); // installs never get the fake clock
});

test('the bisect finds the first failing day through faked suite runs', async () => {
  const { job, tools: t } = tools([]);
  const first = await t.bisect(job, { testId: 'cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' });
  assert.equal(first, '2026-12-21T00:00:00.000Z'); // every faked run fails in this fake
});

test('the gate hands a date-bump back once, then refuses with rule b, never publishing', async () => {
  const seen: ProcessRequest[] = [];
  const { job, tools: t } = tools(seen);
  const bomb = { testId: 'cert valid', dates: [], output: '', firstFailingDate: '2027-01-01T00:00:00.000Z', daysOfWarning: 12 };
  const before = { [TODAY]: { 'cert valid': 'pass' as const } };
  const first = await t.gate(job, bomb, before, 1);
  assert.equal(first.action, 'retry');
  assert.equal(first.rule, 'b policy date-bump');
  const second = await t.gate(job, bomb, before, 2);
  assert.equal(second.action, 'refuse');
  assert.equal(second.qualityGate, null);
  assert.ok(!seen.some((r) => r.command === 'gh' || r.command === 'sonar-scanner'));
});

test('refusalRule names the first broken gate rule; sonarProjectKey follows SonarQube Cloud', () => {
  assert.equal(refusalRule(['1 test(s) fail at today'], ['policy clock-mock at a:1']), 'a suite');
  assert.equal(refusalRule([], ['policy clock-mock at a:1']), 'b policy clock-mock');
  assert.equal(refusalRule([], []), 'c quality gate');
  assert.equal(sonarProjectKey('us/pki.js'), 'us_pki.js');
});
