import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRepo, type CrewDeps } from '../src/crew.ts';
import { classifyFailure, failureOf, failureReason } from '../src/failures.ts';
import { Ledger } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import { renderMarkdown, writeReport } from '../src/report.ts';
import { MAX_RETRIES, permanentReason, recheckFailed, rechecksDue, retriesDue, retriesOf, retryFailed } from '../src/retry.ts';
import { JOB, fakeTools } from './fixtures/fake-crew.ts';

const ENOSPC = "install failed (exit 1): [Errno 28] No space left on device: '/data/work/venvs'";

test('the night\'s errors are classed: the machine, the network, a registry or the cache, else the code', () => {
  const infrastructure = [
    ENOSPC,
    'install failed (exit 1): npm error code ENOSPC',
    'git clone failed: fatal: write error: No space left on device',
    'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
    'npm error code ECONNRESET',
    'npm error code E503 503 Service Unavailable',
    'npm error code EINTEGRITY sha512-... integrity checksum failed when using sha512',
  ];
  assert.deepEqual(infrastructure.map(classifyFailure), infrastructure.map(() => 'infrastructure'));
  const code = ['npm error code ERESOLVE unable to resolve dependency tree', "Cannot read properties of null (reading 'edgesOut')", '3 test(s) fail at today'];
  assert.deepEqual(code.map(classifyFailure), ['code', 'code', 'code']);
});

test('an older failed record without a class is classed from its error; a crash quarantine is infrastructure', () => {
  const failed = (detail: Record<string, unknown>) => ({ repo: 'a/b', status: 'failed' as const, step: 0, updatedAt: '', detail });
  assert.equal(failureOf(failed({ error: ENOSPC })), 'infrastructure');
  assert.equal(failureOf(failed({ error: 'boom' })), 'code');
  assert.equal(failureOf(failed({ error: 'boom', quarantined: true })), 'infrastructure');
  assert.equal(failureOf(failed({ error: ENOSPC, failure: 'code' })), 'code', 'the stored class wins');
  assert.equal(failureOf({ repo: 'a/b', status: 'done', step: 0, updatedAt: '', detail: {} }), undefined);
  assert.equal(failureReason(failed({ error: ENOSPC })), 'no disk space');
  assert.equal(failureReason(failed({ error: 'x', quarantined: true })), 'crashed the crew');
});

test('an install that failed before its npm fallback existed is retried like an infrastructure failure', () => {
  const ledger = new Ledger({ dir: join(mkdtempSync(join(tmpdir(), 'tbn-retry-')), 'state') });
  const errors: Record<string, string> = {
    'salesforce/tough-cookie': 'install failed (exit 1): npm error ERESOLVE could not resolve ... retry this command with --force or --legacy-peer-deps',
    'hustcc/timeago.js': "install failed (exit 1): npm error Cannot read properties of null (reading 'edgesOut')",
    'acme/tried': 'install failed (exit 1): npm error code ERESOLVE (after the install fallbacks: legacy peer deps)',
    'acme/suite': 'no test passes today: npm error ERESOLVE',
  };
  for (const [repo, error] of Object.entries(errors)) ledger.saveJob(repo, { status: 'failed', step: 1, detail: { error, failure: 'code' } });
  const jobs = Object.keys(errors).map((repo) => ({ ...JOB, repo }));
  assert.deepEqual(retriesDue(jobs, ledger).map((job) => job.repo), ['salesforce/tough-cookie', 'hustcc/timeago.js']);
  ledger.mark('retries:hustcc/timeago.js', MAX_RETRIES);
  assert.deepEqual(retriesDue(jobs, ledger).map((job) => job.repo), ['salesforce/tough-cookie'], 'the same durable limit');
});

function crew() {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-retry-'));
  const freed: string[] = [];
  const deps: CrewDeps = {
    ledger: new Ledger({ dir: join(dir, 'state') }),
    log: createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' }),
    tools: fakeTools(join(dir, 'calls.txt')),
    now: () => new Date('2026-12-20T23:00:00Z'),
    disk: { release: () => undefined, takeShortage: () => undefined, freeUp: (why: string) => void freed.push(why) } as unknown as CrewDeps['disk'],
  };
  const good = deps.tools.traveller;
  const failWith = (error: string) => {
    deps.tools.traveller = async () => Promise.reject(new Error(error));
  };
  return { dir, deps, freed, failWith, heal: () => void (deps.tools.traveller = good) };
}

test('a repo that stopped on a full disk is stored as infrastructure, skipped by a plain run, then retried and finished', async () => {
  const { dir, deps, freed, failWith, heal } = crew();
  failWith(ENOSPC);
  assert.equal(await runRepo(JOB, deps), 'failed');
  assert.equal(deps.ledger.job(JOB.repo)?.detail?.failure, 'infrastructure');
  heal();
  assert.equal(await runRepo(JOB, deps), 'failed', 'a plain run never tries a failed repo again');
  assert.deepEqual(await retryFailed([JOB], deps), [{ repo: JOB.repo, attempt: 1, result: 'done' }]);
  assert.equal(freed.length, 1, 'the cleanup makes room first');
  assert.equal(retriesOf(new Ledger({ dir: join(dir, 'state') }), JOB.repo), 1, 'the count is durable');
  assert.deepEqual(await retryFailed([JOB], deps), [], 'a finished repo needs no retry');

  const written = await writeReport({ ledger: deps.ledger, eventsPath: deps.log.eventsPath, dir: join(dir, 'runs'), log: deps.log, now: deps.now });
  assert.deepEqual(written.data?.retries, [{ repo: JOB.repo, attempt: 1, result: 'done', before: `traveller failed: ${ENOSPC}` }], 'the failure before the retry is kept');
  assert.deepEqual(written.data?.repos.couldNotSetUp, []);
});

