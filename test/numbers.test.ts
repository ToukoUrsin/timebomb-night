import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import { END_MARKER, START_MARKER, collectNumbers, numberProblems, renderNumbers, replaceSection, type Numbers } from '../src/numbers.ts';
import type { ReportData } from '../src/report.ts';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'night');
const README = `# Title\n\n## Results\n\n${START_MARKER}\nplaceholder\n${END_MARKER}\n\n## The crew\n`;

/** A data root with the fixture night in runs/ and a README with the markers. */
function setup(): string {
  const root = mkdtempSync(join(tmpdir(), 'tbn-numbers-'));
  mkdirSync(join(root, 'runs'));
  for (const file of ['report.json', 'events.jsonl']) copyFileSync(join(FIXTURE, file), join(root, 'runs', file));
  writeFileSync(join(root, 'README.md'), README);
  return root;
}

const fixtureReport = () => JSON.parse(readFileSync(join(FIXTURE, 'report.json'), 'utf8')) as ReportData;

test('numbers come from the report and the events: night span, bombs, merges, refusals, stops, cost', async () => {
  const root = setup();
  const lines: string[] = [];
  const ctx = { root, env: {}, out: (line: string) => lines.push(line) };
  assert.equal(await main(['numbers'], ctx), 0);
  assert.match(lines[0], /^numbers: .*numbers\.json; README results section rewritten$/);

  const numbers = JSON.parse(readFileSync(join(root, 'numbers.json'), 'utf8')) as Numbers;
  assert.deepEqual(numbers.night, { start: '2026-12-21T13:13:00.000Z', end: '2026-12-22T07:24:00.000Z', hoursUnattended: 18.2 });
  assert.deepEqual(numbers.repos, { checked: 3, cannotRun: 1, withBombs: 2, couldNotSetUp: [] });
  assert.equal(numbers.unconfirmed, 0);
  assert.deepEqual(numbers.timeBombs, [
    { repo: 'acme/pki.js', group: 'cert > is valid', firstFailingDate: '2027-03-01T13:40:00.000Z', foundAt: null, daysOfWarning: 68, reproduce: null },
    {
      repo: 'acme/clock.py', group: 'test_week53', firstFailingDate: '2026-12-28T13:40:00.000Z', foundAt: '2026-12-21T13:20:00.000Z', daysOfWarning: 7,
      reproduce: "FAKETIME='@2026-12-28 13:40:00' pytest tests/test_week.py",
    },
  ]);
  assert.deepEqual(numbers.dismissed, [
    {
      repo: 'acme/pki.js', file: 'test/token.test.js', reason: 'passed under libfaketime', dates: ['2027-01-05T13:40:00.000Z'],
      faketimeCommand: "FAKETIME='@2027-01-05 13:40:00' node --test test/token.test.js",
    },
  ]);
  assert.deepEqual(numbers.dismissedKinds, { shimArtifacts: 1, clockSensitive: 0 });
  assert.deepEqual(numbers.merged, [{ repo: 'acme/pki.js', group: 'cert > is valid', pullRequest: 'https://github.com/us/pki.js/pull/4' }]);
  assert.deepEqual(numbers.refused, [{ repo: 'acme/clock.py', group: 'test_week53', rule: 'b policy date-bump', reason: 'policy date-bump at tests/test_week.py:9' }]);
  assert.deepEqual(numbers.process, { stops: 3, crashes: 1, kills: 2, resumes: 3, repeatedSteps: 0, repeatedUnits: 0, reusedUnits: 5 });
  assert.deepEqual(numbers.model, { calls: 12, inputTokens: 30000, outputTokens: 4000, costUsd: 0.123 });
  assert.deepEqual(numbers.sonarFixed, [{ repo: 'acme/pki.js', group: 'cert > is valid', rule: 'typescript:S1481', file: 'test/cert.test.js' }]);

  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.ok(readme.startsWith(`# Title\n\n## Results\n\n${START_MARKER}\n- The runs covered 2026-12-21T13:13 to 2026-12-22T07:24 UTC in two runs with developer redeploys between segments; the longest stretch nobody touched is listed under Run logs below.`));
  assert.ok(readme.endsWith(`through the relay.\n${END_MARKER}\n\n## The crew\n`));
  assert.ok(readme.includes("| acme/clock.py | test_week53 | 2026-12-28 | 7 | `FAKETIME='@2026-12-28 13:40:00' pytest tests/test_week.py` |"));
  assert.ok(readme.includes('| acme/pki.js | cert > is valid | 2027-03-01 | 68 | found under libfaketime |'));
  assert.ok(readme.includes('- Time bombs found: 2, in 2 repos (confirmed under libfaketime or found under it).'));
  assert.ok(readme.includes('- False alarms dismissed (not time bombs): 1 (1 clock-shim artifact, 0 clock-sensitive).'));
  assert.ok(!readme.includes('not confirmed'));
  assert.ok(readme.includes("| acme/pki.js | test/token.test.js | 2027-01-05 | passed under libfaketime | `FAKETIME='@2027-01-05 13:40:00' node --test test/token.test.js` |"));
  assert.ok(readme.includes('| acme/pki.js | cert > is valid | https://github.com/us/pki.js/pull/4 |'));
  assert.ok(readme.includes('- Process stops: 3 (2 by the watchman, 1 crash). Resumes from a checkpoint: 3.'));
  assert.ok(readme.includes("- SonarQube issues Tirion fixed during the night (the gate's SonarQube rounds): 1."));
  assert.ok(readme.includes('| acme/pki.js | cert > is valid | typescript:S1481 | test/cert.test.js |'));
  assert.ok(!readme.includes('placeholder'));

  assert.equal(await main(['numbers'], ctx), 0);
  assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), readme, 'a second run changes nothing');
});

