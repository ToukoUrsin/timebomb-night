import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import { runRepo } from '../src/crew.ts';
import { Ledger } from '../src/ledger.ts';
import { createRunLog, type LogEvent } from '../src/log.ts';
import { collectReport, fallbackOpening, honestOpening, readEvents, readReportJson, renderMarkdown, replayProblems, reportFacts, writeReport } from '../src/report.ts';
import { FIX_FILES, GATE_PATH, JOB, SONAR_PROJECT, fakeModel, fakeTools } from './fixtures/fake-crew.ts';

const NOW = () => new Date('2026-12-21T07:24:00Z');

async function nightDone() {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-report-'));
  const ledger = new Ledger({ dir: join(dir, 'state') });
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  await runRepo(JOB, { ledger, log, tools: fakeTools(join(dir, 'calls.txt')), now: () => new Date('2026-12-20T23:00:00Z') });
  return { dir, ledger, log };
}

const saying = (content: string): ModelProvider => ({ id: 'liar', supports: ['text'], generate: async () => ({ content }) });

test('the report says exactly what the ledger holds: found, fixed, refused, flaky, no repeats', async () => {
  const { dir, ledger, log } = await nightDone();
  const written = await writeReport({ ledger, eventsPath: log.eventsPath, dir: join(dir, 'runs'), log, now: NOW });
  const { data } = written;
  assert.ok(data);
  assert.equal(data.unreadableRecords, 0);
  assert.deepEqual(data.repos, { checked: 1, done: 1, failed: [], unfinished: [], cannotRun: [], couldNotSetUp: [] });
  assert.deepEqual(data.found.map((b) => [b.group, b.testIds, b.firstFailingDate, b.daysOfWarning, b.tonight]), [
    ['test/a.js@2027-01-01', ['test/a.js::t1'], '2026-12-31T00:00:00.000Z', 10, true],
    ['test/b.js@2027-01-01', ['test/b.js::t2'], '2026-12-31T00:00:00.000Z', 10, true],
    ['test/c.js@2038-01-19', ['test/c.js::t4'], '2038-01-18T00:00:00.000Z', 4046, false],
  ]);
  assert.deepEqual(data.fixed, [{ repo: JOB.repo, group: 'test/a.js@2027-01-01', attempts: 1, pr: { number: 7, url: 'https://github.com/us/pki.js/pull/7' }, qualityGate: 'OK', sonarProject: SONAR_PROJECT, files: FIX_FILES, gatePath: GATE_PATH }]);
  assert.deepEqual(data.refused.map((b) => [b.group, b.rule, b.attempts]), [['test/b.js@2027-01-01', 'b policy date-bump', 2]]);
  assert.deepEqual(data.undecided, []);
  assert.deepEqual(data.notTonight.map((b) => b.group), ['test/c.js@2038-01-19']);
  assert.deepEqual(data.broke, { stops: 0, resumes: 0, repeatedSteps: 0, reusedUnits: 0, repeatedUnits: 0, modelFallbacks: 2, flaky: [{ repo: JOB.repo, testId: 't3' }] });
  assert.equal(written.opening, fallbackOpening(data)); // no model: the code-written opening

  const md = readFileSync(written.markdownPath, 'utf8');
  assert.match(md, /^# Morning report, 2026-12-21/);
  assert.match(md, /## At a glance\n\n- \*\*3 time bombs confirmed in 1 repo\*\*\n- \*\*1 fix merged\*\*\n  - \[acme\/pki\.js test\/a\.js@2027-01-01\]\(https:\/\/github\.com\/us\/pki\.js\/pull\/7\)\n/);
  assert.match(md, /- \*\*1 fix refused\*\*\n  - acme\/pki\.js test\/b\.js@2027-01-01: policy date-bump at test\/a\.js:4\n/);
  assert.match(md, /## Time bombs \(3\)[\s\S]*\| Merged \| acme\/pki\.js \| test\/a\.js@2027-01-01 \| 2026-12-31 \| 10 \| https:\/\/github\.com\/us\/pki\.js\/pull\/7 \| OK \| changed src\/cert\.js \+2 -1 \|\n\| Refused \| acme\/pki\.js \| test\/b\.js@2027-01-01 [\s\S]*\n\| Found \| acme\/pki\.js \| test\/c\.js@2038-01-19 /);
  assert.match(md, /## What went wrong\n\nNothing interrupted the night\./);
  assert.match(md, /The clocks went forward on 1 repo and 3 time bomb groups went off\./);
  assert.ok(md.includes(`| acme/pki.js | test/a.js@2027-01-01 | https://github.com/us/pki.js/pull/7 | OK | ${SONAR_PROJECT} | src/cert.js +2 -1 | ${GATE_PATH} |`));
  assert.ok(md.includes('| acme/pki.js | test/b.js@2027-01-01 | b policy date-bump | policy date-bump at test/a.js:4 | none | none | not recorded |'));
  assert.match(md, /## Found, not fixed tonight[\s\S]*\| acme\/pki\.js \| test\/c\.js@2038-01-19 \| 1 \| 2038-01-18 \| 4046 \|/);
  assert.match(md, /Flaky tests dropped: t3 \(acme\/pki\.js\)/);
  assert.match(md, /## How the clock was moved\n\n- In Node suites the crew moves JavaScript's Date[\s\S]*moved only under libfaketime/);
  assert.deepEqual(JSON.parse(readFileSync(written.jsonPath, 'utf8')), { ...data, opening: written.opening });
});

test('an empty ledger gives a report that claims nothing', () => {
  const ledger = new Ledger({ dir: mkdtempSync(join(tmpdir(), 'tbn-report-')) });
  const data = collectReport(ledger, [], NOW());
  assert.equal(data.found.length + data.fixed.length + data.refused.length, 0);
  assert.equal(fallbackOpening(data), 'The clocks went forward on 0 repos and 0 time bomb groups went off. 0 fixes passed every gate and got merged; 0 did not. The process was stopped 0 times and repeated 0 steps.');
});

test('the Reporter writes the opening, but a number not in the facts brings back the fallback', async () => {
  const { dir, ledger, log } = await nightDone();
  const options = { ledger, eventsPath: log.eventsPath, dir: join(dir, 'runs'), now: NOW };
  const good = await writeReport({ ...options, model: fakeModel(join(dir, 'calls.txt')) });
  assert.equal(good.opening, 'notes from reporter');
  const honest = await writeReport({ ...options, model: saying('Found 3 bomb groups, fixed 1. One said no. Coffee.') });
  assert.equal(honest.opening, 'Found 3 bomb groups, fixed 1. One said no. Coffee.');
  const liar = await writeReport({ ...options, model: saying('We fixed 99 bombs. Wow. Really.') });
  assert.ok(liar.data);
  assert.equal(liar.opening, fallbackOpening(liar.data));
  assert.match(reportFacts(liar.data), /soonest time bomb: test\/a\.js@2027-01-01 in acme\/pki\.js, 10 days of warning/);
  assert.equal(honestOpening('  ', 'a: 1', 'fallback'), 'fallback');
});

test('events: a cut-off line is skipped; stops, resumes and repeated work are counted', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'tbn-events-')), 'events.jsonl');
  const event = (role: string, data: Record<string, unknown>): LogEvent => ({ ts: '2026-12-21T03:12:00.000Z', role, message: 'm', data });
  const lines = [
    event('traveller', { repo: 'a/a', step: 'traveller', event: 'step.finished' }),
    event('system', { event: 'stopped' }),
    event('crew', { repo: 'a/a', event: 'resume', step: 3 }),
    event('traveller', { repo: 'a/a', step: 'traveller', event: 'step.finished' }),
    event('gatekeeper', { repo: 'a/a', group: 't1', status: 'fixed' }),
    event('gatekeeper', { repo: 'a/a', group: 't1', status: 'fixed' }),
    event('model', { agent: 'reporter', fallback: false, inputTokens: 100, outputTokens: 20, costUsd: 0.01 }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u1' }),
    event('traveller', { repo: 'a/a', event: 'unit.reused', unit: 'u1' }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u2' }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u2', redo: 'its result was gone' }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u3' }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u3' }),
  ];
  appendFileSync(path, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n{"ts":"2026-12-21T03:1`);
  const events = readEvents(path);
  assert.equal(events.length, lines.length);
  assert.deepEqual(replayProblems(events), ['a/a step traveller finished 2 times', 'a/a t1 decided 2 times', 'unit u3 2 times']);
  const data = collectReport(new Ledger({ dir: join(path, '..', 'state') }), events, NOW());
  const { stops, resumes, repeatedSteps, reusedUnits, repeatedUnits } = data.broke;
  assert.deepEqual([stops, resumes, repeatedSteps, reusedUnits, repeatedUnits], [1, 1, 2, 1, 1]);
  assert.deepEqual(data.cost, { modelCalls: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.01 });
  assert.deepEqual(readEvents(join(path, '..', 'missing.jsonl')), []);
});

/** A ledger written partly by an older version: some records lack fields, some are not records at all. */
function olderLedger(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-old-ledger-'));
  mkdirSync(join(dir, 'jobs'));
  writeFileSync(join(dir, 'jobs', 'a_a.json'), JSON.stringify({ repo: 'a/a', status: 'done', step: 7, updatedAt: 'x' }));
  writeFileSync(join(dir, 'jobs', 'old.json'), JSON.stringify({ name: 'b/b' }));
  writeFileSync(join(dir, 'jobs', 'cut.json'), '{"repo": "c/');
  const valid = { group: 'test/a.js@2027-01-01', testIds: ['test/a.js::t1'], firstFailingDate: '2026-12-31T00:00:00.000Z', daysOfWarning: 10 };
  writeFileSync(join(dir, 'keys.json'), JSON.stringify({
    'found:a/a': [valid, { group: 'test/b.js@2027-01-01' }, null],
    'found:b/b': 'not a list',
    'outcome:a/a': { repo: 'a/a', group: valid.group, status: 'fixed', attempts: 1, pr: { number: 1, url: 'https://github.com/us/a/pull/1' }, qualityGate: 'OK' },
    'outcome:old': { repo: 'a/a', group: 'test/b.js@2027-01-01' },
    'outcome:junk': 'fixed',
    'flaky:a/a': ['t9', 3],
  }));
  return dir;
}

test('a ledger with unknown or partial records: they are skipped and counted, the rest is reported', async () => {
  const dir = olderLedger();
  const written = await writeReport({ ledger: new Ledger({ dir }), eventsPath: join(dir, 'none.jsonl'), dir: join(dir, 'runs'), now: NOW });
  const { data } = written;
  assert.ok(data);
  assert.equal(data.unreadableRecords, 8);
  assert.deepEqual(data.repos, { checked: 1, done: 1, failed: [], unfinished: [], cannotRun: [], couldNotSetUp: [] });
  assert.deepEqual(data.found.map((b) => [b.repo, b.group, b.tonight]), [['a/a', 'test/a.js@2027-01-01', true]]);
  assert.deepEqual(data.fixed.map((b) => [b.group, b.pr?.url, b.qualityGate]), [['test/a.js@2027-01-01', 'https://github.com/us/a/pull/1', 'OK']]);
  assert.deepEqual(data.broke.flaky, [{ repo: 'a/a', testId: 't9' }]);
  assert.match(reportFacts(data), /records the report could not read: 8/);
  assert.match(readFileSync(written.markdownPath, 'utf8'), /Records the report could not read \(written by another version, or cut short; skipped\): 8/);
  assert.deepEqual(readReportJson(JSON.parse(readFileSync(written.jsonPath, 'utf8'))), { ...data, unreadableRecords: 8 });
});

test('a report that cannot be written in full is logged and leaves a minimal report instead of failing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-report-error-'));
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  // The events path is a folder, so reading the events fails.
  const written = await writeReport({ ledger: new Ledger({ dir: join(dir, 'state') }), eventsPath: dir, dir: join(dir, 'runs'), log, now: NOW });
  assert.equal(written.data, null);
  assert.match(written.opening, /^The morning report could not be written in full \(EISDIR/);
  const json = JSON.parse(readFileSync(written.jsonPath, 'utf8'));
  assert.deepEqual(Object.keys(json), ['generatedAt', 'opening', 'error']);
  assert.equal(readFileSync(written.markdownPath, 'utf8'), `# Morning report, 2026-12-21\n\n${written.opening}\n`);
  assert.ok(readEvents(log.eventsPath).some((e) => e.data?.event === 'report.error'));
  const minimal = readReportJson(json);
  assert.equal(minimal.found.length + minimal.fixed.length + minimal.repos.checked + minimal.unreadableRecords, 0);
});

test('report.json of any shape reads as a report: missing parts are empty, unreadable items are counted', () => {
  const data = readReportJson({ repos: { checked: 2, cannotRun: 'x' }, found: [{ repo: 'a/a' }], refused: [{ repo: 'a/a', group: 'g', rule: 'b policy' }], broke: { stops: 'three' }, unreadableRecords: 1 });
  assert.deepEqual(data.repos, { checked: 2, done: 0, failed: [], unfinished: [], cannotRun: [], couldNotSetUp: [] });
  assert.deepEqual(data.refused, [{ repo: 'a/a', group: 'g', attempts: 0, rule: 'b policy', reason: undefined }]);
  assert.equal(data.broke.stops, 0);
  assert.equal(data.unreadableRecords, 3);
  assert.equal(readReportJson(null).generatedAt, '');
});

const SONAR_TRACE = [
  'the gate could not finish: sonar-scanner failed (exit 1): at org.sonar.scanner.bootstrap.ScannerMain.main(ScannerMain.java:64)',
  '[INFO] Sensor JavaScript/TypeScript analysis [javascript]',
  'Caused by: org.sonar.plugins.javascript.nodejs.NodeCommandException: Failed to start the bridge server (300s timeout)',
  'at org.sonar.plugins.javascript.nodejs.NodeCommand.start(NodeCommand.java:77)',
].join(' | ');
const NPM_LOG = `npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree\n${'npm error peer dep\n'.repeat(20)}`;

test('long reasons are short in the report and the markdown; the full text is kept in report.json as "detail"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-report-brief-'));
  mkdirSync(join(dir, 'jobs'));
  writeFileSync(join(dir, 'jobs', 'b_b.json'), JSON.stringify({ repo: 'b/b', status: 'cannot-run', step: 2, updatedAt: 'x', detail: { reason: NPM_LOG } }));
  writeFileSync(join(dir, 'keys.json'), JSON.stringify({
    'outcome:a/a': { repo: 'expressjs/session', group: 'test/session.js@2027-01-01', status: 'refused', attempts: 1, rule: 'error', reason: SONAR_TRACE },
  }));
  const written = await writeReport({ ledger: new Ledger({ dir }), eventsPath: join(dir, 'none.jsonl'), dir: join(dir, 'runs'), now: NOW });
  const short = 'the gate could not finish: sonar-scanner failed (exit 1): NodeCommandException: Failed to start the bridge server (300s timeout)';
  assert.deepEqual(written.data?.refused.map((r) => [r.reason, r.detail]), [[short, SONAR_TRACE]]);
  assert.deepEqual(written.data?.repos.cannotRun, [{ repo: 'b/b', reason: 'npm error code ERESOLVE: ERESOLVE unable to resolve dependency tree', detail: NPM_LOG }]);
  const md = readFileSync(written.markdownPath, 'utf8');
  assert.ok(md.includes(`| ${short} |`));
  assert.ok(md.includes('b/b (npm error code ERESOLVE: ERESOLVE unable to resolve dependency tree)'));
  assert.ok(!md.includes('ScannerMain') && !md.includes('peer dep'));
  const json = JSON.parse(readFileSync(written.jsonPath, 'utf8'));
  assert.equal(json.refused[0].detail, SONAR_TRACE);
  assert.deepEqual(readReportJson(json).refused, written.data?.refused);
});