test('infrastructure failures get at most 2 retries; code failures none; the report keeps them apart from checked repos', async () => {
  const { dir, deps, failWith } = crew();
  failWith(ENOSPC);
  await runRepo(JOB, deps);
  const attempts = [];
  for (let round = 0; round < 3; round++) attempts.push(...(await retryFailed([JOB], deps)).map((r) => [r.attempt, r.result]));
  assert.deepEqual(attempts, [[1, 'failed'], [2, 'failed']]);
  assert.equal(retriesOf(deps.ledger, JOB.repo), MAX_RETRIES);

  const other = { ...JOB, repo: 'acme/code' };
  failWith('install failed (exit 1): npm error code ERESOLVE');
  assert.equal(await runRepo(other, deps), 'failed');
  assert.equal(deps.ledger.job(other.repo)?.detail?.failure, 'code');
  assert.deepEqual(await retryFailed([other], deps), []);

  const { data } = await writeReport({ ledger: deps.ledger, eventsPath: deps.log.eventsPath, dir: join(dir, 'runs'), log: deps.log, now: deps.now });
  assert.ok(data);
  assert.deepEqual(data.repos.couldNotSetUp, [{ repo: JOB.repo, reason: 'no disk space' }]);
  assert.deepEqual([data.repos.checked, data.repos.failed], [1, ['acme/code']], 'never counted as checked');
  const markdown = renderMarkdown(data, 'A night.');
  assert.match(markdown, /Could not set up tonight \(infrastructure, not counted as checked\): 1, acme\/pki\.js \(no disk space\)/);
  assert.match(markdown, /acme\/pki\.js retry 1: failed \(before: .*No space left.*\); acme\/pki\.js retry 2: failed/);
});

test('a recheck leaves permanent reasons alone: no manifest, a service, a Rust or C toolchain', () => {
  assert.equal(permanentReason('no package.json, pyproject.toml, setup.py, setup.cfg or requirements*.txt'), 'no manifest');
  assert.equal(permanentReason('no test passes today: MongoServerSelectionError: connect ECONNREFUSED 127.0.0.1:27017'), 'needs a service');
  assert.equal(permanentReason('install failed (exit 1): maturin failed: build-wheel'), 'needs a Rust or C toolchain');
  assert.equal(permanentReason("ERROR: Package 'icalendar' requires a different Python: 3.11.2 not in '>=3.12'"), undefined);
  assert.equal(permanentReason('no test passes today (0 passed, 1 failed): collection failure'), undefined);
});

test('once per build, failed and cannot-run repos run again from the first step through the whole crew', async () => {
  const { dir, deps, failWith, heal } = crew();
  const good = deps.tools.traveller;
  const runs = { ...JOB, repo: 'acme/runs' };
  const service = { ...JOB, repo: 'acme/mongo' };
  failWith("install failed (exit 1): ERROR: Package 'x' requires a different Python: 3.11.2 not in '>=3.12'");
  assert.equal(await runRepo(JOB, deps), 'failed');
  deps.tools.traveller = async (job) => ({ ...(await good(job)), cannotRun: 'no test passes today (0 passed, 1 failed): collection failure' });
  assert.equal(await runRepo(runs, deps), 'cannot-run');
  deps.tools.traveller = async (job) => ({ ...(await good(job)), cannotRun: 'the runner gave no results: MongoNetworkError ECONNREFUSED 127.0.0.1:27017' });
  assert.equal(await runRepo(service, deps), 'cannot-run');
  heal();

  const jobs = [JOB, runs, service];
  assert.deepEqual(rechecksDue(jobs, deps.ledger, 'b1').map((j) => j.repo), [JOB.repo, runs.repo], 'a service stays as it is');
  deps.build = 'b1';
  const outcomes = await recheckFailed(jobs, deps);
  assert.deepEqual(outcomes, [{ repo: JOB.repo, attempt: 1, result: 'done', recheck: 'b1' }, { repo: runs.repo, attempt: 1, result: 'done', recheck: 'b1' }]);
  assert.equal(deps.ledger.job(runs.repo)?.status, 'done');
  assert.ok(deps.ledger.has(`outcome:${runs.repo}:test/a.js`) || deps.ledger.entries(`outcome:${runs.repo}:`).length > 0, 'the whole crew ran: bombs decided');
  assert.deepEqual(await recheckFailed(jobs, deps), [], 'once per build');

  const { data } = await writeReport({ ledger: deps.ledger, eventsPath: deps.log.eventsPath, dir: join(dir, 'runs'), log: deps.log, now: deps.now });
  assert.ok(data);
  assert.deepEqual(data.retries.map((r) => [r.repo, r.recheck]), [[JOB.repo, 'b1'], [runs.repo, 'b1']]);
  assert.match(renderMarkdown(data, 'A night.'), /acme\/runs recheck for build b1: done/);
  assert.deepEqual(data.repos.cannotRun.map((r) => r.repo), [service.repo]);
});
