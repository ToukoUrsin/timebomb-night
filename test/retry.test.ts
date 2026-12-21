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
import { MAX_RETRIES, retriesDue, retriesOf, retryFailed } from '../src/retry.ts';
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
  assert.deepEqual(written.data?.retries, [{ repo: JOB.repo, attempt: 1, result: 'done' }]);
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
  assert.match(markdown, /acme\/pki\.js retry 1: failed; acme\/pki\.js retry 2: failed/);
});
