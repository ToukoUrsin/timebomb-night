import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOCK_SENSITIVE } from '../src/bisect.ts';
import { TODAY, type Bomb, type TestResults } from '../src/clock.ts';
import type { DatedGroup } from '../src/crew.ts';
import { realTools, refusalRule } from '../src/crew-tools.ts';
import { groupBombs } from '../src/groups.ts';
import { Ledger, safeName } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import type { ProcessRequest, ProcessResult, ProcessRunner } from '../src/process.ts';
import { collectReport, readEvents, replayProblems } from '../src/report.ts';
import { sonarProjectKey } from '../src/sonar.ts';
import type { FixerRunner } from '../src/tirion.ts';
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
const CLEAN_FIX = ['diff --git a/src/cert.js b/src/cert.js', '--- a/src/cert.js', '+++ b/src/cert.js', '@@ -1,1 +1,1 @@', '-a', '+b', ''].join('\n');

/** The one bomb group of these bombs, dated by the Bisector. */
function dated(bombs: Bomb[], before: Record<string, TestResults>, firstFailingDate = '2027-01-01T00:00:00.000Z'): DatedGroup {
  return { ...groupBombs(bombs, before)[0], firstFailingDate, daysOfWarning: 12, foundOn: '2026-12-20', tonight: true };
}

function fakeRunner(seen: ProcessRequest[]): ProcessRunner {
  return async (request) => {
    seen.push(request);
    const faked = Boolean(request.env?.FAKETIME ?? request.env?.TIMEBOMB_OFFSET_MS);
    const stdout = request.shell ? (faked ? TAP_FUTURE : TAP_TODAY) : request.args?.[0] === 'diff' ? DATE_BUMP : '';
    return { exitCode: request.shell && faked ? 1 : 0, stdout, stderr: '', timedOut: false };
  };
}

/** `answer` replaces the fake process's result for the requests it answers (they are still seen). */
function tools(seen: ProcessRequest[], answer: (request: ProcessRequest) => ProcessResult | undefined = () => undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-tools-'));
  const job = { ...JOB, format: 'tap' as const, install: 'npm ci' };
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  const fake = fakeRunner(seen);
  const run: ProcessRunner = async (request) => {
    const answered = answer(request);
    if (answered) seen.push(request);
    return answered ?? fake(request);
  };
  const options = { ledger: new Ledger({ dir: join(dir, 'state') }), workDir: join(dir, 'work'), run, env: {}, log };
  return { job, log, tools: realTools({ ...options, now: () => new Date('2026-12-20T00:00:00Z') }) };
}

