import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TODAY } from '../src/clock.ts';
import { realTools, refusalRule } from '../src/crew-tools.ts';
import { Ledger } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import type { ProcessRequest, ProcessRunner } from '../src/process.ts';
import { collectReport, readEvents, replayProblems } from '../src/report.ts';
import { sonarProjectKey } from '../src/sonar.ts';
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
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  const options = { ledger: new Ledger({ dir: join(dir, 'state') }), workDir: join(dir, 'work'), run: fakeRunner(seen), env: {}, log };
  return { job, log, tools: realTools({ ...options, now: () => new Date('2026-12-20T00:00:00Z') }) };
}

function detectingTools(seen: ProcessRequest[], files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-detect-tools-'));
  const fake = fakeRunner(seen);
  const run: ProcessRunner = async (request) => {
    if (request.args?.[0] === 'clone') {
      const target = request.args.at(-1) ?? '';
      mkdirSync(target, { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(target, name), text);
    }
    return fake(request);
  };
  const ledger = new Ledger({ dir: join(dir, 'state') });
  return { ledger, tools: realTools({ ledger, workDir: join(dir, 'work'), run, env: {} }) };
}

test('a fleet entry with only "repo": the traveller clones from GitHub, detects the suite and keeps the plan', async () => {
  const seen: ProcessRequest[] = [];
  const { ledger, tools } = detectingTools(seen, { 'package.json': '{"scripts":{"test":"node --test"}}', 'package-lock.json': '{}' });
  const travel = await tools.traveller({ repo: 'acme/pki.js', dates: ['2027-01-01T00:00:05Z'], signals: [] });
  assert.deepEqual(seen[0].args, ['clone', '--depth', '1', 'https://github.com/acme/pki.js.git', seen[0].args?.[4]]);
  assert.equal(seen[1].command, 'npm ci');
  assert.deepEqual(seen[2].args, ['rev-parse', 'HEAD']); // the commit that keys every suite run
  assert.match(seen[3].command, /node --test --test-reporter=tap/);
  assert.deepEqual(travel.bombs.map((b) => b.testId), ['cert valid']);
  assert.equal((ledger.get('detect:acme/pki.js') as { plan: { format: string } }).plan.format, 'tap');
});

test('a repo the crew cannot tell how to test is a suite that does not run here, with the reason', async () => {
  const seen: ProcessRequest[] = [];
  const { tools } = detectingTools(seen, { 'main.go': 'package main' });
  const travel = await tools.traveller({ repo: 'acme/go', dates: ['2027-01-01T00:00:05Z'], signals: [] });
  assert.deepEqual(travel.bombs, []);
  assert.match(travel.cannotRun ?? '', /^no package\.json, pyproject\.toml/);
  assert.match(travel.summary, /^the suite does not run here: no package\.json/);
  assert.equal(seen.length, 1, 'nothing runs after the clone');
});

test('the traveller clones, installs with the real clock and finds the bomb in 2 of 2 runs, logging every run', async () => {
  const seen: ProcessRequest[] = [];
  const { job, log, tools: t } = tools(seen);
  const travel = await t.traveller(job);
  assert.deepEqual(travel.bombs.map((b) => b.testId), ['cert valid']);
  assert.deepEqual(Object.keys(travel.before), [TODAY, '2027-01-01T00:00:05.000Z']);
  assert.match(travel.summary, /1 test\(s\) pass today and fail at 2027-01-01/);
  assert.deepEqual(seen[0].args?.slice(0, 3), ['clone', '--depth', '1']);
  assert.equal(seen[1].command, 'npm ci');
  assert.equal(seen[1].env, undefined); // installs never get the fake clock
  const lines = readFileSync(log.humanPath, 'utf8').trim().split('\n').map((line) => line.slice(6));
  assert.deepEqual(lines.map((line) => line.replace(/\d+s/, 'Ns')), [
    'traveller acme/pki.js: installing dependencies (npm ci)',
    'traveller acme/pki.js: installed in Ns',
    'traveller acme/pki.js: running the suite today (1/2)',
    'traveller acme/pki.js: the suite today (1/2) finished in Ns: 2 passed, 0 failed',
    'traveller acme/pki.js: running the suite at 2027-01-01 (2/2)',
    'traveller acme/pki.js: the suite at 2027-01-01 (2/2) finished in Ns: 1 passed, 1 failed, 1 new failures vs today',
    'traveller acme/pki.js: running the 1 new failure(s) at 2027-01-01 again to confirm them',
    'traveller acme/pki.js: the 1 new failure(s) at 2027-01-01 again to confirm them finished in Ns: 1 passed, 1 failed, 1 new failures vs today',
  ]);
});

/** Every recorded unit as if a process killed since had finished it. */
function killedSince(stateDir: string) {
  for (const name of readdirSync(join(stateDir, 'units'))) {
    const path = join(stateDir, 'units', name);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), process: 'killed' }));
  }
}

