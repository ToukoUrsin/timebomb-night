import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRepo, type CrewDeps } from '../src/crew.ts';
import { Ledger } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import { keepWatch, upstreamHead, watchIntervalMs, withRerunCommit, type WatchOptions } from '../src/watch-mode.ts';
import { JOB, fakeTools } from './fixtures/fake-crew.ts';

const START = new Date('2026-12-21T05:00:00Z').getTime();
const MIN = 60_000;
const [A, B] = ['a'.repeat(40), 'b'.repeat(40)];

/** A repo that finished its night, and watch-mode options whose sleep moves the clock. */
async function setup(heads: string[], untilMin = 90) {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-watch-'));
  const clock = { ms: START };
  const deps: CrewDeps = {
    ledger: new Ledger({ dir: join(dir, 'state') }),
    log: createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-21' }),
    tools: fakeTools(join(dir, 'calls.txt')),
    now: () => new Date(clock.ms),
  };
  assert.equal(await runRepo(JOB, deps), 'done');
  let round = 0;
  const options: WatchOptions = {
    jobs: [JOB],
    until: new Date(START + untilMin * MIN),
    deps,
    upstream: async () => heads[Math.min(round++, heads.length - 1)],
    intervalMs: 30 * MIN,
    sleep: async (ms) => {
      clock.ms += ms;
    },
  };
  const log = () => readFileSync(join(dir, 'runs', 'night-2026-12-21.log'), 'utf8');
  return { deps, options, clock, log };
}

test('every round checks upstream; a repo whose head moved runs its workflow again at the new commit', async () => {
  const { options, log } = await setup([A, B, B]);
  assert.deepEqual(await keepWatch(options), { rounds: 3, deadline: false });
  const text = log();
  assert.equal(text.match(/watch: 1 repo checked, nothing moved upstream/g)?.length, 2);
  assert.match(text, /watch: 1 repo checked, 1 moved upstream: acme\/pki\.js/);
  assert.match(text, /acme\/pki\.js: running its workflow again at upstream commit bbbbbbb/);
  assert.match(text, /watch: acme\/pki\.js re-run at bbbbbbb: done/);
  assert.match(text, /watch over at the deadline after 3 round\(s\)/);
});

test('a re-run cut off by the deadline resumes at its commit; a restarted watch keeps its round times', async () => {
  const { deps, options, clock } = await setup([A, B], 60);
  let checks = 0;
  options.upstream = async () => {
    if (checks++ === 0) return A;
    clock.ms = options.until.getTime() - 20; // the head moves just before sunrise
    return B;
  };
  deps.tools = { ...deps.tools, traveller: () => new Promise(() => {}) };
  assert.deepEqual(await keepWatch(options), { rounds: 2, deadline: true });
  assert.equal(withRerunCommit(JOB, deps.ledger).commit, B);
  assert.deepEqual(await keepWatch(options), { rounds: 0, deadline: false }, 'the deadline has passed');
});

test('upstreamHead reads git ls-remote; WATCH_INTERVAL_MIN defaults to 30 minutes', async () => {
  const seen: string[][] = [];
  const run = async ({ args = [] }) => {
    seen.push(args);
    return { exitCode: 0, stdout: `${A}\tHEAD\n`, stderr: '' };
  };
  assert.equal(await upstreamHead(JOB, run as never), A);
  assert.deepEqual(seen[0], ['ls-remote', JOB.cloneUrl ?? '', 'HEAD']);
  const failing = async () => ({ exitCode: 128, stdout: '', stderr: 'fatal: repository not found' });
  await assert.rejects(upstreamHead(JOB, failing as never), /no HEAD: fatal: repository not found/);
  assert.equal(watchIntervalMs({}), 30 * MIN);
  assert.equal(watchIntervalMs({ WATCH_INTERVAL_MIN: '5' }), 5 * MIN);
  assert.equal(watchIntervalMs({ WATCH_INTERVAL_MIN: 'soon' }), 30 * MIN);
});
