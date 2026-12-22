import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_FAKETIME_LIB,
  DETAIL_LINES,
  TODAY,
  cannotRunReason,
  detectBombs,
  EXIT_TAIL_LINES,
  exitResults,
  installTimeoutMs,
  parsePrinted,
  errorSummary,
  suiteFailures,
  DATE_OFFSET_SHIM,
  clockCommandLine,
  clockMode,
  dateOffsetEnv,
  faketimeEnv,
  parseJestJson,
  parseJunitXml,
  parseMochaJson,
  parseResults,
  parseTap,
  runSuite,
  suiteTimeoutMs,
  DISMISS_REASON,
  timeTravel,
  wallClock,
  inFiles,
  pathCandidates,
  testFilePath,
  type SuiteRun,
  type TestResults,
} from '../src/clock.ts';
import type { ProcessRequest, ProcessResult } from '../src/process.ts';

// ---------- test file paths ----------

test('a dotted JUnit classname maps to its module file, dropping the class and method until a file exists', () => {
  assert.deepEqual(pathCandidates('tests.test_parser'), ['tests.test_parser', 'tests/test_parser.py', 'tests.py']);
  assert.deepEqual(pathCandidates('test/cert.js'), ['test/cert.js']);
  assert.deepEqual(pathCandidates('tests/test_parser.py'), ['tests/test_parser.py']);
  const dir = mkdtempSync(join(tmpdir(), 'tbn-paths-'));
  mkdirSync(join(dir, 'src', 'croniter', 'tests'), { recursive: true });
  writeFileSync(join(dir, 'src', 'croniter', 'tests', 'test_croniter.py'), '');
  assert.equal(testFilePath('src.croniter.tests.test_croniter.CroniterTest', dir), 'src/croniter/tests/test_croniter.py');
  assert.equal(testFilePath('src.croniter.tests.test_other', dir), undefined);
  assert.ok(inFiles('src.croniter.tests.test_croniter.CroniterTest::test_init_no_start_time', ['src/croniter/tests/test_croniter.py']));
  assert.ok(!inFiles('tests.test_tz::test_utc', ['tests/test_parser.py']));
});

// ---------- parsers ----------

test('parseMochaJson reads passes, failures and pending, tolerating log noise', () => {
  const report = {
    stats: {},
    passes: [{ fullTitle: 'cert is valid', file: '/w/repo/test/cert.js' }],
    failures: [{ fullTitle: 'cert expires later', file: '/w/repo/test/cert.js' }],
    pending: [{ fullTitle: 'todo' }],
  };
  const results = parseMochaJson(`loading...\n${JSON.stringify(report)}\n`, '/w/repo');
  assert.deepEqual(results, {
    'test/cert.js::cert is valid': 'pass',
    'test/cert.js::cert expires later': 'fail',
    todo: 'skip',
  });
});

test('parseJestJson reads assertion results and a file that failed to load', () => {
  const report = {
    testResults: [
      {
        name: '/w/repo/src/date.test.ts',
        status: 'failed',
        assertionResults: [
          { title: 'adds a day', fullName: 'date adds a day', status: 'passed' },
          { title: 'leap year', ancestorTitles: ['date'], status: 'failed' },
          { title: 'later', fullName: 'date later', status: 'todo' },
        ],
      },
      { name: '/w/repo/src/broken.test.ts', status: 'failed', assertionResults: [] },
    ],
  };
  assert.deepEqual(parseJestJson(JSON.stringify(report), '/w/repo'), {
    'src/date.test.ts::date adds a day': 'pass',
    'src/date.test.ts::date leap year': 'fail',
    'src/date.test.ts::date later': 'skip',
    'src/broken.test.ts::(file)': 'fail',
  });
});

test('parseTap names leaf tests by suite path and skips suites', () => {
  const tap = [
    'TAP version 13',
    '# Subtest: certs',
    '    # Subtest: valid today',
    '    ok 1 - valid today',
    '      ---',
    '      duration_ms: 1.2',
    '      ...',
    '    # Subtest: valid next year',
    '    not ok 2 - valid next year',
    '    # Subtest: later',
    '    ok 3 - later # SKIP not yet',
    '    1..3',
    'not ok 1 - certs',
    '# Subtest: top level',
    'ok 2 - top level',
    'ok 3 - plain tap line',
    '1..3',
  ].join('\n');
  assert.deepEqual(parseTap(tap), {
    'certs > valid today': 'pass',
    'certs > valid next year': 'fail',
    'certs > later': 'skip',
    'top level': 'pass',
    'plain tap line': 'pass',
  });
});