/** `answer` replaces the fake process's result for the requests it answers. */
function detectingTools(seen: ProcessRequest[], files: Record<string, string>, answer: (request: ProcessRequest) => ProcessResult | undefined = () => undefined) {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-detect-tools-'));
  const fake = fakeRunner(seen);
  const run: ProcessRunner = async (request) => {
    if (request.args?.[0] === 'clone') {
      const target = request.args.at(-1) ?? '';
      mkdirSync(target, { recursive: true });
      for (const [name, text] of Object.entries(files)) writeFileSync(join(target, name), text);
    }
    const answered = answer(request);
    if (answered) seen.push(request);
    return answered ?? fake(request);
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

test('a suite with no per-test results falls back to its exit code once; the plan and a suite-level bomb are kept', async () => {
  const seen: ProcessRequest[] = [];
  const pretty = (request: ProcessRequest) => (request.command === 'npm test --silent' ? { exitCode: 0, stdout: '✔ cert valid', stderr: '', timedOut: false } : undefined);
  const { ledger, tools } = detectingTools(seen, { 'package.json': '{"scripts":{"test":"tape test/*.js | tap-spec"}}', 'package-lock.json': '{}' }, pretty);
  const travel = await tools.traveller({ repo: 'acme/tape', dates: ['2027-01-01T00:00:05Z'], signals: [] });
  const suites = seen.filter((r) => r.shell && r.command.startsWith('npm test'));
  assert.equal(suites[0].command, 'npm test --silent', 'the TAP run first');
  assert.ok(suites.slice(1).every((r) => r.command === 'npm test'), 'then the repo\'s own command');
  assert.deepEqual(travel.bombs.map((b) => [b.testId, b.suiteLevel]), [['npm test', true]]);
  const plan = (ledger.get('detect:acme/tape') as { plan: { format: string; step: string; fallbacks: unknown[] } }).plan;
  assert.deepEqual([plan.format, plan.step, plan.fallbacks], ['exit', 'exit code', []]);
});

test('pytest refusing the repo addopts runs once more with them dropped, and the plan says so', async () => {
  const seen: ProcessRequest[] = [];
  const usage = { exitCode: 4, stdout: '', stderr: 'pytest: error: unrecognized arguments: --cov-fail-under=100\n  inifile: pyproject.toml', timedOut: false };
  const refuse = (request: ProcessRequest) => (/-m pytest .*--junitxml=\S+$/.test(request.command) ? usage : undefined);
  const { ledger, tools } = detectingTools(seen, { 'pyproject.toml': '[project]\nname = "x"\n' }, refuse);
  await tools.traveller({ repo: 'acme/holidays', dates: ['2027-01-01T00:00:05Z'], signals: [] });
  const suites = seen.filter((r) => r.shell && r.command.includes('-m pytest'));
  assert.deepEqual(suites.map((r) => r.command.endsWith(' -o addopts=')), [false, true]);
  const plan = (ledger.get('detect:acme/holidays') as { plan: { step: string } }).plan;
  assert.equal(plan.step, "the repo's pytest addopts dropped (-o addopts=)");
});

test('a failed npm install tries each known way around it once: legacy peer deps, then a clean cache', async () => {
  const seen: ProcessRequest[] = [];
  const fail = (stderr: string) => ({ exitCode: 1, stdout: '', stderr, timedOut: false });
  const npm = (request: ProcessRequest) => {
    if (request.command === 'npm ci') return fail('npm error code ERESOLVE\nnpm error Fix the upstream dependency conflict');
    if (request.command === 'npm ci --legacy-peer-deps') return fail('npm error code EINTEGRITY\nintegrity checksum failed when using sha512');
    return request.command.startsWith('npm cache clean --force') ? fail('npm error code ERESOLVE') : undefined;
  };
  const { tools } = detectingTools(seen, { 'package.json': '{"scripts":{"test":"node --test"}}', 'package-lock.json': '{}' }, npm);
  await assert.rejects(tools.traveller({ repo: 'acme/cookie', dates: ['2027-01-01T00:00:05Z'], signals: [] }), /install failed \(exit 1\): npm error code ERESOLVE.*\(after the install fallbacks: legacy peer deps, clean npm cache\)$/);
  assert.deepEqual(seen.filter((r) => r.shell).map((r) => r.command), ['npm ci', 'npm ci --legacy-peer-deps', 'npm cache clean --force && npm ci --legacy-peer-deps']);
});

test('npm\'s tree builder failing installs without the lock; a Python venv failure gets a fresh venv once', async () => {
  const seen: ProcessRequest[] = [];
  const nullEdges = (request: ProcessRequest) =>
    request.command === 'npm ci' ? { exitCode: 1, stdout: '', stderr: "npm error Cannot read properties of null (reading 'edgesOut')", timedOut: false } : undefined;
  const node = detectingTools(seen, { 'package.json': '{"scripts":{"test":"node --test"}}', 'package-lock.json': '{}' }, nullEdges);
  await node.tools.traveller({ repo: 'acme/timeago', dates: ['2027-01-01T00:00:05Z'], signals: [] });
  assert.deepEqual(seen.filter((r) => r.shell).slice(0, 2).map((r) => r.command), ['npm ci', 'rm -rf node_modules && npm install --no-package-lock']);

  const pip: ProcessRequest[] = [];
  let failures = 0;
  const brokenVenv = (request: ProcessRequest) =>
    request.shell && request.command.includes('pipi') && !request.command.includes('-m pytest') && failures++ < 2 ? { exitCode: 1, stdout: '', stderr: 'Error: [Errno 28] No space left on device', timedOut: false } : undefined;
  const python = detectingTools(pip, { 'requirements.txt': 'pytest\n' }, brokenVenv);
  await assert.rejects(python.tools.traveller({ repo: 'acme/jwt', dates: ['2027-01-01T00:00:05Z'], signals: [] }), /No space left on device/);
  const installs = pip.filter((r) => r.shell).map((r) => r.command);
  assert.equal(installs.length, 2, 'one retry, then the failure stands');
  assert.match(installs[1], /^rm -rf '.*venvs\/acme_jwt' && /);
});

test('a suite missing a file of the repo that its build makes runs the build script once, then the same tests again', async () => {
  const seen: ProcessRequest[] = [];
  let checkout = '';
  let built = false;
  const mocha = (passes: number, failures: number) => JSON.stringify({ passes: Array.from({ length: passes }, (_, i) => ({ fullTitle: `t${i}` })), failures: Array.from({ length: failures }, () => ({ fullTitle: 'run' })) });
  const answer = (request: ProcessRequest): ProcessResult | undefined => {
    if (request.args?.[0] === 'clone') checkout = request.args.at(-1) ?? '';
    if (request.command === 'npm run build') {
      built = true;
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    }
    if (!request.shell || !request.command.includes('--reporter json')) return undefined;
    if (built) return { exitCode: 0, stdout: mocha(2, 0), stderr: '', timedOut: false };
    const stderr = `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${checkout}/src/data.js' imported from ${checkout}/src/Holidays.js`;
    return { exitCode: 1, stdout: mocha(0, 1), stderr, timedOut: false };
  };
  const scripts = { test: 'mocha', build: 'run-s yaml build:only' };
  const { ledger, tools } = detectingTools(seen, { 'package.json': JSON.stringify({ scripts }), 'package-lock.json': '{}' }, answer);
  const travel = await tools.traveller({ repo: 'acme/holidays', dates: ['2027-01-01T00:00:05Z'], signals: [] });
  assert.equal(travel.cannotRun, undefined);
  const steps = seen.filter((r) => r.shell && r.command !== 'npm ci').map((r) => (r.command.includes('--reporter json') ? 'suite' : r.command));
  assert.deepEqual(steps.slice(0, 3), ['suite', 'npm run build', 'suite']);
  assert.equal(seen.filter((r) => r.command === 'npm run build').length, 1, 'the build runs once');
  const plan = (ledger.get('detect:acme/holidays') as { plan: { step: string; build: string } }).plan;
  assert.deepEqual([plan.step, plan.build], ['npm run build', 'build']);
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
  assert.equal(travel.summary, '1 test(s) in 1 file pass today and fail from 2027-01-01');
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
    'traveller acme/pki.js: the suite at 2027-01-01 (2/2) finished in Ns: 1 passed, 1 failed, 1 new failures vs today (clock: node date offset)',
    'traveller acme/pki.js: running the 1 new failure(s) at 2027-01-01 again to confirm them',
    'traveller acme/pki.js: the 1 new failure(s) at 2027-01-01 again to confirm them finished in Ns: 1 passed, 1 failed, 1 new failures vs today (clock: node date offset)',
  ]);
});