test('a repeated step or unit is a problem; a fix merged without gate OK is not counted as merged', () => {
  const report = fixtureReport();
  report.broke.repeatedSteps = 1;
  report.broke.repeatedUnits = 2;
  report.fixed.push({ repo: 'a/b', group: 't', attempts: 1, qualityGate: 'ERROR' });
  const numbers = collectNumbers(report, []);
  assert.deepEqual(numberProblems(numbers), ['repeated steps: 1', 'repeated units: 2']);
  assert.equal(numbers.merged.length, 1);
  assert.deepEqual(numbers.night, { start: null, end: null, hoursUnattended: 0 });
  assert.match(renderNumbers(numbers), /^- The night has not run yet\./);
  assert.doesNotMatch(renderNumbers({ ...numbers, merged: [], refused: [], sonarFixed: [] }), /\| Rule \|/);
});

test('a Node-offset group left unconfirmed (libfaketime missing) is not a counted time bomb; the README says so', () => {
  const report = fixtureReport();
  report.dismissed = [];
  report.found.push({ repo: 'a/c', group: 'x.test.js@2027-01-01', testIds: ['x'], firstFailingDate: '2027-01-01T00:00:00.000Z', daysOfWarning: 9, tonight: true, unconfirmed: 'libfaketime missing' });
  const numbers = collectNumbers(report, []);
  assert.deepEqual([numbers.timeBombs.length, numbers.repos.withBombs, numbers.unconfirmed], [2, 2, 1]);
  const text = renderNumbers(numbers);
  assert.match(text, /- Found under the Node Date offset but not confirmed \(libfaketime missing\), not counted as time bombs: 1\./);
  assert.match(text, /- False alarms dismissed \(not time bombs\): 0 \(0 clock-shim artifacts, 0 clock-sensitive\)\./);
});

test('a report.json from an older version or a minimal one still gives numbers, with what it could not read counted', async () => {
  const root = setup();
  const old = {
    repos: { checked: 2 },
    found: [{ repo: 'a/a', group: 'g', testIds: ['t'], firstFailingDate: '2027-01-01T00:00:00.000Z', daysOfWarning: 10 }, { repo: 'a/a', group: 'h' }],
    fixed: [{ repo: 'a/a', group: 'g', attempts: 1, pr: { number: 1, url: 'https://github.com/us/a/pull/1' }, qualityGate: 'OK' }, 'x'],
  };
  writeFileSync(join(root, 'runs', 'report.json'), JSON.stringify(old));
  const ctx = { root, env: {}, out: () => undefined };
  assert.equal(await main(['numbers'], ctx), 0);
  const numbers = JSON.parse(readFileSync(join(root, 'numbers.json'), 'utf8')) as Numbers;
  assert.deepEqual([numbers.repos, numbers.timeBombs.length, numbers.merged.length, numbers.unreadableRecords], [{ checked: 2, cannotRun: 0, withBombs: 1, couldNotSetUp: [] }, 1, 1, 2]);
  assert.deepEqual(numbers.dismissed, []);
  assert.ok(readFileSync(join(root, 'README.md'), 'utf8').includes('- Records the report could not read (skipped): 2.'));

  writeFileSync(join(root, 'runs', 'report.json'), JSON.stringify({ generatedAt: '2026-12-22T07:24:00.000Z', opening: 'x', error: 'boom' }));
  assert.equal(await main(['numbers'], ctx), 0);
  assert.equal((JSON.parse(readFileSync(join(root, 'numbers.json'), 'utf8')) as Numbers).timeBombs.length, 0);
});

test('the README needs both markers in order; a missing report is named', async () => {
  assert.throws(() => replaceSection('no markers', 'x'), /needs <!-- numbers:start --> followed by <!-- numbers:end -->/);
  assert.throws(() => replaceSection(`${END_MARKER}\n${START_MARKER}`, 'x'), /needs/);
  assert.equal(replaceSection(`a${START_MARKER}old${END_MARKER}b`, 'new'), `a${START_MARKER}\nnew\n${END_MARKER}b`);
  const lines: string[] = [];
  const root = mkdtempSync(join(tmpdir(), 'tbn-numbers-'));
  assert.equal(await main(['numbers'], { root, env: {}, out: (line) => lines.push(line) }), 1);
  assert.match(lines[0], /^error: .*report\.json is missing: run "node src\/cli\.ts report" first$/);
});