test('parseJunitXml reads pytest testcases with failures, errors and skips', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites><testsuite name="pytest" tests="4">
  <testcase classname="tests.test_dates" name="test_today" time="0.01" />
  <testcase classname="tests.test_dates" name="test_leap[2028-02-29 &amp; &#62;]" time="0.01"><failure message="boom">x</failure></testcase>
  <testcase classname="tests.test_dates" name="test_error"><error message="e"/></testcase>
  <testcase classname="tests.test_dates" name="test_skip"><skipped message="s"/></testcase>
</testsuite></testsuites>`;
  assert.deepEqual(parseJunitXml(xml), {
    'tests.test_dates::test_today': 'pass',
    'tests.test_dates::test_leap[2028-02-29 & >]': 'fail',
    'tests.test_dates::test_error': 'fail',
    'tests.test_dates::test_skip': 'skip',
  });
});

test('parseResults dispatches by format and rejects output without results', () => {
  assert.deepEqual(parseResults('tap', 'ok 1 - a'), { a: 'pass' });
  assert.deepEqual(parseResults('vitest', JSON.stringify({ testResults: [{ name: 'a.test.ts', assertionResults: [{ title: 't', status: 'passed' }] }] })), {
    'a.test.ts::t': 'pass',
  });
  assert.throws(() => parseResults('junit', 'Traceback: conftest exploded'), /no test results/);
  assert.throws(() => parseResults('mocha', 'not json at all'), SyntaxError);
});

// ---------- faketime environment ----------

test('faketimeEnv uses an absolute FAKETIME in the suite time zone', () => {
  assert.deepEqual(faketimeEnv(new Date('2027-01-01T00:00:05Z'), {}), {
    LD_PRELOAD: DEFAULT_FAKETIME_LIB,
    FAKETIME: '@2027-01-01 00:00:05',
    DONT_FAKE_MONOTONIC: '1',
    FAKETIME_DONT_RESET: '1',
    TZ: 'UTC',
  });
  const berlin = faketimeEnv(new Date('2027-03-28T01:00:05Z'), { TZ: 'Europe/Berlin', FAKETIME_LIB: '/opt/libfaketime.so.1' });
  assert.equal(berlin.FAKETIME, '@2027-03-28 03:00:05');
  assert.equal(berlin.LD_PRELOAD, '/opt/libfaketime.so.1');
  assert.equal(wallClock(new Date('2038-01-19T03:14:10Z'), 'UTC'), '2038-01-19 03:14:10');
});

test('clockCommandLine prefixes the command with the faketime or the date offset variables', () => {
  const line = clockCommandLine('npm test', new Date('2028-02-29T12:00:00Z'), 'faketime', {});
  assert.equal(
    line,
    `LD_PRELOAD="${DEFAULT_FAKETIME_LIB}" FAKETIME="@2028-02-29 12:00:00" DONT_FAKE_MONOTONIC="1" FAKETIME_DONT_RESET="1" TZ="UTC" npm test`,
  );
  const node = clockCommandLine('npm test', new Date('2028-02-29T12:00:00Z'), 'node', {});
  assert.match(node, /^NODE_OPTIONS="--import \\".+date-offset\.mjs\\"" TIMEBOMB_OFFSET_MS="\d+" TZ="UTC" npm test$/);
});

test('clockMode: Node suites move their Date unless CLOCK_MODE=faketime; other suites use libfaketime', () => {
  assert.equal(clockMode(true, {}), 'node');
  assert.equal(clockMode(true, { CLOCK_MODE: 'faketime' }), 'faketime');
  assert.equal(clockMode(false, {}), 'faketime');
});

test('dateOffsetEnv preloads the shim and counts the offset from the moment the run starts', () => {
  const now = Date.UTC(2026, 11, 20);
  assert.deepEqual(dateOffsetEnv(new Date('2027-01-01T00:00:05Z'), { TZ: 'Europe/Berlin' }, now), {
    NODE_OPTIONS: `--import "${DATE_OFFSET_SHIM}"`,
    TIMEBOMB_OFFSET_MS: String(12 * 86_400_000 + 5000),
    TZ: 'Europe/Berlin',
  });
  assert.ok(DATE_OFFSET_SHIM.endsWith('/src/clock-shim/date-offset.mjs'));
});

test('suiteTimeoutMs reads SUITE_TIMEOUT_S with a 600 s default', () => {
  assert.equal(suiteTimeoutMs({}), 600_000);
  assert.equal(suiteTimeoutMs({ SUITE_TIMEOUT_S: '30' }), 30_000);
  assert.equal(suiteTimeoutMs({ SUITE_TIMEOUT_S: 'soon' }), 600_000);
});

test('installTimeoutMs reads INSTALL_TIMEOUT_S with a 600 s default', () => {
  assert.equal(installTimeoutMs({}), 600_000);
  assert.equal(installTimeoutMs({ INSTALL_TIMEOUT_S: '90' }), 90_000);
  assert.equal(installTimeoutMs({ INSTALL_TIMEOUT_S: '-1' }), 600_000);
});

test('exitResults: an exit-code suite is one test named after its command, failing with its last output lines', () => {
  assert.deepEqual(exitResults('npm test', 0, 'all good'), { results: { 'npm test': 'pass' }, failures: [], details: {} });
  const output = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
  const failed = exitResults('npm test', 1, `\u001b[31m${output}\u001b[0m\n`);
  assert.deepEqual(failed.results, { 'npm test': 'fail' });
  const lines = failed.details?.['npm test'].split('\n') ?? [];
  assert.equal(lines.length, EXIT_TAIL_LINES);
  assert.equal(lines[0], `line ${100 - EXIT_TAIL_LINES + 1}`);
  assert.equal(lines.at(-1), 'line 100');
  assert.deepEqual(exitResults('npm test', 2, '').failures, ['exit code 2']);
});

const JEST_PRINTED = [
  ' PASS  test/en/en_weekday.test.ts (5.2 s)',
  '  ✓ Test - Single Expression (4 ms)',
  '  ✓ Test - Next/Last Week Expression (68 ms)',
  ' FAIL  test/en/en_casual.test.ts',
  '  ✕ Test - Casual (12 ms)',
  '  ○ skipped Test - Later',
  '  ✓ Test - Weekday variations',
].join('\n');

test('jest without its JSON report: the printed ✓/✕ lines are the results; a coverage-threshold exit passes', () => {
  assert.deepEqual(parsePrinted(JEST_PRINTED), {
    'test/en/en_weekday.test.ts::Test - Single Expression': 'pass',
    'test/en/en_weekday.test.ts::Test - Next/Last Week Expression': 'pass',
    'test/en/en_casual.test.ts::Test - Casual': 'fail',
    'test/en/en_casual.test.ts::Test - Later': 'skip',
    'test/en/en_casual.test.ts::Test - Weekday variations': 'pass',
  });
  const threshold = 'Tests:       120 passed, 120 total\nJest: "global" coverage threshold for lines (90%) not met: 85.2%';
  assert.deepEqual(exitResults('npm test', 1, threshold).results, { 'npm test': 'pass' });
  assert.deepEqual(exitResults('npm test', 1, `${threshold}\nTests:       1 failed, 119 passed, 120 total`).results, { 'npm test': 'fail' });
});

const MOCHA_PRINTED = [
  '  parser',
  '    ✔ reads a date (45ms)',
  '    1) reads next year',
  '',
  '  1 passing (52ms)',
  '  1 failing',
  '',
  '  1) parser',
  '       reads next year:',
  '     AssertionError: expected 2027',
].join('\n');

test('an exit-code suite that printed its tests has per-test results; the command fails only for a crash after them', () => {
  assert.deepEqual(parsePrinted(MOCHA_PRINTED), { 'reads a date': 'pass', 'reads next year': 'fail' });
  const mocha = exitResults('npm test', 1, MOCHA_PRINTED);
  assert.deepEqual(mocha.results, { 'reads a date': 'pass', 'reads next year': 'fail', 'npm test': 'pass' });
  assert.deepEqual(Object.keys(mocha.details ?? {}), ['reads next year']);
  const crashed = exitResults('npm test', 1, '  ✔ reads a date\n  1 passing\nSegmentation fault');
  assert.deepEqual(crashed.results, { 'reads a date': 'pass', 'npm test': 'fail' });
  assert.deepEqual(exitResults('make', 2, '1) build\n2) link').results, { make: 'fail' });
});

test('errorSummary keeps a jest Validation Error whole and the first lines of anything else', () => {
  const validation = ['● Validation Error:', '', '  Module ts-jest in the transform option was not found.', '', '  Configuration Documentation:', '  https://jestjs.io/docs/configuration'].join('\n');
  assert.equal(errorSummary(`noise\n${validation}`), '● Validation Error: / Module ts-jest in the transform option was not found.');
  assert.equal(errorSummary('a\nb\nc\nd'), 'a / b / c');
});

test('a jest run killed before its JSON report counts the tests it printed; other formats keep the error', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'tbn-printed-'));
  const run = async (): Promise<ProcessResult> => ({ exitCode: 143, stdout: '', stderr: JEST_PRINTED, timedOut: true });
  const jest = await runSuite({ command: 'jest', cwd, format: 'jest', resultFile: 'out.json' }, undefined, { run, env: { SUITE_TIMEOUT_S: '600' } });
  assert.equal(Object.keys(jest.results ?? {}).length, 5);
  assert.equal(jest.error, 'timed out after 600s; counted from the tests it printed');
  const mocha = await runSuite({ command: 'mocha', cwd, format: 'mocha', resultFile: 'out.json' }, undefined, { run, env: {} });
  assert.equal(mocha.results, undefined);
});

test('timeTravel on an exit-code suite: exit 0 today and non-zero at a date twice is one suite-level bomb', async () => {
  const run = async (request: ProcessRequest) => ({ exitCode: request.env?.FAKETIME ? 1 : 0, stdout: request.env?.FAKETIME ? 'Error: cert expired' : 'ok', stderr: '', timedOut: false });
  const exitSpec = { command: 'npm test', cwd: '/w/repo', format: 'exit' as const };
  const travel = await timeTravel(exitSpec, { run, env: {}, dates: ['2027-01-01T00:00:05Z'] });
  assert.deepEqual(travel.bombs, [{ testId: 'npm test', dates: ['2027-01-01T00:00:05.000Z'], output: 'Error: cert expired', suiteLevel: true }]);
  assert.equal(travel.runs.length, 3, 'today, the date, and the confirmation run of the whole command');

  const red = await timeTravel(exitSpec, { run: async () => ({ exitCode: 1, stdout: 'boom', stderr: '', timedOut: false }), env: {}, dates: ['2027-01-01T00:00:05Z'] });
  assert.match(red.cannotRun ?? '', /^no test passes today \(0 passed, 1 failed\): boom/);
});

// ---------- runner with a fake process ----------

/** A fake process runner whose TAP output depends on the faked date. */
function fakeRunner(outputAt: (faketime: string | undefined) => string, result: Partial<ProcessResult> = {}) {
  const calls: ProcessRequest[] = [];
  const run = async (request: ProcessRequest): Promise<ProcessResult> => {
    calls.push(request);
    return { exitCode: 0, stdout: outputAt(request.env?.FAKETIME), stderr: '', timedOut: false, ...result };
  };
  return { calls, run };
}

const spec = { command: 'node --test', cwd: '/w/repo', format: 'tap' as const };

test('runSuite fakes the clock only when a date is given and passes the timeout', async () => {
  const { calls, run } = fakeRunner(() => 'ok 1 - a');
  const env = { SUITE_TIMEOUT_S: '5' };
  const today = await runSuite(spec, undefined, { run, env });
  const future = await runSuite(spec, new Date('2027-01-01T00:00:05Z'), { run, env });
  assert.deepEqual(today.results, { a: 'pass' });
  assert.equal(today.at, TODAY);
  assert.equal(future.at, '2027-01-01T00:00:05.000Z');
  assert.deepEqual(calls[0].env, {});
  assert.equal(calls[1].env?.FAKETIME, '@2027-01-01 00:00:05');
  assert.equal(calls[1].shell, true);
  assert.equal(calls[1].timeoutMs, 5000);
  assert.equal(future.clock, 'libfaketime');

  const node = await runSuite({ ...spec, clock: 'node' }, new Date('2027-01-01T00:00:05Z'), { run, env });
  assert.equal(calls[2].env?.FAKETIME, undefined);
  assert.equal(calls[2].env?.LD_PRELOAD, undefined);
  assert.match(calls[2].env?.NODE_OPTIONS ?? '', /^--import ".+date-offset\.mjs"$/);
  assert.equal(node.clock, 'node date offset');
});

test('runSuite reads a result file and records unparseable or timed-out runs as errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-clock-'));
  const xml = '<testsuite><testcase classname="t" name="ok"/></testsuite>';
  const writes = { run: async (request: ProcessRequest) => {
    writeFileSync(join(request.cwd ?? '', 'junit.xml'), xml);
    return { exitCode: 1, stdout: 'noise', stderr: '', timedOut: false };
  } };
  const parsed = await runSuite({ command: 'pytest', cwd: dir, format: 'junit', resultFile: 'junit.xml' }, undefined, writes);
  assert.deepEqual(parsed.results, { 't::ok': 'pass' });

  const stale = await runSuite({ command: 'pytest', cwd: dir, format: 'junit', resultFile: 'junit.xml' }, undefined, {
    run: async () => ({ exitCode: 2, stdout: '', stderr: 'ImportError', timedOut: false }),
  });
  assert.equal(stale.results, undefined, 'a result file from an earlier run is never reused');
  assert.match(stale.error ?? '', /ENOENT/);
  assert.equal(stale.output, 'ImportError');

  const slow = await runSuite(spec, undefined, { ...fakeRunner(() => '', { timedOut: true, exitCode: 1 }), env: { SUITE_TIMEOUT_S: '2' } });
  assert.equal(slow.error, 'timed out after 2s');
});

test('runSuite runs a real command through the default process runner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-clock-'));
  const run = await runSuite({ command: `node -e "console.log('ok 1 - real')"`, cwd: dir, format: 'tap' }, undefined);
  assert.deepEqual(run.results, { real: 'pass' });
  assert.equal(run.exitCode, 0);
});

// ---------- detection ----------

function run(at: string, results?: TestResults, output = `output at ${at}`): SuiteRun {
  return { at, exitCode: 0, timedOut: false, output, ...(results ? { results } : { error: 'crashed' }) };
}

const D1 = '2027-01-01T00:00:05.000Z';
const D2 = '2038-01-19T03:14:10.000Z';

test('detectBombs finds tests that pass today and fail at a date in 2 of 2 runs', () => {
  const today = { cert: 'pass', math: 'pass', old: 'fail' } as const;
  const runs = [
    run(TODAY, today),
    run(TODAY, today),
    run(D1, { cert: 'fail', math: 'pass', old: 'fail' }),
    run(D1, { cert: 'fail', math: 'pass', old: 'fail' }),
    run(D2, { math: 'pass', old: 'fail' }),
    run(D2, { cert: 'fail', math: 'pass', old: 'fail' }),
  ];
  assert.deepEqual(detectBombs(runs), {
    bombs: [{ testId: 'cert', dates: [D1, D2], output: `output at ${D1}` }],
    flaky: [],
    brokenDates: [],
  });
});

test('detectBombs drops flaky tests, both today and at a future date', () => {
  const runs = [
    run(TODAY, { a: 'pass', b: 'pass', c: 'pass' }),
    run(TODAY, { a: 'fail', b: 'pass', c: 'pass' }),
    run(D1, { a: 'fail', b: 'fail', c: 'fail' }),
    run(D1, { a: 'fail', b: 'pass', c: 'fail' }),
    run(D2, { a: 'fail', b: 'fail', c: 'pass' }),
    run(D2, { a: 'fail', b: 'fail', c: 'pass' }),
  ];
  const detection = detectBombs(runs);
  assert.deepEqual(detection.bombs.map((b) => [b.testId, b.dates]), [['c', [D1]]]);
  assert.deepEqual(detection.flaky, ['a', 'b']);
});

test('detectBombs reports dates where the whole suite broke and ignores half-broken dates', () => {
  const runs = [
    run(TODAY, { a: 'pass' }),
    run(TODAY, { a: 'pass' }),
    run(D1),
    run(D1),
    run(D2, { a: 'fail' }),
    run(D2),
  ];
  assert.deepEqual(detectBombs(runs), { bombs: [], flaky: [], brokenDates: [D1] });
});

test('detectBombs finds nothing when today did not produce results', () => {
  assert.deepEqual(detectBombs([run(TODAY), run(D1, { a: 'fail' })]), { bombs: [], flaky: [], brokenDates: [] });
});

test('timeTravel runs today and every date once, and runs again only where new failures appear', async () => {
  const { calls, run: fake } = fakeRunner((faketime) => (faketime?.startsWith('@2038') ? 'not ok 1 - y2038' : 'ok 1 - y2038'));
  const lines: string[] = [];
  const result = await timeTravel(spec, { run: fake, env: {}, progress: (message) => lines.push(message) });
  // TAP ids name no file, so the confirmation is a whole-suite run.
  assert.deepEqual(
    calls.map((c) => c.env?.FAKETIME ?? TODAY),
    [TODAY, '@2027-01-01 00:00:05', '@2027-03-28 01:00:05', '@2028-02-29 12:00:00', '@2038-01-19 03:14:10', '@2038-01-19 03:14:10'],
  );
  assert.ok(calls.every((c) => c.command === spec.command));
  assert.deepEqual(result.bombs.map((b) => [b.testId, b.dates]), [['y2038', [D2]]]);
  assert.equal(lines.length, 12);
  assert.equal(lines[0], 'running the suite today (1/5)');
  assert.match(lines[1], /^the suite today \(1\/5\) finished in \d+s: 1 passed, 0 failed$/);
  assert.equal(lines[2], 'running the suite at 2027-01-01 (2/5)');
  assert.match(lines[9], /^the suite at 2038-01-19 \(5\/5\) finished in \d+s: 0 passed, 1 failed, 1 new failures vs today \(clock: libfaketime\)$/);
  assert.equal(lines[10], 'running the 1 new failure(s) at 2038-01-19 again to confirm them');
});

const failureMessages = (format: Parameters<typeof suiteFailures>[0], text: string) => suiteFailures(format, text).failures;

test('suiteFailures reads the first three failure messages of every reporter format', () => {
  const mocha = JSON.stringify({ failures: [1, 2, 3, 4].map((n) => ({ fullTitle: `t${n}`, err: { message: `boom ${n}` } })) });
  assert.deepEqual(failureMessages('mocha', mocha), ['boom 1', 'boom 2', 'boom 3']);
  const jest = JSON.stringify({
    testResults: [
      { name: 'a.test.js', assertionResults: [{ title: 'x', status: 'failed', failureMessages: ['Error: expected 2027'] }, { title: 'y', status: 'passed' }] },
      { name: 'b.test.js', status: 'failed', message: 'Cannot find module puppeteer', assertionResults: [] },
    ],
  });
  assert.deepEqual(failureMessages('jest', jest), ['Error: expected 2027', 'Cannot find module puppeteer']);
  const junit = '<testcase classname="t" name="a"><failure message="assert 1 &lt; 0">x</failure></testcase><testcase name="b"><error>y</error></testcase>';
  assert.deepEqual(failureMessages('junit', junit), ['assert 1 < 0', 'failed']);
  const tap = "not ok 1 - a\n  ---\n  error: 'inline message'\n  ...\nnot ok 2 - b\n  ---\n  error: |-\n    block message\n    more\n  ...\n";
  assert.deepEqual(failureMessages('tap', tap), ['inline message', 'block message']);
  assert.deepEqual(suiteFailures('mocha', 'not json'), { failures: [], details: {} });
});

test('suiteFailures gives each failing test its message and stack, cut to 40 lines', () => {
  const stack = Array.from({ length: 60 }, (_, i) => `    at frame${i} (cert.js:${i})`).join('\n');
  const mocha = JSON.stringify({
    failures: [{ fullTitle: 'cert valid', file: '/w/repo/test/cert.js', err: { message: 'expected 2027', stack: `AssertionError: expected 2027\n${stack}` } }],
  });
  const detail = suiteFailures('mocha', mocha, '/w/repo').details['test/cert.js::cert valid'].split('\n');
  assert.equal(detail.length, DETAIL_LINES);
  assert.deepEqual(detail.slice(0, 2), ['AssertionError: expected 2027', '    at frame0 (cert.js:0)']);
  const plain = JSON.stringify({ failures: [{ fullTitle: 't', err: { message: 'boom', stack: 'at x.js:1' } }] });
  assert.deepEqual(suiteFailures('mocha', plain).details, { t: 'boom\nat x.js:1' });

  const jest = JSON.stringify({
    testResults: [
      {
        name: '/w/repo/src/date.test.ts',
        message: '',
        assertionResults: [{ title: 'leap', ancestorTitles: ['date'], status: 'failed', failureMessages: ['\u001b[31mError: expected 29\u001b[39m\n    at date.test.ts:4'] }],
      },
      { name: '/w/repo/src/broken.test.ts', status: 'failed', message: 'Cannot find module x', assertionResults: [] },
    ],
  });
  assert.deepEqual(suiteFailures('vitest', jest, '/w/repo').details, {
    'src/date.test.ts::date leap': 'Error: expected 29\n    at date.test.ts:4',
    'src/broken.test.ts::(file)': 'Cannot find module x',
  });

  const junit = '<testcase classname="t" name="a"><failure message="assert 1 &lt; 0">def test_a():\n&gt;   assert 1 &lt; 0</failure></testcase><testcase classname="t" name="b"/>';
  assert.deepEqual(suiteFailures('junit', junit).details, { 't::a': 'assert 1 < 0\ndef test_a():\n>   assert 1 < 0' });
  const collection = '<testcase classname="" name="tests.test_reports"><error message="collection failure">tests/test_reports.py:3: in &lt;module&gt;\n    import freezegun\nE   ModuleNotFoundError: No module named \'freezegun\'</error></testcase>';
  assert.deepEqual(suiteFailures('junit', collection).failures, ["collection failure: ModuleNotFoundError: No module named 'freezegun'"], 'the first collection error line');

  const tap = [
    '# Subtest: certs',
    '    # Subtest: valid next year',
    '    not ok 1 - valid next year',
    '      ---',
    "      error: 'expected 2027'",
    '      stack: |-',
    '        TestContext.<anonymous> (file:///w/cert.test.js:5:10)',
    '      ...',
    '    1..1',
    'not ok 1 - certs',
    '  ---',
    "  error: '1 subtest failed'",
    '  ...',
  ].join('\n');
  assert.deepEqual(suiteFailures('tap', tap), {
    failures: ['expected 2027'],
    details: { 'certs > valid next year': "error: 'expected 2027'\nstack: |-\n  TestContext.<anonymous> (file:///w/cert.test.js:5:10)" },
  });
});

test('detectBombs hands on the failing test\'s own message and stack, not the output tail', () => {
  const failed = { ...run(D1, { cert: 'fail' }), details: { cert: 'AssertionError: expected 2027\n    at cert.js:3' } };
  const bombs = detectBombs([run(TODAY, { cert: 'pass' }), run(D1, { cert: 'fail' }), failed]).bombs;
  assert.deepEqual(bombs, [{ testId: 'cert', dates: [D1], output: 'AssertionError: expected 2027\n    at cert.js:3' }]);
});

test('cannotRunReason: no test passing today, or no results at all, means the suite does not run here', () => {
  assert.equal(cannotRunReason(run(TODAY, { a: 'pass', b: 'fail' })), undefined);
  const failing = { ...run(TODAY, { a: 'fail', b: 'fail' }), failures: ['TypeError: page.goto is not a function\n    at x.js:1\n    at y.js:2\n    at z.js:3'] };
  assert.equal(cannotRunReason(failing), 'no test passes today (0 passed, 2 failed): TypeError: page.goto is not a function / at x.js:1 / at y.js:2');
  assert.equal(cannotRunReason(run(TODAY, undefined, '\nsh: jest: not found\n')), 'the runner gave no results (crashed): sh: jest: not found');
});

test('timeTravel compares no dates when no test passes today, and logs the first 3 failure messages', async () => {
  const failing = Array.from({ length: 21 }, (_, i) => `not ok ${i + 1} - t${i}\n  ---\n  error: 'login failed ${i}'\n  ...`).join('\n');
  const { calls, run: fake } = fakeRunner(() => failing);
  const lines: string[] = [];
  const result = await timeTravel(spec, { run: fake, env: {}, progress: (message) => lines.push(message) });
  assert.equal(calls.length, 1, 'only the run today');
  assert.deepEqual([result.bombs, result.flaky, result.brokenDates], [[], [], []]);
  assert.equal(result.cannotRun, 'no test passes today (0 passed, 21 failed): login failed 0');
  assert.deepEqual(lines.slice(2), [
    'the suite does not run here, no dates compared: no test passes today (0 passed, 21 failed): login failed 0',
    'failure 1 today: login failed 0',
    'failure 2 today: login failed 1',
    'failure 3 today: login failed 2',
  ]);

  const crashed = await timeTravel(spec, { run: fakeRunner(() => 'Segmentation fault').run, env: {} });
  assert.match(crashed.cannotRun ?? '', /^the runner gave no results \(no test results in the tap output\): Segmentation fault$/);
  assert.equal(crashed.runs.length, 1);
});

test('timeTravel re-runs just the files of new failures and drops a test that passes the second time', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'tbn-travel-'));
  for (const file of ['a.js', 'b.js', 'c.js']) writeFileSync(join(cwd, file), '');
  const mocha = (passes: string[], failures: string[]) =>
    JSON.stringify({ passes: passes.map((t) => ({ fullTitle: t, file: `${t}.js` })), failures: failures.map((t) => ({ fullTitle: t, file: `${t}.js` })) });
  const { calls, run: fake } = fakeRunner(() => '');
  const outputs = [mocha(['a', 'b', 'c'], []), mocha(['c'], ['a', 'b']), mocha(['b'], ['a'])];
  const run = async (request: ProcessRequest) => ({ ...(await fake(request)), stdout: outputs[calls.length - 1] });
  const events: Array<Record<string, unknown>> = [];
  const result = await timeTravel({ command: 'npx mocha', cwd, format: 'mocha' }, { run, env: {}, dates: [D1], progress: (_m, data) => events.push(data) });
  assert.deepEqual(calls.map((c) => c.command), ['npx mocha', 'npx mocha', "npx mocha 'a.js' 'b.js'"]);
  assert.deepEqual(result.bombs.map((b) => [b.testId, b.dates]), [['a.js::a', [D1]]]);
  assert.deepEqual(result.flaky, ['b.js::b']);
  const finished = events.filter((e) => e.event === 'suite.finish').map((e) => [e.passed, e.failed, e.newFailures]);
  assert.deepEqual(finished, [[3, 0, 0], [1, 2, 2], [2, 1, 1]]);
});

/** A mocha suite in a temp dir whose outcome depends on how the clock was moved: today, the Node offset, or libfaketime. */
function clockAwareSuite(failing: { node: string[]; faketime: string[] }) {
  const cwd = mkdtempSync(join(tmpdir(), 'tbn-confirm-'));
  for (const file of ['a.js', 'b.js']) writeFileSync(join(cwd, file), '');
  const lib = join(cwd, 'libfaketime.so.1');
  writeFileSync(lib, '');
  const calls: ProcessRequest[] = [];
  const run = async (request: ProcessRequest): Promise<ProcessResult> => {
    calls.push(request);
    const fails = request.env?.FAKETIME ? failing.faketime : request.env?.TIMEBOMB_OFFSET_MS ? failing.node : [];
    const tests = ['a', 'b'].map((t) => ({ fullTitle: t, file: `${t}.js` }));
    const stdout = JSON.stringify({ passes: tests.filter((t) => !fails.includes(t.fullTitle)), failures: tests.filter((t) => fails.includes(t.fullTitle)) });
    return { exitCode: 0, stdout, stderr: '', timedOut: false };
  };
  return { calls, run, cwd, lib, spec: { command: 'npx mocha', cwd, format: 'mocha' as const, clock: 'node' as const } };
}

test('timeTravel confirms Node-offset bombs under libfaketime and dismisses failures that pass there', async () => {
  const suite = clockAwareSuite({ node: ['a', 'b'], faketime: ['a'] });
  const result = await timeTravel(suite.spec, { run: suite.run, env: { FAKETIME_LIB: suite.lib }, dates: [D1] });
  const faketimeCalls = suite.calls.filter((c) => c.env?.FAKETIME);
  assert.equal(faketimeCalls.length, 1, 'one libfaketime run per date');
  assert.equal(faketimeCalls[0].command, "npx mocha 'a.js' 'b.js'", 'the same command, narrowed to the same files');
  assert.equal(faketimeCalls[0].env?.LD_PRELOAD, suite.lib);

  assert.deepEqual(result.bombs.map((b) => [b.testId, b.dates, b.confirmedBy]), [['a.js::a', [D1], 'libfaketime']]);
  assert.match(result.bombs[0].reproduce ?? '', /FAKETIME=.*2027-01-01 00:00:05.*npx mocha 'a\.js' 'b\.js'/);
  assert.equal(result.dismissed?.length, 1);
  const [dismissed] = result.dismissed ?? [];
  assert.deepEqual([dismissed.file, dismissed.date, dismissed.testIds, dismissed.reason], ['b.js', D1, ['b.js::b'], DISMISS_REASON]);
  assert.match(dismissed.nodeCommand, /TIMEBOMB_OFFSET_MS=.*npx mocha 'a\.js' 'b\.js'/);
  assert.match(dismissed.faketimeCommand, /FAKETIME=.*npx mocha 'a\.js' 'b\.js'/);
});

test('timeTravel keeps Node-offset bombs unconfirmed when libfaketime is missing, and libfaketime suites need no confirmation', async () => {
  const suite = clockAwareSuite({ node: ['a'], faketime: ['a'] });
  const missing = join(suite.cwd, 'no-such-lib.so');
  const result = await timeTravel(suite.spec, { run: suite.run, env: { FAKETIME_LIB: missing }, dates: [D1] });
  assert.ok(suite.calls.every((c) => !c.env?.FAKETIME), 'no libfaketime run without the library');
  assert.deepEqual(result.bombs.map((b) => [b.testId, b.confirmedBy, b.unconfirmed]), [['a.js::a', undefined, `not checked under libfaketime: ${missing} does not exist`]]);
  assert.deepEqual(result.dismissed, []);

  const faketimeSuite = clockAwareSuite({ node: [], faketime: ['a'] });
  const found = await timeTravel({ ...faketimeSuite.spec, clock: 'faketime' }, { run: faketimeSuite.run, env: { FAKETIME_LIB: faketimeSuite.lib }, dates: [D1] });
  assert.deepEqual(found.bombs.map((b) => [b.testId, b.confirmedBy, b.unconfirmed]), [['a.js::a', undefined, undefined]]);
  assert.equal(found.dismissed, undefined);
});