test('after a stop no finished install, suite run, probe or gate run is done again; each reuse is logged once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-resume-'));
  const seen: ProcessRequest[] = [];
  const fake = fakeRunner(seen);
  const run: ProcessRunner = async (request) => {
    if (request.command === 'npm ci') mkdirSync(join(request.cwd ?? '', 'node_modules'), { recursive: true });
    return fake(request);
  };
  const job = { ...JOB, format: 'tap' as const, install: 'npm ci' };
  const bomb = { testId: 'cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' };
  const before = { [TODAY]: { 'cert valid': 'pass' as const } };
  const night = () => {
    const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
    const t = realTools({ ledger: new Ledger({ dir: join(dir, 'state') }), workDir: join(dir, 'work'), run, env: {}, log, now: () => new Date('2026-12-20T00:00:00Z') });
    return { log, t };
  };
  const work = async () => {
    const { t } = night();
    mkdirSync(join(dir, 'work', 'fixes', 'acme_pki.js', 'cert-valid'), { recursive: true });
    await t.traveller(job);
    await t.bisect(job, bomb);
    await t.gate(job, { ...bomb, firstFailingDate: '2027-01-01T00:00:00.000Z', daysOfWarning: 12 }, before, 1);
  };
  const othersCode = () => seen.filter((r) => r.shell).length;

  await work();
  const first = othersCode();
  assert.ok(first >= 6, `install, 3 travel runs, probes and a gate run: ${first}`);
  killedSince(join(dir, 'state'));
  await work();
  await work();
  assert.equal(othersCode(), first, 'nothing of other people ran again');

  const { log } = night();
  const reused = readFileSync(log.humanPath, 'utf8').split('\n').filter((line) => line.includes('already done before the stop')).map((line) => line.slice(6));
  assert.ok(reused.includes('traveller acme/pki.js: 2027-01-01 already done before the stop (1 new failures), not run again'), reused.join('\n'));
  assert.ok(reused.includes('traveller acme/pki.js: the install already done before the stop (same lockfile, dependencies present), not run again'));
  assert.ok(reused.some((line) => line.startsWith('bisector acme/pki.js: the probe at ')));
  assert.ok(reused.includes('gatekeeper acme/pki.js: the gate run at today already done before the stop (0 failed), not run again'));
  assert.equal(new Set(reused).size, reused.length, 'each reuse is logged once');
  const data = collectReport(new Ledger({ dir: join(dir, 'state') }), readEvents(log.eventsPath));
  assert.deepEqual([data.broke.reusedUnits, data.broke.repeatedUnits], [reused.length, 0]);
  assert.deepEqual(replayProblems(readEvents(log.eventsPath)), []);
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

test('refusalRule names the first broken gate rule; sonarProjectKey puts our organization before the fork', () => {
  assert.equal(refusalRule(['1 test(s) fail at today'], ['policy clock-mock at a:1']), 'a suite');
  assert.equal(refusalRule([], ['policy clock-mock at a:1']), 'b policy clock-mock');
  assert.equal(refusalRule([], []), 'c quality gate');
  assert.equal(sonarProjectKey('night-org', 'us/pki.js'), 'night-org_us_pki.js');
});