/** Every recorded unit as if a process killed since had finished it. */
function killedSince(stateDir: string) {
  for (const name of readdirSync(join(stateDir, 'units'))) {
    const path = join(stateDir, 'units', name);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), process: 'killed' }));
  }
}

test('after a stop no finished install, suite run, probe, fix or gate run is done again; each reuse is logged once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-resume-'));
  const seen: ProcessRequest[] = [];
  const fake = fakeRunner(seen);
  const run: ProcessRunner = async (request) => {
    if (request.command === 'npm ci') mkdirSync(join(request.cwd ?? '', 'node_modules'), { recursive: true });
    if (request.args?.[0] === 'clone') mkdirSync(join(request.args.at(-1) ?? '', '.git'), { recursive: true });
    // A fix that passes the policy, so the gate runs the suite; its worktree is still there after a stop.
    if (request.args?.[0] === 'diff') {
      mkdirSync(request.cwd ?? '', { recursive: true });
      return { exitCode: 0, stdout: CLEAN_FIX, stderr: '', timedOut: false };
    }
    return fake(request);
  };
  const job = { ...JOB, format: 'tap' as const, install: 'npm ci' };
  const before = { [TODAY]: { 'cert valid': 'pass' as const } };
  const group = dated([{ testId: 'cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' }], before);
  const night = () => {
    const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
    const t = realTools({ ledger: new Ledger({ dir: join(dir, 'state') }), workDir: join(dir, 'work'), run, env: {}, log, now: () => new Date('2026-12-20T00:00:00Z') });
    return { log, t };
  };
  const work = async () => {
    const { t } = night();
    await t.traveller(job);
    await t.bisect(job, group);
    await t.gate(job, group, before, 1);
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
  const reused = readFileSync(log.humanPath, 'utf8').split('\n').filter((line) => line.endsWith('not run again')).map((line) => line.slice(6));
  assert.ok(reused.includes('traveller acme/pki.js: 2027-01-01 already done before the stop (1 new failures), not run again'), reused.join('\n'));
  assert.ok(reused.includes('traveller acme/pki.js: the install already done before the stop (same lockfile, dependencies present), not run again'));
  assert.ok(reused.some((line) => line.startsWith('bisector acme/pki.js: the probe of the suite (1 test) at ')));
  assert.ok(reused.includes('gatekeeper acme/pki.js: the gate run at today already done before the stop (0 failed), not run again'));
  assert.ok(reused.includes('fixer acme/pki.js: suite@2027-01-01 fixed before the stop, diff re-applied, Tirion not run again'), reused.join('\n'));
  assert.equal(new Set(reused).size, reused.length, 'each reuse is logged once');
  const data = collectReport(new Ledger({ dir: join(dir, 'state') }), readEvents(log.eventsPath));
  assert.deepEqual([data.broke.reusedUnits, data.broke.repeatedUnits], [reused.length, 0]);
  assert.deepEqual(replayProblems(readEvents(log.eventsPath)), []);
});

test('regate clears the gate runs of the saved fix and gates that diff again, never running Tirion; not a repeat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-regate-'));
  const seen: ProcessRequest[] = [];
  const fake = fakeRunner(seen);
  const run: ProcessRunner = async (request) => {
    if (request.args?.[0] !== 'diff') return fake(request);
    mkdirSync(request.cwd ?? '', { recursive: true });
    return { exitCode: 0, stdout: CLEAN_FIX, stderr: '', timedOut: false };
  };
  let tirionRuns = 0;
  const fixer = { run: async () => (tirionRuns++, { status: 'completed', exitCode: 0, stdout: '{}' }) } as unknown as FixerRunner;
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  const t = realTools({ ledger: new Ledger({ dir: join(dir, 'state') }), workDir: join(dir, 'work'), run, env: {}, log, fixer });
  const job = { ...JOB, format: 'tap' as const };
  const before = { [TODAY]: { 'cert valid': 'pass' as const } };
  const group = dated([{ testId: 'cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' }], before);
  await t.fix(job, group, 'diagnosis', undefined, 1);
  await t.gate(job, group, before, 1);
  const night = { suite: seen.filter((r) => r.shell).length, tirion: tirionRuns };

  assert.equal(await t.regate(job, group, before, 2), undefined, 'attempt 2 has no saved fix');
  const verdict = await t.regate(job, group, before, 1);
  assert.ok(verdict);
  assert.equal(tirionRuns, night.tirion, 'Tirion is not run again');
  assert.equal(seen.filter((r) => r.shell).length, 2 * night.suite, 'every gate run ran once more');
  assert.match(readFileSync(log.humanPath, 'utf8'), /gatekeeper acme\/pki\.js: re-opened the gate of .*: \d+ gate run\(s\) cleared, Tirion's saved diff gated again/);
  assert.deepEqual(replayProblems(readEvents(log.eventsPath)), []);
});

