import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FUTURE_DATES } from '../src/clock.ts';
import { USAGE, main, parseDates, readFleet, type CliContext } from '../src/cli.ts';
import type { CrewTools } from '../src/crew.ts';
import { Ledger } from '../src/ledger.ts';
import { JOB, calls, fakeTools } from './fixtures/fake-crew.ts';

const FLEET = [
  { repo: 'acme/pki.js', cloneUrl: JOB.cloneUrl, language: 'javascript', test: 'npm test', format: 'mocha' },
  { repo: 'acme/clock.py', cloneUrl: 'https://github.com/acme/clock.py.git', language: 'python', test: 'pytest', format: 'junit' },
];
const NOW = () => new Date('2026-12-20T23:00:00Z');
const UNTIL = '2026-12-21T07:24:00Z';

function setup(tools?: (callsFile: string) => CrewTools) {
  const root = mkdtempSync(join(tmpdir(), 'tbn-cli-'));
  writeFileSync(join(root, 'fleet.json'), JSON.stringify(FLEET));
  const callsFile = join(root, 'calls.txt');
  const lines: string[] = [];
  const ctx: CliContext = {
    root,
    env: {},
    out: (line) => lines.push(line),
    tools: () => (tools ?? fakeTools)(callsFile),
    signals: async (repo) => (repo === 'acme/clock.py' ? ['python:S6903 clock.py:3 naive datetime'] : []),
    now: NOW,
  };
  return { root, ctx, lines, callsFile, read: (path: string) => readFileSync(join(root, path), 'utf8') };
}

test('night runs every repo (most signals first), writes the report, and a second night skips finished repos', async () => {
  const { ctx, lines, callsFile, read } = setup();
  assert.equal(await main(['night', '--fleet', 'fleet.json', '--until', UNTIL], ctx), 0);
  assert.equal(calls(callsFile).filter((c) => c === 'traveller').length, 2);
  assert.match(lines.at(-1) ?? '', /^night finished; report: .*morning-report\.md$/);
  const report = JSON.parse(read('runs/report.json'));
  assert.deepEqual([report.repos.done, report.found.length, report.fixed.length, report.refused.length], [2, 6, 2, 2]);
  assert.equal(report.notTonight.length, 2, 'the third group of each repo is found, not fixed tonight');

  const log = read('runs/night-2026-12-20.log');
  assert.ok(log.indexOf('scout acme/clock.py') < log.indexOf('scout acme/pki.js'), 'the repo with a SonarQube signal goes first');
  const before = calls(callsFile).length;
  assert.equal(await main(['night', '--fleet', 'fleet.json', '--until', UNTIL], ctx), 0);
  assert.equal(calls(callsFile).length, before);
  assert.match(read('runs/night-2026-12-20.log'), /crew acme\/pki\.js: finished on an earlier run, skipped/);

  lines.length = 0;
  assert.equal(await main(['replay-check'], ctx), 0);
  assert.deepEqual(lines, ['replay check passed: no finished step, unit of work or decision was repeated']);
});

test('with ECHO_LOG=1 every log line is printed; a night whose process was stopped says so when it runs again', async () => {
  const { root, ctx, lines } = setup();
  const echoed = { ...ctx, env: { ECHO_LOG: '1' } };
  assert.equal(await main(['night', '--fleet', 'fleet.json', '--until', UNTIL], echoed), 0);
  assert.ok(lines.includes('23:00 crew every repo had its turn'), lines.join('\n'));
  assert.ok(!lines.some((line) => line.includes('process stopped')), 'a night that finished was not stopped');

  new Ledger({ dir: join(root, 'state') }).mark('night:running', true); // as a process killed mid-night leaves it
  lines.length = 0;
  assert.equal(await main(['night', '--fleet', 'fleet.json', '--until', UNTIL], echoed), 0);
  assert.equal(lines[0], '23:00 system process stopped before the night was over (found on restart)');
  assert.equal(lines[1], '23:00 system picked up again; no repo was mid-way');
});

test('the deadline stops the night mid-repo; the report and status show it unfinished', async () => {
  const { ctx, lines, read } = setup((file) => ({ ...fakeTools(file), traveller: () => new Promise(() => {}) }));
  const soon = new Date(Date.now() + 300).toISOString();
  assert.equal(await main(['night', '--fleet', 'fleet.json', '--until', soon], { ...ctx, now: undefined }), 0);
  assert.match(lines.at(-1) ?? '', /^night stopped at the deadline/);
  assert.match(read(`runs/night-${new Date().toISOString().slice(0, 10)}.log`), /deadline reached during acme\/clock\.py/);
  assert.deepEqual(JSON.parse(read('runs/report.json')).repos.unfinished, ['acme/clock.py']);

  lines.length = 0;
  assert.equal(await main(['status'], ctx), 0);
  assert.equal(lines[0], 'acme/clock.py: running, step 1 of 7');
  assert.match(lines.at(-1) ?? '', /^found 0, fixed 0, refused 0, process stops 0$/);
});

