import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import { runRepo } from '../src/crew.ts';
import { END_MARKER, START_MARKER, type Numbers } from '../src/numbers.ts';
import { Ledger } from '../src/ledger.ts';
import { createRunLog, type LogEvent } from '../src/log.ts';
import { collectReport, morningOpening, readEvents, readReportJson, renderMarkdown, replayProblems, writeReport } from '../src/report.ts';
import { FIX_FILES, GATE_PATH, JOB, SONAR_PROJECT, fakeTools } from './fixtures/fake-crew.ts';

const NOW = () => new Date('2026-12-21T07:24:00Z');

async function nightDone() {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-report-'));
  const ledger = new Ledger({ dir: join(dir, 'state') });
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  await runRepo(JOB, { ledger, log, tools: fakeTools(join(dir, 'calls.txt')), now: () => new Date('2026-12-20T23:00:00Z') });
  return { dir, ledger, log };
}


test('the report says exactly what the ledger holds: found, fixed, refused, flaky, no repeats', async () => {
  const { dir, ledger, log } = await nightDone();
  const written = await writeReport({ ledger, eventsPath: log.eventsPath, dir: join(dir, 'runs'), log, now: NOW });
  const { data } = written;
  assert.ok(data);
  assert.equal(data.unreadableRecords, 0);
  assert.deepEqual(data.repos, { checked: 1, done: 1, failed: [], failedReasons: [], unfinished: [], cannotRun: [], couldNotSetUp: [] });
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
  assert.equal(written.opening, [
    'We checked 1 repo; 0 repos could not be set up tonight.',
    'We confirmed 3 time bomb groups in 1 repo, merged 1 fix, refused 1 and dismissed 0 false alarms (0 clock-shim artifacts, 0 clock-sensitive).',
    'The process stopped 0 times and resumed 0 times; the soonest confirmed time bomb is test/a.js in acme/pki.js, first failing on 2026-12-31, with 10 days of warning.',
  ].join(' '));

  const md = readFileSync(written.markdownPath, 'utf8');
  assert.match(md, /^# Morning report, 2026-12-21/);
  assert.match(md, /## At a glance\n\n- \*\*3 time bombs confirmed in 1 repo\*\*\n- \*\*1 fix merged\*\*\n  - \[acme\/pki\.js test\/a\.js@2027-01-01\]\(https:\/\/github\.com\/us\/pki\.js\/pull\/7\)\n/);
  assert.match(md, /- \*\*1 fix refused\*\*\n  - acme\/pki\.js test\/b\.js@2027-01-01: policy date-bump at test\/a\.js:4\n/);
  assert.match(md, /## Time bombs \(3\)[\s\S]*\| Merged \| acme\/pki\.js \| test\/a\.js@2027-01-01 \| 2026-12-31 \| 10 \| https:\/\/github\.com\/us\/pki\.js\/pull\/7 \| OK \| changed src\/cert\.js \+2 -1 \|\n\| Refused \| acme\/pki\.js \| test\/b\.js@2027-01-01 [\s\S]*\n\| Found \| acme\/pki\.js \| test\/c\.js@2038-01-19 /);
  assert.match(md, /## What went wrong\n\nNothing interrupted the night\./);
  assert.ok(md.includes(`\n\n${written.opening}\n\n## At a glance`));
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
  assert.equal(morningOpening(data), 'We checked 0 repos; 0 repos could not be set up tonight. We confirmed 0 time bomb groups in 0 repos, merged 0 fixes, refused 0'
    + ' and dismissed 0 false alarms (0 clock-shim artifacts, 0 clock-sensitive). The process stopped 0 times and resumed 0 times; no confirmed time bomb is waiting.');
});

test('the opening counts as "At a glance" does: dismissals once per repo, file and reason; the soonest bomb is never a dismissed one', () => {
  const record = (repo: string, file: string, date: string, reason: string) =>
    ({ repo, file, date: `${date}T00:00:00.000Z`, testIds: ['t'], nodeCommand: 'node', faketimeCommand: 'faketime', reason });
  const shim = 'failed only under the Node Date offset';
  const sensitive = 'clock-sensitive: fails at any date after today, not a dated bomb';
  const found = (repo: string, group: string, firstFailingDate: string, daysOfWarning: number) => ({ repo, group, testIds: ['t'], firstFailingDate, daysOfWarning });
  const data = readReportJson({
    generatedAt: '2026-12-21T07:24:00Z',
    repos: { checked: 39, couldNotSetUp: [{ repo: 'x/x', reason: 'no disk space' }] },
    found: [found('expressjs/session', 'test/session.js@2026-12-22', '2026-12-22T00:00:00.000Z', 1), found('a/a', 'test/a.js@2027-01-01', '2027-01-01T00:00:00.000Z', 11)],
    fixed: [{ repo: 'a/a', group: 'test/a.js@2027-01-01', attempts: 1, qualityGate: 'OK' }],
    dismissed: [
      record('expressjs/session', 'test/session.js', '2026-12-22', shim), record('expressjs/session', 'test/session.js', '2027-01-01', shim),
      record('expressjs/session', 'test/session.js', '2038-01-19', shim), record('b/b', 'test/b.js', '2027-01-01', sensitive),
      record('b/b', 'test/b.js', '2028-02-29', sensitive), record('b/b', 'test/b.js', '2027-01-01', shim),
    ],
    broke: { stops: 37, resumes: 52, repeatedSteps: 52 },
  });
  const opening = morningOpening(data);
  assert.equal(opening, [
    'We checked 39 repos; 1 repo could not be set up tonight.',
    'We confirmed 1 time bomb group in 1 repo, merged 1 fix, refused 0 and dismissed 3 false alarms (2 clock-shim artifacts, 1 clock-sensitive).',
    'The process stopped 37 times and resumed 52 times; the soonest confirmed time bomb is test/a.js in a/a, first failing on 2027-01-01, with 11 days of warning.',
  ].join(' '));
  const md = renderMarkdown(data, opening);
  assert.ok(md.includes('- **3 false alarms dismissed (2 clock-shim artifacts, 1 clock-sensitive)**'));
  assert.ok(md.includes('## Dismissed: not dated time bombs (3)'));
  assert.match(md, /\| Dismissed \| expressjs\/session \| test\/session\.js \| 2026-12-22 \| dismissed \|/);
  assert.match(md, /## Found \(2\)[\s\S]*\| expressjs\/session \| test\/session\.js@2026-12-22 \| 1 \| 2026-12-22 \| dismissed \|/);
  assert.doesNotMatch(md, /\| 1 \| https|1 day of warning/);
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
  assert.deepEqual(data.repos, { checked: 1, done: 1, failed: [], failedReasons: [], unfinished: [], cannotRun: [], couldNotSetUp: [] });
  assert.deepEqual(data.found.map((b) => [b.repo, b.group, b.tonight]), [['a/a', 'test/a.js@2027-01-01', true]]);
  assert.deepEqual(data.fixed.map((b) => [b.group, b.pr?.url, b.qualityGate]), [['test/a.js@2027-01-01', 'https://github.com/us/a/pull/1', 'OK']]);
  assert.deepEqual(data.broke.flaky, [{ repo: 'a/a', testId: 't9' }]);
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
  assert.deepEqual(data.repos, { checked: 2, done: 0, failed: [], failedReasons: [], unfinished: [], cannotRun: [], couldNotSetUp: [] });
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

// ---------- after regates, rechecks and watch-mode re-runs (the Fly machine's night of 2026-12-22) ----------

const PKI = 'PeculiarVentures/PKI.js';
const COOKIE = 'salesforce/tough-cookie';
const merged = (repo: string, group: string, n: number, commit: string) => ({
  kind: 'decision', repo, group, status: 'fixed', attempts: 1, pr: { number: n, url: `https://github.com/ToukoUrsin/${repo.split('/')[1]}/pull/${n}` }, qualityGate: 'OK', commit, build: 'b1',
});
const foundAt = (group: string) => ({ group, testIds: [group], firstFailingDate: '2026-12-31T00:00:00.000Z', daysOfWarning: 9 });

/** A data root whose ledger lost its outcome records (cleaned up by a regate) but kept the history, as on the machine. */
function regatedNight() {
  const root = mkdtempSync(join(tmpdir(), 'tbn-regated-'));
  const ledger = new Ledger({ dir: join(root, 'state') });
  ledger.mark(`found:${PKI}`, [foundAt('constraints.spec.ts@2027-01-01'), foundAt('pkits.spec.ts@2038-01-19')]);
  ledger.saveJob(PKI, { status: 'done', step: 7 });
  ledger.saveJob(COOKIE, { status: 'failed', step: 2, detail: { error: 'workflow failed' } });
  for (const record of [
    merged(PKI, 'constraints.spec.ts@2027-01-01', 2, 'aaaaaaa1'),
    merged(PKI, 'pkits.spec.ts@2038-01-19', 3, 'aaaaaaa1'),
    { kind: 'decision', repo: PKI, group: 'pkits.spec.ts@2038-01-19', status: 'refused', attempts: 1, rule: 'b policy', reason: 'date-bump', commit: 'aaaaaaa1' },
    { kind: 'dismissed', repo: 'expressjs/session', file: 'test/session.js', date: '2027-01-01T00:00:00.000Z', testIds: ['t'], nodeCommand: 'n', faketimeCommand: 'f', reason: 'failed only under the Node Date offset' },
    { kind: 'decision', repo: 'a/gone', group: 'old@2027-01-01', status: 'refused', attempts: 1, rule: 'error', reason: 'x' },
    { kind: 'dropped', repo: 'a/gone', group: 'old@2027-01-01' },
    { kind: 'decision', repo: PKI, group: 'constraints.spec.ts@2027-01-01', status: 'refused', attempts: 1, rule: 'b policy', reason: 'date-bump', commit: 'bbbbbbb2' },
    merged(COOKIE, 'lib/__tests__/ietf.spec.ts@2028-02-29', 1, 'ccccccc3'),
    { kind: 'finished', repo: COOKIE },
  ]) ledger.append(record);
  const log = createRunLog({ dir: join(root, 'runs'), nightDate: '2026-12-22' });
  log.write('crew', `${COOKIE}: recheck for build b1: done`, { event: 'retry.done', repo: COOKIE, attempt: 1, result: 'done', recheck: 'b1', error: 'workflow failed\nstack' });
  return { root, ledger, log };
}

test('the latest decision per group and commit comes from the ledger history; a re-run at a new commit never hides a merge', () => {
  const { ledger, log } = regatedNight();
  const data = collectReport(ledger, readEvents(log.eventsPath), NOW());
  assert.deepEqual(data.fixed.map((f) => [f.repo, f.group, f.pr?.url, f.qualityGate, f.commit]), [
    [PKI, 'constraints.spec.ts@2027-01-01', 'https://github.com/ToukoUrsin/PKI.js/pull/2', 'OK', 'aaaaaaa1'],
    [COOKIE, 'lib/__tests__/ietf.spec.ts@2028-02-29', 'https://github.com/ToukoUrsin/tough-cookie/pull/1', 'OK', 'ccccccc3'],
  ]);
  assert.deepEqual(data.refused.map((r) => [r.group, r.commit]), [['pkits.spec.ts@2038-01-19', 'aaaaaaa1'], ['constraints.spec.ts@2027-01-01', 'bbbbbbb2']],
    'a later decision at the same commit wins; a dropped group is gone');
  assert.deepEqual(data.dismissed.map((d) => [d.repo, d.file]), [['expressjs/session', 'test/session.js']]);
  assert.deepEqual(data.undecided, []);
  const md = renderMarkdown(data, 'Opening.');
  assert.ok(md.includes(`| ${PKI} | constraints.spec.ts@2027-01-01 at aaaaaaa | https://github.com/ToukoUrsin/PKI.js/pull/2 | OK |`));
  assert.ok(md.includes(`| ${PKI} | constraints.spec.ts@2027-01-01 at bbbbbbb | b policy |`));
});

test('a repo that failed and later finished a recheck is done, its earlier failure kept under retries', () => {
  const { ledger, log } = regatedNight();
  const data = collectReport(ledger, readEvents(log.eventsPath), NOW());
  assert.deepEqual(data.repos, { checked: 2, done: 2, failed: [], failedReasons: [], unfinished: [], cannotRun: [], couldNotSetUp: [] });
  assert.deepEqual(data.retries, [{ repo: COOKIE, attempt: 1, result: 'done', recheck: 'b1', before: 'workflow failed' }]);
  assert.match(renderMarkdown(data, 'Opening.'), /salesforce\/tough-cookie recheck for build b1: done \(before: workflow failed\)/);

  const silent = collectReport(ledger, [], NOW());
  assert.deepEqual(silent.repos.failed, [], 'the history alone says it finished');
  assert.deepEqual(silent.retries, [{ repo: COOKIE, attempt: 1, result: 'done', before: 'workflow failed' }]);
});

const SESSION = 'expressjs/session';
const CRONITER = 'pallets-eco/croniter';
const dismissal = (repo: string, file: string, reason: string) =>
  ({ repo, file, date: '2027-01-01T00:00:00.000Z', testIds: [`${file}::t`], nodeCommand: 'node', faketimeCommand: 'faketime', reason });

/** The shapes of the real ledger: refusals of groups whose test files were dismissed later, failed and cannot-run repos. */
function supersededNight() {
  const { root, ledger, log } = regatedNight();
  ledger.mark(`found:${SESSION}`, [foundAt('test/session.js@2027-01-01')]);
  ledger.mark(`found:${CRONITER}`, [foundAt('src/croniter/tests/test_croniter.py@2027-01-01')]);
  ledger.append({ kind: 'decision', repo: SESSION, group: 'test/session.js@2027-01-01', status: 'refused', attempts: 1, rule: 'error', reason: 'sonar-scanner failed', commit: 'ddddddd4' });
  ledger.append({ kind: 'dismissed', ...dismissal(SESSION, 'test/session.js', 'failed only under the Node Date offset') });
  ledger.mark(`outcome:${CRONITER}:src/croniter/tests/test_croniter.py@2027-01-01`, { repo: CRONITER, group: 'src/croniter/tests/test_croniter.py@2027-01-01', status: 'refused', attempts: 1 });
  ledger.mark(`dismissed:${CRONITER}`, [dismissal(CRONITER, 'src/croniter/tests/test_croniter.py', 'clock-sensitive: fails at any date after today, not a dated bomb')]);
  ledger.saveJob('garrytan/gstack', { status: 'failed', step: 2, detail: { error: 'install failed: bun not found\nstack' } });
  ledger.saveJob('sdispater/pendulum', { status: 'cannot-run', step: 3, detail: { reason: 'the runner gave no results (crashed): rust missing' } });
  return { root, ledger, log };
}

test('a dismissal of a repo and test file supersedes the earlier refusals of its groups; counts read only confirmed, not dismissed bombs', () => {
  const { ledger, log } = supersededNight();
  const data = collectReport(ledger, readEvents(log.eventsPath), NOW());
  assert.deepEqual(data.refused.map((r) => [r.repo, r.group]), [[PKI, 'pkits.spec.ts@2038-01-19'], [PKI, 'constraints.spec.ts@2027-01-01']]);
  assert.ok(!data.refused.some((r) => r.repo === SESSION || r.repo === CRONITER), 'the dismissals win over the earlier refusals');
  assert.deepEqual(data.undecided, []);
  assert.deepEqual(data.dismissed.map((d) => d.repo).sort(), [SESSION, CRONITER].sort());
  const md = renderMarkdown(data, morningOpening(data));
  assert.match(md, /We confirmed 2 time bomb groups in 1 repo, merged 2 fixes, refused 2 and dismissed 2 false alarms \(1 clock-shim artifact, 1 clock-sensitive\)\./);
  assert.match(md, /the soonest confirmed time bomb is constraints\.spec\.ts in PeculiarVentures\/PKI\.js, first failing on 2026-12-31, with 9 days of warning\./);
  assert.match(md, /- \*\*2 time bombs confirmed in 1 repo\*\*/);
  assert.doesNotMatch(md, /\| Refused \| expressjs\/session|\| Found \| expressjs\/session|\| Refused \| pallets-eco\/croniter|no reason given/);
  assert.match(md, /\| Dismissed \| expressjs\/session \| test\/session\.js \|/);
  assert.match(md, /- \*\*2 repos could not be set up\*\*\n  - garrytan\/gstack \(install failed: bun not found\)\n  - sdispater\/pendulum \(the runner gave no results \(crashed\): rust missing\)\n/);
});

test('a group decided again after its file was dismissed keeps the decision; the dismissal is gone', () => {
  const { ledger, log } = regatedNight();
  ledger.mark(`found:${SESSION}`, [foundAt('test/session.js@2027-01-01')]);
  ledger.append({ kind: 'dismissed', ...dismissal(SESSION, 'test/session.js', 'failed only under the Node Date offset') });
  ledger.append({ kind: 'decision', repo: SESSION, group: 'test/session.js@2027-01-01', status: 'refused', attempts: 1, rule: 'b policy', reason: 'date-bump' });
  const data = collectReport(ledger, readEvents(log.eventsPath), NOW());
  assert.ok(data.refused.some((r) => r.repo === SESSION));
  assert.deepEqual(data.dismissed, []);
});

test('a ledger written before the history: the decisions and dismissals come from the night log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-logged-'));
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-22' });
  log.write('gatekeeper', `${PKI}: constraints.spec.ts@2027-01-01 fixed and merged (https://github.com/ToukoUrsin/PKI.js/pull/2, quality gate OK, 1 attempt)`,
    { repo: PKI, group: 'constraints.spec.ts@2027-01-01', status: 'fixed' });
  log.write('gatekeeper', 'a/a: g refused', { repo: 'a/a', group: 'g', status: 'refused', rule: 'b policy', reason: 'date-bump' });
  log.write('traveller', 'expressjs/session: test/session.js at 2027-01-01 dismissed: failed only under the Node Date offset',
    { repo: 'expressjs/session', event: 'confirm.dismissed', file: 'test/session.js', date: '2027-01-01T00:00:00.000Z' });
  const data = collectReport(new Ledger({ dir: join(dir, 'state') }), readEvents(log.eventsPath), NOW());
  assert.deepEqual(data.fixed.map((f) => [f.group, f.pr, f.qualityGate]), [['constraints.spec.ts@2027-01-01', { number: 2, url: 'https://github.com/ToukoUrsin/PKI.js/pull/2' }, 'OK']]);
  assert.deepEqual(data.refused.map((r) => [r.group, r.rule, r.reason]), [['g', 'b policy', 'date-bump']]);
  assert.deepEqual(data.dismissed.map((d) => [d.repo, d.file, d.reason]), [['expressjs/session', 'test/session.js', 'failed only under the Node Date offset']]);
});

test('"report" rebuilds report.json and morning-report.md from the ledger after the run; "numbers" reads the same source', async () => {
  const { root } = regatedNight();
  writeFileSync(join(root, 'runs', 'report.json'), JSON.stringify({ generatedAt: '2026-12-22T08:00:00Z', fixed: [], dismissed: [] }));
  writeFileSync(join(root, 'README.md'), `# T\n\n${START_MARKER}\nx\n${END_MARKER}\n`);
  const ctx = { root, env: {}, out: () => undefined, now: NOW };
  assert.equal(await main(['numbers'], ctx), 0);
  const numbers = JSON.parse(readFileSync(join(root, 'numbers.json'), 'utf8')) as Numbers;
  assert.deepEqual(numbers.merged.map((m) => m.pullRequest), ['https://github.com/ToukoUrsin/PKI.js/pull/2', 'https://github.com/ToukoUrsin/tough-cookie/pull/1'], 'not the stale report.json');
  assert.equal(numbers.dismissed.length, 1);

  assert.equal(await main(['report'], ctx), 0);
  const json = readReportJson(JSON.parse(readFileSync(join(root, 'runs', 'report.json'), 'utf8')));
  assert.equal(json.fixed.length, 2);
  assert.equal(json.dismissed.length, 1);
  assert.deepEqual(json.repos.failed, []);
  assert.match(readFileSync(join(root, 'runs', 'morning-report.md'), 'utf8'), /pull\/2/);
});