test('the bisect probes only the group\'s test file, day by day, in a few faked suite runs', async () => {
  const seen: ProcessRequest[] = [];
  const { job, log, tools: t } = tools(seen);
  const bombs = [{ testId: 'test/cert.test.js::cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' }];
  const first = await t.bisect(job, groupBombs(bombs, {})[0]);
  // Every faked run fails in this fake; a day this near is probed once more.
  assert.equal(first.firstFailingDate, '2026-12-21T00:00:00.000Z');
  const { nodeCommand, faketimeCommand, ...dismissal } = first.clockSensitive ?? { nodeCommand: '', faketimeCommand: '' };
  assert.deepEqual(dismissal, { file: 'test/cert.test.js', date: '2026-12-21T00:00:00.000Z', testIds: ['test/cert.test.js::cert valid'], reason: CLOCK_SENSITIVE });
  assert.ok(nodeCommand.includes('test/cert.test.js') && faketimeCommand.includes('test/cert.test.js'), `${nodeCommand}\n${faketimeCommand}`);
  const probes = seen.filter((r) => r.shell);
  assert.ok(probes.length > 0 && probes.length <= 10, `${probes.length} probes`);
  const clockLines = readFileSync(log.humanPath, 'utf8').split('\n').filter((line) => line.includes('clock: node date offset'));
  assert.equal(clockLines.length, probes.length, 'every probe logs how it moved the clock');
  assert.ok(probes.every((r) => r.command.endsWith(" 'test/cert.test.js'") && r.env?.TIMEBOMB_OFFSET_MS), probes.map((r) => r.command).join('\n'));
  assert.match(readFileSync(log.humanPath, 'utf8'), /first failing date 2026-12-21 is within 2 days of now; probed it once more: it failed again: clock-sensitive: fails at any date after today, not a dated bomb/);
});

test('a removed work folder of a repo only watch mode recorded is cloned again at that commit and installed before any other git step', async () => {
  const seen: ProcessRequest[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'tbn-reclone-'));
  const ledger = new Ledger({ dir: join(dir, 'state') });
  const commit = 'abc1234def5678';
  ledger.mark(`watch:base:${JOB.repo}`, commit);
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  const t = realTools({ ledger, workDir: join(dir, 'work'), run: fakeRunner(seen), env: {}, log });
  const job = { ...JOB, format: 'tap' as const, install: 'npm ci' };
  const before = { [TODAY]: { 'cert valid': 'pass' as const } };
  assert.equal(await t.regate(job, dated([{ testId: 'cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' }], before), before, 1), undefined);
  const steps = seen.map((r) => (r.shell ? r.command : [r.command, ...(r.args ?? [])].join(' ')));
  assert.match(steps[0], /^git clone --depth 1 /);
  const reset = steps.indexOf(`git reset --hard ${commit}`);
  const install = steps.findIndex((s) => s.includes('npm ci'));
  assert.ok(reset > 0 && install > reset, steps.join('\n'));
  assert.ok(!steps.slice(0, install).some((s) => s.includes('worktree')), 'no worktree step before the clone is back');
  assert.match(readFileSync(log.humanPath, 'utf8'), /cloned again at abc1234: its work folder had been removed/);
});

const NO_OUTPUT: ProcessResult = { exitCode: 1, stdout: '', stderr: 'collected 0 items', timedOut: false };
const BOMB = [{ testId: 'test/cert.test.js::cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' }];

test('a probe with no results is never failing: the whole suite once, still none and the traveller\'s date is kept, not narrowed', async () => {
  const seen: ProcessRequest[] = [];
  const { job, log, tools: t } = tools(seen, (r) => (r.shell && r.env?.TIMEBOMB_OFFSET_MS ? NO_OUTPUT : undefined));
  const bisected = await t.bisect(job, groupBombs(BOMB, {})[0]);
  assert.equal(bisected.firstFailingDate, '2027-01-01T00:00:05.000Z');
  assert.match(bisected.notNarrowed ?? '', /^first failing date not narrowed \(no results at \d{4}-\d\d-\d\d from test\/cert\.test\.js \(1 test\) nor from the whole suite\)$/);
  const probes = seen.filter((r) => r.shell).map((r) => r.command.endsWith(" 'test/cert.test.js'"));
  assert.deepEqual(probes, [true, false], 'one narrowed probe, then the whole suite once, then the bisect stops');
  assert.match(readFileSync(log.humanPath, 'utf8'), /no results from test\/cert\.test\.js; once more with the whole suite/);
});