test('a deadline already passed runs nothing but still writes the report', async () => {
  const { ctx, callsFile, read } = setup();
  assert.equal(await main(['night', '--fleet', 'fleet.json', '--until', '2026-12-20T00:00:00Z'], ctx), 0);
  assert.deepEqual(calls(callsFile), []);
  assert.match(read('runs/morning-report.md'), /No time bombs found\./);
});

test('report, status and replay-check read the ledger and the events', async () => {
  const { root, ctx, lines, read } = setup();
  assert.equal(await main(['status'], ctx), 0);
  assert.equal(lines[0], 'no repos yet');
  await main(['night', '--fleet', 'fleet.json', '--until', UNTIL], ctx);

  lines.length = 0;
  assert.equal(await main(['report'], ctx), 0);
  assert.match(lines[0], /^report: .*morning-report\.md and .*report\.json$/);
  assert.match(read('runs/morning-report.md'), /## Fixed \(2\)/);

  const finished = read('runs/events.jsonl').split('\n').find((l) => l.includes('"step.finished"'));
  appendFileSync(join(root, 'runs', 'events.jsonl'), `${finished}\n`);
  lines.length = 0;
  assert.equal(await main(['replay-check'], ctx), 1);
  assert.deepEqual(lines, ['repeated: acme/clock.py step scout finished 2 times', 'replay check failed: 1 repeated']);
});

test('regate after the night re-opens the suite refusals of one repo, rewrites the report and is no repeat', async () => {
  const { ctx, lines, callsFile, read } = setup((file) => fakeTools(file, { suiteRefusal: true }));
  assert.equal(await main(['night', '--fleet', 'fleet.json', '--until', UNTIL], ctx), 0);
  const night = calls(callsFile).length;
  const morning = { ...ctx, now: () => new Date('2026-12-21T09:00:00Z') }; // the night is over
  lines.length = 0;
  assert.equal(await main(['regate', '--repo', 'acme/pki.js'], morning), 0);
  assert.match(lines[0], /^regate: 1 re-opened, 1 decided again, 1 fixed; report: .*morning-report\.md$/);
  assert.deepEqual(calls(callsFile).slice(night), ['regate test/b.js 2']);
  const report = JSON.parse(read('runs/report.json'));
  assert.deepEqual([report.fixed.length, report.refused.length], [3, 1]);
  assert.match(read('runs/night-2026-12-21.log'), /gatekeeper acme\/pki\.js: re-opened test\/b\.js@2027-01-01, refused by rule a suite/);
  lines.length = 0;
  assert.equal(await main(['replay-check'], morning), 0);
  assert.equal(await main(['regate', '--repo', 'https://x/a/b'], morning), 1);
  assert.match(lines[1], /--repo needs owner\/name/);
});

test('bad commands and arguments are refused with a message', async () => {
  const { root, ctx, lines } = setup();
  assert.equal(await main([], ctx), 2);
  assert.equal(lines[0], USAGE);
  const night = (...args: string[]) => main(['night', '--fleet', 'fleet.json', ...args], ctx);
  assert.equal(await night(), 1);
  assert.equal(await night('--until', 'tomorrow'), 1);
  assert.equal(await night('--until', UNTIL, '--dates', '2027-01-01,soon'), 1);
  assert.equal(await main(['status', '--bogus'], ctx), 1);
  assert.deepEqual(lines.slice(1).map((l) => l.split(':')[0]), ['error', 'error', 'error', 'error']);
  assert.match(lines[3], /--dates is not a date and time: soon/);
  assert.equal(existsSync(join(root, 'state', 'jobs')), false);
});

test('readFleet checks every repo; parseDates defaults to the four future dates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-fleet-'));
  const write = (value: unknown) => {
    writeFileSync(join(dir, 'f.json'), JSON.stringify(value));
    return join(dir, 'f.json');
  };
  assert.equal(readFleet(write(FLEET)).length, 2);
  assert.throws(() => readFleet(write({ repos: [] })), /expected a JSON array/);
  assert.deepEqual(readFleet(write([{ repo: 'a/b' }])), [{ repo: 'a/b' }]);
  assert.throws(() => readFleet(write([{ repo: 'a/b' }, { name: 'c/d' }])), /repo 2 needs "repo": "owner\/name"/);
  assert.throws(() => readFleet(write([{ repo: 'https://x/a/b' }])), /repo 1 needs/);
  assert.throws(() => readFleet(write([{ repo: 'a/b', test: 1, format: true }])), /repo 1 has a non-text test, format/);
  assert.deepEqual(parseDates(undefined), [...FUTURE_DATES]);
  assert.deepEqual(parseDates('2027-01-01T00:00:05Z, 2028-02-29T12:00:00Z'), ['2027-01-01T00:00:05Z', '2028-02-29T12:00:00Z']);
});