/** A dismissed record of expressjs/session test/session.js at a date; its commands name the date. */
const dismissedAt = (date: string, testIds = ['a', 'b']) => ({
  repo: 'expressjs/session', file: 'test/session.js', date: `${date}T00:00:00.000Z`, testIds,
  nodeCommand: `TBN_NOW=${date} node --test test/session.js`, faketimeCommand: `FAKETIME='@${date}' node --test test/session.js`, reason: 'passed under libfaketime',
});

test('the Dismissed table has one row per repo and test file, with its dates and the earliest date\'s commands listed under it', () => {
  const dismissed = [dismissedAt('2038-01-19'), dismissedAt('2027-01-01'), dismissedAt('2030-01-01', ['b', 'c']), dismissedAt('2028-02-29'),
    { ...dismissedAt('2027-01-01'), repo: 'a/a', file: '', nodeCommand: 'npm test', faketimeCommand: 'faketime npm test' }];
  const data = readReportJson({ generatedAt: '2026-12-21T07:24:00Z', dismissed });
  assert.equal(data.dismissed.length, 5, 'report.json keeps every date');
  const md = renderMarkdown(data, 'Opening.');
  assert.ok(md.includes('## Dismissed: not dated time bombs (2)'));
  assert.ok(md.includes('| Repo | Test file | Dates checked | Tests | Why |'));
  assert.ok(md.includes('| expressjs/session | test/session.js | 2027-01-01, 2028-02-29, 2030-01-01, 2038-01-19 | 3 | passed under libfaketime |'));
  assert.ok(md.includes('| a/a | the suite | 2027-01-01 | 2 | passed under libfaketime |'));
  assert.equal(md.match(/test\/session\.js/g)?.length, 5, 'the time bombs row, the row, the list entry and its two commands');
  assert.ok(md.includes([
    '- expressjs/session test/session.js, 2027-01-01',
    '  - Node offset: `TBN_NOW=2027-01-01 node --test test/session.js`',
    "  - libfaketime: `FAKETIME='@2027-01-01' node --test test/session.js`",
  ].join('\n')));
  assert.ok(!md.includes('2038-01-19 node'));
});

test('an exit-code suite\'s group reads back as suite-level and is marked so in every table', () => {
  const found = { repo: 'a/a', group: 'npm test@2027-01-01', testIds: ['npm test'], firstFailingDate: '2026-12-31T00:00:00.000Z', daysOfWarning: 10, suiteLevel: true };
  const data = readReportJson({ generatedAt: '2026-12-21T07:24:00Z', found: [found], refused: [{ repo: 'a/a', group: 'npm test@2027-01-01', suiteLevel: true, rule: 'b policy' }] });
  assert.equal(data.found[0].suiteLevel, true);
  assert.equal(data.refused[0].suiteLevel, true);
  const md = renderMarkdown(data, 'Opening.');
  assert.ok(md.includes('| a/a | npm test@2027-01-01 (suite-level) | suite-level | 2026-12-31 | 10 |'));
  assert.ok(md.includes('| a/a | npm test@2027-01-01 (suite-level) | b policy |'));
});