test('a near first failing day that passes when probed again is not accepted: the traveller\'s date is kept', async () => {
  const seen: ProcessRequest[] = [];
  const probedAt = new Map<string, number>();
  const flaky = (r: ProcessRequest) => {
    const offset = r.shell ? r.env?.TIMEBOMB_OFFSET_MS : undefined;
    if (!offset) return undefined;
    const at = new Date(Date.now() + Number(offset)).toISOString().slice(0, 10);
    probedAt.set(at, (probedAt.get(at) ?? 0) + 1);
    return probedAt.get(at) === 1 ? undefined : { exitCode: 0, stdout: TAP_TODAY.replace('cert valid', 'test/cert.test.js::cert valid'), stderr: '', timedOut: false };
  };
  const { job, tools: t } = tools(seen, flaky);
  const bisected = await t.bisect(job, groupBombs(BOMB, {})[0]);
  assert.equal(bisected.firstFailingDate, '2027-01-01T00:00:05.000Z');
  assert.match(bisected.notNarrowed ?? '', /the probe at 2026-12-21 failed, then passed when run again/);
});

test('a dotted Python test file is probed as its module path in the clone', async () => {
  const seen: ProcessRequest[] = [];
  // The clone is there before the bisect asks for its commit.
  const clone = (r: ProcessRequest) => {
    if (r.args?.[0] !== 'rev-parse') return undefined;
    const target = r.cwd ?? '';
    mkdirSync(join(target, 'src', 'croniter', 'tests'), { recursive: true });
    writeFileSync(join(target, 'src', 'croniter', 'tests', 'test_croniter.py'), '');
    return { exitCode: 0, stdout: 'abc123\n', stderr: '', timedOut: false };
  };
  const { job, tools: t } = tools(seen, clone);
  const id = 'src.croniter.tests.test_croniter.CroniterTest::test_init_no_start_time';
  await t.bisect(job, groupBombs([{ testId: id, dates: ['2027-01-01T00:00:05.000Z'], output: '' }], {})[0]);
  const probes = seen.filter((r) => r.shell);
  assert.ok(probes.length && probes.every((r) => r.command.endsWith(" 'src/croniter/tests/test_croniter.py'")), probes.map((r) => r.command).join('\n'));
});

test('a gate run with no results for the group\'s file runs the whole suite once before it decides', async () => {
  const seen: ProcessRequest[] = [];
  const passing = 'TAP version 13\nok 1 - test/cert.test.js::cert valid\n1..1\n';
  const answer = (r: ProcessRequest): ProcessResult | undefined => {
    if (r.args?.[0] === 'diff') {
      mkdirSync(r.cwd ?? '', { recursive: true });
      return { exitCode: 0, stdout: CLEAN_FIX, stderr: '', timedOut: false };
    }
    if (!r.shell) return undefined;
    return r.command.endsWith(" 'test/cert.test.js'") ? NO_OUTPUT : { exitCode: 0, stdout: passing, stderr: '', timedOut: false };
  };
  const { job, log, tools: t } = tools(seen, answer);
  const before = { [TODAY]: { 'test/cert.test.js::cert valid': 'pass' as const } };
  const verdict = await t.gate(job, dated(BOMB, before), before, 1);
  assert.doesNotMatch(verdict.reason ?? '', /no results/);
  const text = readFileSync(log.humanPath, 'utf8');
  assert.match(text, /no results from test\/cert\.test\.js; once more with the whole suite/);
});

test('the gate checks the policy first: a date-bump is handed back once, then refused with rule b, no suite run, never publishing', async () => {
  const seen: ProcessRequest[] = [];
  const { job, tools: t } = tools(seen);
  const before = { [TODAY]: { 'cert valid': 'pass' as const } };
  const group = dated([{ testId: 'cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' }], before);
  const first = await t.gate(job, group, before, 1);
  assert.equal(first.action, 'retry');
  assert.equal(first.rule, 'b policy date-bump');
  const second = await t.gate(job, group, before, 2);
  assert.equal(second.action, 'refuse');
  assert.equal(second.qualityGate, null);
  assert.ok(!seen.some((r) => r.shell || r.command === 'gh' || r.command === 'sonar-scanner'));
});

test('a fix that changes no file is refused at once with rule no-change and Tirion\'s own reason, running nothing', async () => {
  const seen: ProcessRequest[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'tbn-nochange-'));
  const fake = fakeRunner(seen);
  const run: ProcessRunner = async (request) => {
    if (request.args?.[0] === 'worktree') mkdirSync(request.args.at(-1) ?? '', { recursive: true });
    if (request.args?.[0] === 'diff') return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    return fake(request);
  };
  const why = 'The test vectors are signed by a key we do not have, so they cannot be regenerated.';
  const fixer = { run: async () => ({ status: 'completed', exitCode: 0, stdout: JSON.stringify({ final_text: why, outcome: 'done' }) }) } as unknown as FixerRunner;
  const t = realTools({ ledger: new Ledger({ dir: join(dir, 'state') }), workDir: join(dir, 'work'), run, env: {}, fixer });
  const job = { ...JOB, format: 'tap' as const };
  const before = { [TODAY]: { 'cert valid': 'pass' as const } };
  const group = dated([{ testId: 'cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' }], before);
  await t.fix(job, group, 'diagnosis', undefined, 1);
  const verdict = await t.gate(job, group, before, 1);
  assert.deepEqual(verdict, { action: 'refuse', rule: 'no-change', reason: `Tirion changed no file: ${why}`, files: [], gatePath: 'stopped: Tirion changed no file', qualityGate: null });
  assert.ok(!seen.some((r) => r.shell || r.command === 'gh' || r.command === 'sonar-scanner'));
});

test('without Tirion on PATH the fixer says so and runs nothing; the gate refuses the unchanged worktree', async () => {
  const seen: ProcessRequest[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'tbn-notirion-'));
  const fake = fakeRunner(seen);
  const run: ProcessRunner = async (request) => {
    if (request.args?.[0] === 'worktree') mkdirSync(request.args.at(-1) ?? '', { recursive: true });
    if (request.args?.[0] === 'diff') return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    return fake(request);
  };
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  const t = realTools({ ledger: new Ledger({ dir: join(dir, 'state') }), workDir: join(dir, 'work'), run, env: { PATH: dir }, log });
  const job = { ...JOB, format: 'tap' as const };
  const before = { [TODAY]: { 'cert valid': 'pass' as const } };
  const group = dated([{ testId: 'cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' }], before);
  assert.equal(await t.fix(job, group, 'diagnosis', undefined, 1), 'Tirion not installed: no fix attempted');
  assert.match(readFileSync(log.humanPath, 'utf8'), /fixer acme\/pki\.js: Tirion not installed: no fix attempted/);
  const verdict = await t.gate(job, group, before, 1);
  assert.equal(verdict.reason, 'Tirion changed no file: Tirion not installed: no fix attempted');
  assert.ok(!seen.some((r) => r.shell));
});

const TEST_ONLY_FIX = ['diff --git a/test/cert.test.js b/test/cert.test.js', '--- a/test/cert.test.js', '+++ b/test/cert.test.js', '@@ -1,1 +1,1 @@', '-a', '+b', ''].join('\n');

test('the gate runs the group\'s file at its date and today, then the whole suite (or only the changed test files) date by date', async () => {
  const FILE = 'test/cert.test.js';
  const [D1, D3, D2] = ['2027-01-01T00:00:05.000Z', '2028-02-29T00:00:05.000Z', '2038-01-19T03:14:10.000Z'];
  const green = { [`${FILE}::cert valid`]: 'pass' as const, [`${FILE}::parse`]: 'pass' as const };
  const before: Record<string, TestResults> = { [TODAY]: green, [D1]: { ...green, [`${FILE}::cert valid`]: 'fail' }, [D3]: green, [D2]: green };
  const group = dated([{ testId: `${FILE}::cert valid`, dates: [D1], output: '' }], before, '2026-12-31T00:00:00.000Z');
  const gateRuns = async (groupPasses: boolean, diff = CLEAN_FIX) => {
    const runs: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'tbn-gate-'));
    // The fix makes the file pass; the full suite still breaks at 2038.
    const run: ProcessRunner = async (request) => {
      if (request.args?.[0] === 'diff') return { exitCode: 0, stdout: diff, stderr: '', timedOut: false };
      if (!request.shell) return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
      const offset = request.env?.TIMEBOMB_OFFSET_MS;
      const year = offset ? String(new Date(Date.now() + Number(offset)).getUTCFullYear()) : 'today';
      const files = request.command.endsWith(` '${FILE}'`);
      runs.push(`${files ? 'file' : 'full'} ${year}`);
      const passes = (files ? groupPasses : year !== '2038') ? ['cert valid', 'parse'] : ['parse'];
      const failures = ['cert valid', 'parse'].filter((title) => !passes.includes(title));
      const report = { passes: passes.map((fullTitle) => ({ fullTitle, file: FILE })), failures: failures.map((fullTitle) => ({ fullTitle, file: FILE })) };
      return { exitCode: failures.length ? 1 : 0, stdout: JSON.stringify(report), stderr: '', timedOut: false };
    };
    const t = realTools({ ledger: new Ledger({ dir: join(dir, 'state') }), workDir: join(dir, 'work'), run, env: {} });
    const verdict = await t.gate({ ...JOB, format: 'mocha' as const }, group, before, 1).catch((error: Error) => error);
    return { verdict, runs };
  };

  const cheap = await gateRuns(false);
  assert.deepEqual(cheap.runs, ['file 2026'], 'a failing file stops the gate before any full-suite run');
  assert.ok(!(cheap.verdict instanceof Error) && cheap.verdict.action === 'retry');

  const full = await gateRuns(true);
  assert.deepEqual(full.runs, ['file 2026', 'file today', 'full today', 'full 2027', 'full 2028', 'full 2038']);
  assert.ok(!(full.verdict instanceof Error));
  assert.equal(full.verdict.action, 'retry');
  assert.equal(full.verdict.rule, 'a suite');
  assert.equal(full.verdict.reason, `1 test(s) fail at ${D2}: ${FILE}::cert valid`);
  assert.equal(full.verdict.gatePath, 'full suite: the fix changes src/cert.js, so the whole suite runs at every date');
  assert.deepEqual(full.verdict.files, [{ path: 'src/cert.js', added: 1, removed: 1 }]);

  // A fix of test files only runs just that file at every date, then the speed check before the fix, then publishes.
  const testOnly = await gateRuns(true, TEST_ONLY_FIX);
  assert.deepEqual(testOnly.runs, ['file 2026', 'file today', 'file today', 'file 2027', 'file 2028', 'file 2038', 'file today']);
  assert.ok(!(testOnly.verdict instanceof Error));
  assert.deepEqual([testOnly.verdict.action, testOnly.verdict.rule], ['refuse', 'no-tokens']);
  assert.equal(testOnly.verdict.reason, 'the local checks passed; pull request and SonarQube skipped: no tokens');
});

const CERT = 'test/cert.test.js::cert valid';
const SPEED = 'test/pfx.spec.js::Speed test';
const D2028 = '2028-02-29T00:00:05.000Z';

/** A mocha JSON report of these test ids and whether each passed. */
function mochaReport(outcomes: Record<string, boolean>): ProcessResult {
  const entry = (id: string) => ({ file: id.split('::')[0], fullTitle: id.split('::')[1] });
  const ids = Object.keys(outcomes);
  const report = { passes: ids.filter((id) => outcomes[id]).map(entry), failures: ids.filter((id) => !outcomes[id]).map(entry) };
  return { exitCode: report.failures.length ? 1 : 0, stdout: JSON.stringify(report), stderr: '', timedOut: false };
}

/** One suite run of the gate: its year ('today' without an offset), in the fix's worktree or the clone, narrowed to a file. */
interface SuiteCall {
  year: string;
  withFix: boolean;
  file?: string;
}

/** The gate on CLEAN_FIX (a source fix) for CERT, failing from 2028; `outcomes` answers each suite run. */
async function gateOn(outcomes: (call: SuiteCall) => Record<string, boolean>) {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-gate-on-'));
  const green = { [CERT]: 'pass' as const, [SPEED]: 'pass' as const };
  const before: Record<string, TestResults> = { [TODAY]: green, [D2028]: { ...green, [CERT]: 'fail' } };
  const group = dated([{ testId: CERT, dates: [D2028], output: '' }], before, '2028-01-01T00:00:00.000Z');
  const calls: SuiteCall[] = [];
  const run: ProcessRunner = async (request) => {
    if (request.args?.[0] === 'diff') return { exitCode: 0, stdout: CLEAN_FIX, stderr: '', timedOut: false };
    if (!request.shell) return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
    const offset = request.env?.TIMEBOMB_OFFSET_MS;
    const year = offset ? String(new Date(Date.now() + Number(offset)).getUTCFullYear()) : 'today';
    const file = /'([^']+)'$/.exec(request.command)?.[1];
    const call = { year, withFix: (request.cwd ?? '').includes('/fixes/'), ...(file && { file }) };
    calls.push(call);
    return mochaReport(outcomes(call));
  };
  const ledger = new Ledger({ dir: join(dir, 'state') });
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-22' });
  const verdict = await realTools({ ledger, workDir: join(dir, 'work'), run, env: {}, log }).gate({ ...JOB, format: 'mocha' as const }, group, before, 1);
  return { verdict, calls, ledger, text: readFileSync(log.humanPath, 'utf8') };
}

test('the flaky guard: a new failure outside the group and the fix\'s files runs again with and without the fix; it blocks only when the fix causes it', async () => {
  // PKI.js: a speed test in another file failed once at 2028 after a fix of src/BasicOCSPResponse.ts.
  const failsOnce = (again: { withFix: boolean; without: boolean }) =>
    gateOn((call): Record<string, boolean> => {
      if (call.file === 'test/pfx.spec.js') return { [SPEED]: call.withFix ? again.withFix : again.without };
      if (call.file) return { [CERT]: true };
      return { [CERT]: true, [SPEED]: !(call.year === '2028' && call.withFix) };
    });
  const flaky = await failsOnce({ withFix: true, without: true });
  const reruns = flaky.calls.filter((c) => c.file === 'test/pfx.spec.js').map((c) => [c.year, c.withFix]);
  assert.deepEqual(reruns, [['2028', true], ['2028', false]], 'once with the fix, once without, at the same date, on its file');
  assert.deepEqual([flaky.verdict.action, flaky.verdict.rule], ['refuse', 'no-tokens']);
  assert.match(flaky.text, /flaky or not caused by the fix of .*: test\/pfx\.spec\.js::Speed test/);
  assert.deepEqual(flaky.ledger.get(`flaky:${JOB.repo}`), [SPEED], 'kept for the report\'s flaky list');

  const failsWithout = await failsOnce({ withFix: false, without: false });
  assert.equal(failsWithout.verdict.rule, 'no-tokens', 'failing without the fix too: not caused by it');

  const caused = await failsOnce({ withFix: false, without: true });
  assert.deepEqual([caused.verdict.action, caused.verdict.rule, caused.verdict.reason], ['retry', 'a suite', `1 test(s) fail at ${D2028}: ${SPEED}`]);
  assert.equal(caused.ledger.get(`flaky:${JOB.repo}`), undefined);

  // The group's own tests are never run again: they block at once.
  const own = await gateOn((call): Record<string, boolean> => (call.file ? { [CERT]: true } : { [CERT]: call.year !== '2028', [SPEED]: true }));
  assert.equal(own.verdict.reason, `1 test(s) fail at ${D2028}: ${CERT}`);
  assert.ok(!own.calls.some((c) => c.file === 'test/pfx.spec.js'));
});

test('a slow first speed measurement is taken again warm, before and after the fix; the faster of each decides', async () => {
  const realNow = Date.now;
  let virtual = 0;
  Date.now = () => realNow() + virtual;
  try {
    // The group's file at today takes 1 s before the fix; with it, `afterMs` in turn.
    const timed = (afterMs: number[]) =>
      gateOn((call): Record<string, boolean> => {
        if (call.file && call.year === 'today') virtual += call.withFix ? (afterMs.shift() ?? 0) : 1_000;
        return call.file ? { [CERT]: true } : { [CERT]: true, [SPEED]: true };
      });
    const cold = await timed([20_000, 3_000]);
    const today = cold.calls.filter((c) => c.file && c.year === 'today').map((c) => c.withFix);
    assert.deepEqual(today, [true, false, false, true], 'with the fix, before it, then both again');
    assert.equal(cold.verdict.rule, 'no-tokens');
    assert.match(cold.text, /measured again: before the fix 1s then 1s, with it 20s then 3s/);

    const slow = await timed([20_000, 19_000]);
    assert.equal(slow.verdict.rule, 'slower-suite');
    assert.match(slow.verdict.reason ?? '', /take 19s at today with the fix, 1s before it/);

    const fast = await timed([3_000]);
    assert.equal(fast.calls.filter((c) => c.file && c.year === 'today').length, 2, 'within the limit: not measured again');
  } finally {
    Date.now = realNow;
  }
});

test('a work folder that is not a git repository at the recorded commit is removed and cloned again, by every step', async () => {
  const commit = 'abc1234def5678';
  const setUp = (folder: 'not-a-repo' | 'missing-commit' | 'valid') => {
    const seen: ProcessRequest[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'tbn-broken-'));
    const ledger = new Ledger({ dir: join(dir, 'state') });
    ledger.mark(`watch:base:${JOB.repo}`, commit);
    const clone = join(dir, 'work', safeName(JOB.repo));
    const fixes = join(dir, 'work', 'fixes', safeName(JOB.repo));
    mkdirSync(join(clone, folder === 'not-a-repo' ? 'src' : '.git'), { recursive: true });
    mkdirSync(fixes, { recursive: true });
    const fake = fakeRunner(seen);
    const verify = (r: ProcessRequest) => r.args?.[0] === '-C' && r.args.includes('--verify');
    const run: ProcessRunner = async (r) => (verify(r) && folder === 'missing-commit' ? (seen.push(r), { exitCode: 128, stdout: '', stderr: '', timedOut: false }) : fake(r));
    const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-22' });
    const t = realTools({ ledger, workDir: join(dir, 'work'), run, env: {}, log });
    const cloned = () => seen.some((r) => r.args?.[0] === 'clone');
    return { t, seen, clone, fixes, cloned, text: () => readFileSync(log.humanPath, 'utf8') };
  };
  const job = { ...JOB, format: 'tap' as const, install: 'npm ci' };
  const before = { [TODAY]: { 'cert valid': 'pass' as const } };
  const group = dated([{ testId: 'cert valid', dates: ['2027-01-01T00:00:05.000Z'], output: '' }], before);

  // croner: the folder exists, but is no git repository (partly removed).
  const broken = setUp('not-a-repo');
  await broken.t.regate(job, group, before, 1);
  assert.ok(broken.cloned() && !existsSync(join(broken.clone, 'src')) && !existsSync(broken.fixes));
  assert.match(broken.text(), /not a git repository at abc1234: removed, to clone it again/);
  assert.match(broken.text(), /cloned again at abc1234/);

  const missing = setUp('missing-commit');
  await missing.t.bisect(job, group).catch(() => undefined);
  assert.ok(missing.cloned(), 'a clone without the recorded commit is cloned again');

  const valid = setUp('valid');
  await valid.t.regate(job, group, before, 1);
  assert.ok(!valid.cloned() && existsSync(valid.fixes));
  assert.ok(valid.seen.some((r) => r.args?.join(' ') === `-C ${valid.clone} rev-parse --verify --quiet ${commit}^{commit}`));

  const travelled = setUp('not-a-repo');
  await travelled.t.traveller(job);
  assert.ok(travelled.cloned() && !existsSync(join(travelled.clone, 'src')), 'the traveller clones a broken folder again too');
});

test('refusalRule names the first broken gate rule; sonarProjectKey puts our organization before the fork', () => {
  assert.equal(refusalRule(['1 test(s) fail at today'], ['policy clock-mock at a:1']), 'a suite');
  assert.equal(refusalRule([], ['policy clock-mock at a:1']), 'b policy clock-mock');
  assert.equal(refusalRule([], []), 'c quality gate');
  assert.equal(sonarProjectKey('night-org', 'us/pki.js'), 'night-org_us_pki.js');
});
