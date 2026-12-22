// The Time Traveller's tools: per-test result parsers, the suite runner (Node date offset or libfaketime) and time-bomb detection.
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellQuote } from './detect.ts';
import { duration } from './log.ts';
import { OUTPUT_LIMIT_BYTES, runProcess, type ProcessResult, type ProcessRunner } from './process.ts';

export type Outcome = 'pass' | 'fail' | 'skip';
export type TestResults = Record<string, Outcome>;
/** 'exit': no per-test results, only the test command's exit code (the suite is one test, named after the command). */
export type ReportFormat = 'mocha' | 'jest' | 'vitest' | 'tap' | 'junit' | 'exit';
/** The formats with a machine reporter whose output is parsed per test. */
export type ParsedFormat = Exclude<ReportFormat, 'exit'>;

/** The label of runs at the real clock. */
export const TODAY = 'today';
export const FUTURE_DATES = [
  '2027-01-01T00:00:05Z',
  '2027-03-28T01:00:05Z',
  '2028-02-29T12:00:00Z',
  '2038-01-19T03:14:10Z',
] as const;
export const DEFAULT_FAKETIME_LIB = '/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1';
const DEFAULT_TIMEOUT_S = 600;
const DEFAULT_INSTALL_TIMEOUT_S = 600;
const OUTPUT_TAIL = 4000;
/** Failure messages kept per run, and lines kept of each in a log line or a reason. */
const FAILURE_MESSAGES = 3;
const ERROR_LINES = 3;
/** Lines kept of one failing test's message and stack (for the Diagnoser and the Fixer), and tests kept per run. */
export const DETAIL_LINES = 40;
/** Characters kept of one failure message (a 40-line message of minified code can still be huge). */
const DETAIL_CHARS = 4000;
const MAX_DETAILS = 50;
/** Lines of output an exit-code suite keeps as its failure (for the Diagnoser and the Fixer). */
export const EXIT_TAIL_LINES = DETAIL_LINES;
/** A reporter file larger than this is not read into memory: the run is left without results, saying why. */
export const MAX_RESULT_FILE_BYTES = 50 * 1024 * 1024;

// ---------- parsers ----------

function testKey(file: string | undefined, title: string): string {
  return file ? `${file}::${title}` : title;
}

/** The file part of a "file::title" test id ("" when there is none). */
export const fileOf = (testId: string) => (testId.includes('::') ? testId.slice(0, testId.indexOf('::')) : '');

/**
 * The paths a test file name may stand for: itself, and for a JUnit-style dotted name (pytest's classname, "a.b.C")
 * the module path with trailing components (class, method) dropped one by one: a/b/C.py, a/b.py, a.py.
 */
export function pathCandidates(name: string): string[] {
  if (!name || name.includes('/') || name.endsWith('.py')) return [name];
  const parts = name.split('.');
  return [name, ...parts.map((_, i) => `${parts.slice(0, parts.length - i).join('/')}.py`)];
}

/** The file in `cwd` a test file name stands for (see pathCandidates); undefined when none exists. */
export const testFilePath = (name: string, cwd: string) => pathCandidates(name).find((path) => path && existsSync(resolve(cwd, path)));

/** True when the test id's file is one of these paths (by name or by its dotted module path). */
export const inFiles = (testId: string, files: string[]) => pathCandidates(fileOf(testId)).some((path) => files.includes(path));

function relFile(file: string, root?: string): string {
  return root && isAbsolute(file) ? relative(root, file) : file;
}

/** Parse JSON, tolerating log lines printed before or after the report object. */
function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  }
}

interface MochaTest {
  fullTitle: string;
  file?: string;
  err?: { message?: string; stack?: string };
}

interface MochaReport {
  passes?: MochaTest[];
  failures?: MochaTest[];
  pending?: MochaTest[];
}

const mochaId = (t: MochaTest, root?: string) => testKey(t.file && relFile(t.file, root), t.fullTitle);

export function parseMochaJson(text: string, root?: string): TestResults {
  const report = parseJsonLoose(text) as MochaReport;
  const results: TestResults = {};
  const add = (tests: MochaTest[] | undefined, outcome: Outcome) => {
    for (const t of tests ?? []) results[mochaId(t, root)] = outcome;
  };
  add(report.pending, 'skip');
  add(report.passes, 'pass');
  add(report.failures, 'fail');
  return results;
}

interface JestAssertion {
  title: string;
  fullName?: string;
  ancestorTitles?: string[];
  status: string;
  failureMessages?: string[];
}

interface JestFile {
  name: string;
  status?: string;
  message?: string;
  assertionResults?: JestAssertion[];
}

const JEST_STATUS: Record<string, Outcome> = { passed: 'pass', failed: 'fail' };
const jestTitle = (t: JestAssertion) => t.fullName ?? [...(t.ancestorTitles ?? []), t.title].join(' ');

/** Jest and vitest share the JSON report shape. A file that failed to load counts as one failing test. */
export function parseJestJson(text: string, root?: string): TestResults {
  const report = parseJsonLoose(text) as { testResults?: JestFile[] };
  const results: TestResults = {};
  for (const file of report.testResults ?? []) {
    const name = relFile(file.name, root);
    const tests = file.assertionResults ?? [];
    if (tests.length === 0 && file.status === 'failed') results[testKey(name, '(file)')] = 'fail';
    for (const t of tests) results[testKey(name, jestTitle(t))] = JEST_STATUS[t.status] ?? 'skip';
  }
  return results;
}

const JEST_FILE = /^\s*(PASS|FAIL)\s+(\S+)/;
/** Mocha's spec reporter: a failing test is numbered ("1) title"); its summary ("12 passing (3s)") ends the list. */
const MOCHA_FAIL = /^\s*\d+\) (.+?)\s*$/;
const MOCHA_SUMMARY = /^\s*\d+ passing\b/;
const JEST_TEST = /^\s*(✓|✔|√|✕|✖|×|○)\s+(?:skipped\s+|todo\s+)?(.*?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?\s*$/;
const PRINTED_OUTCOME: Record<string, Outcome> = { '✓': 'pass', '✔': 'pass', '√': 'pass', '✕': 'fail', '✖': 'fail', '×': 'fail', '○': 'skip' };

/**
 * The per-test lines a run printed: jest's ("PASS test/a.test.ts", then "✓ title (4 ms)" / "✕ title") and mocha's
 * spec reporter's ("✔ title (45ms)" / "1) title", up to its "N passing" summary, after which the failures are
 * listed again in full). For a jest run whose JSON reporter file is missing (killed at the timeout, or a crash after
 * the tests) and for a suite run by its exit code. Ids are "file::title" (just the title without a file header); a
 * title that repeats counts as failing when any of its lines failed.
 */
export function parsePrinted(text: string): TestResults {
  const results: TestResults = {};
  let file: string | undefined;
  for (const line of text.replace(ANSI_COLOR, '').split(/\r?\n/)) {
    if (MOCHA_SUMMARY.test(line)) break;
    const header = JEST_FILE.exec(line);
    if (header) file = header[2];
    const printed = printedLine(line);
    if (header || !printed) continue;
    const id = testKey(file, printed.title);
    if (results[id] !== 'fail') results[id] = printed.outcome;
  }
  return results;
}

/** One printed test line's title and outcome, if the line is one. */
function printedLine(line: string): { title: string; outcome: Outcome } | undefined {
  const marked = JEST_TEST.exec(line);
  if (marked) return { title: marked[2], outcome: PRINTED_OUTCOME[marked[1]] };
  const failed = MOCHA_FAIL.exec(line);
  return failed ? { title: failed[1], outcome: 'fail' } : undefined;
}

interface TapFrame {
  indent: number;
  name: string;
  parent: boolean;
}

const TAP_SUBTEST = /^(\s*)# Subtest: (.*)$/;
const TAP_RESULT = /^(\s*)(not ok|ok) \d+(?: - ([^#]*))?(?:#\s*(\w+))?/;

/** Records one result line; returns the test id when a leaf test failed (its YAML diagnostics may follow). */
function recordTap(results: TestResults, stack: TapFrame[], match: RegExpExecArray): string | undefined {
  const indent = match[1].length;
  while (stack.length > 0 && stack[stack.length - 1].indent > indent) stack.pop();
  const own = stack[stack.length - 1]?.indent === indent ? stack.pop() : undefined;
  if (stack.length > 0) stack[stack.length - 1].parent = true;
  if (own?.parent) return undefined; // a suite: its leaf tests carry the results
  const name = own?.name ?? match[3]?.trim() ?? '';
  const directive = match[4]?.toLowerCase();
  const skipped = directive === 'skip' || directive === 'todo';
  const id = [...stack.map((f) => f.name), name].join(' > ');
  results[id] = skipped ? 'skip' : match[2] === 'ok' ? 'pass' : 'fail';
  return results[id] === 'fail' ? id : undefined;
}

/** One failing test: its id, its short message (for log lines) and its message with the stack. */
interface Failure {
  id: string;
  message: string;
  detail: string;
}

interface TapState {
  results: TestResults;
  failures: Failure[];
  stack: TapFrame[];
  /** The failing leaf test of the line before, whose YAML block may start now. */
  failed?: string;
  block?: { id: string; lines: string[] };
}

/** node --test YAML: `error: 'text'` inline, or `error: |-` with the text on the next lines (the first one is kept). */
const TAP_ERROR = /^[ \t]*error: (.*)$/m;
const BLOCK_SCALAR = /^[|>]-?$/;
const QUOTES = `'"`;

/** The text without one opening quote, its trailing spaces and tabs, then one closing quote. */
function unquote(text: string): string {
  const start = text.length > 0 && QUOTES.includes(text[0]) ? 1 : 0;
  let end = text.length;
  while (end > start && ' \t'.includes(text[end - 1])) end--;
  if (end > start && QUOTES.includes(text[end - 1])) end--;
  return text.slice(start, end);
}

function tapErrorMessage(detail: string): string {
  const match = TAP_ERROR.exec(detail);
  if (!match) return '';
  const after = match.index + match[0].length;
  if (!BLOCK_SCALAR.test(match[1]) || detail[after] !== '\n') return unquote(match[1]);
  return unquote(detail.slice(after + 1).trimStart().split(/[\n\r\u2028\u2029]/)[0]);
}

function tapFailure(id: string, lines: string[]): Failure {
  const indent = /^\s*/.exec(lines[0] ?? '')?.[0].length ?? 0;
  const detail = lines.map((line) => line.slice(indent)).join('\n');
  return { id, message: tapErrorMessage(detail), detail };
}

function yamlLine(state: TapState, block: { id: string; lines: string[] }, line: string): void {
  if (line.trim() !== '...') return void block.lines.push(line);
  state.failures.push(tapFailure(block.id, block.lines));
  state.block = undefined;
}

function tapLine(state: TapState, line: string): void {
  if (state.block) return yamlLine(state, state.block, line);
  const failed = state.failed;
  state.failed = undefined;
  if (failed && line.trim() === '---') {
    state.block = { id: failed, lines: [] };
    return;
  }
  const subtest = TAP_SUBTEST.exec(line);
  if (subtest) return void state.stack.push({ indent: subtest[1].length, name: subtest[2].trim(), parent: false });
  const result = TAP_RESULT.exec(line);
  if (result) state.failed = recordTap(state.results, state.stack, result);
}

function readTap(text: string): TapState {
  const state: TapState = { results: {}, failures: [], stack: [] };
  for (const line of text.split(/\r?\n/)) tapLine(state, line);
  return state;
}

/** node --test TAP: leaf tests only, named by their suite path ("suite > test"). */
export function parseTap(text: string): TestResults {
  return readTap(text).results;
}

const TESTCASE = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
// The lookbehind starts a name only at the start of a run of name characters, so a long run without `="` is scanned once.
const XML_ATTR = /(?<![\w:.-])([\w:.-]+)="([^"]*)"/g;
const XML_ENTITY: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

function decodeXml(value: string): string {
  return value.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_, entity: string) => {
    if (!entity.startsWith('#')) return XML_ENTITY[entity];
    const hex = entity[1].toLowerCase() === 'x';
    return String.fromCodePoint(Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10));
  });
}

function xmlAttrs(text: string): Record<string, string> {
  return Object.fromEntries([...text.matchAll(XML_ATTR)].map((m) => [m[1], decodeXml(m[2])]));
}

/** pytest junit XML: "classname::name". */
export function parseJunitXml(text: string): TestResults {
  const results: TestResults = {};
  for (const match of text.matchAll(TESTCASE)) {
    const attrs = xmlAttrs(match[1]);
    const body = match[2] ?? '';
    const outcome = /<(failure|error)\b/.test(body) ? 'fail' : /<skipped\b/.test(body) ? 'skip' : 'pass';
    results[testKey(attrs.classname, attrs.name ?? '')] = outcome;
  }
  return results;
}

const PARSERS: Record<ParsedFormat, (text: string, root?: string) => TestResults> = {
  mocha: parseMochaJson,
  jest: parseJestJson,
  vitest: parseJestJson,
  tap: parseTap,
  junit: parseJunitXml,
};

// ---------- failure messages ----------

function mochaFailures(text: string, root?: string): Failure[] {
  return ((parseJsonLoose(text) as MochaReport).failures ?? []).map((t) => {
    const message = t.err?.message ?? t.fullTitle;
    const stack = t.err?.stack ?? '';
    return { id: mochaId(t, root), message, detail: stack.includes(message) ? stack : [message, stack].filter(Boolean).join('\n') };
  });
}

function jestFailures(text: string, root?: string): Failure[] {
  const files = (parseJsonLoose(text) as { testResults?: JestFile[] }).testResults ?? [];
  return files.flatMap((file) => {
    const name = relFile(file.name, root);
    const failed = (file.assertionResults ?? []).filter((t) => t.status === 'failed').map((t) => {
      const message = (t.failureMessages ?? []).join('\n');
      return { id: testKey(name, jestTitle(t)), message, detail: message };
    });
    return failed.length || !file.message ? failed : [{ id: testKey(name, '(file)'), message: file.message, detail: file.message }];
  });
}

const JUNIT_FAILURE = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/;
/** The first "E   ..." line of a pytest traceback: what went wrong. */
const PYTEST_ERROR_LINE = /^E\s+(\S.*)$/m;

/** pytest's bare "collection failure" with the traceback's first error line, so the reason says what failed. */
function junitMessage(message: string, body: string): string {
  const error = message === 'collection failure' ? PYTEST_ERROR_LINE.exec(body)?.[1].trim() : undefined;
  return error ? `${message}: ${error}` : message;
}

function junitFailures(text: string): Failure[] {
  return [...text.matchAll(TESTCASE)].flatMap((match) => {
    const failure = JUNIT_FAILURE.exec(match[2] ?? '');
    if (!failure) return [];
    const attrs = xmlAttrs(match[1]);
    const body = decodeXml(failure[3] ?? '').trim();
    const message = junitMessage(xmlAttrs(failure[2]).message ?? 'failed', body);
    return [{ id: testKey(attrs.classname, attrs.name ?? ''), message, detail: [message, body].filter(Boolean).join('\n') }];
  });
}

const FAILURE_PARSERS: Record<ParsedFormat, (text: string, root?: string) => Failure[]> = {
  mocha: mochaFailures,
  jest: jestFailures,
  vitest: jestFailures,
  tap: (text) => readTap(text).failures,
  junit: junitFailures,
};

/** Message and stack of each failing test (by test id), cut to DETAIL_LINES lines each. */
export type FailureDetails = Record<string, string>;

const ANSI_COLOR = new RegExp(`${String.fromCodePoint(27)}\\[[0-9;]*m`, 'g');
const clip = (text: string) => text.replace(ANSI_COLOR, '').split(/\r?\n/).slice(0, DETAIL_LINES).join('\n').trim().slice(0, DETAIL_CHARS);

/**
 * What a reporter output says about its failing tests (nothing when it cannot be read): the first failure messages,
 * for log lines, and the message and stack of each failing test (the first MAX_DETAILS), for the Diagnoser and the Fixer.
 */
export function suiteFailures(format: ParsedFormat, text: string, root?: string): { failures: string[]; details: FailureDetails } {
  let found: Failure[];
  try {
    found = FAILURE_PARSERS[format](text, root);
  } catch {
    found = [];
  }
  const failures = found.map((f) => f.message).filter(Boolean).slice(0, FAILURE_MESSAGES).map(clip);
  const details = Object.fromEntries(found.filter((f) => f.detail).slice(0, MAX_DETAILS).map((f) => [f.id, clip(f.detail)]));
  return { failures, details };
}

/** The first non-empty lines of a message, on one line. */
export function firstLines(text: string, count = ERROR_LINES): string {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, count).join(' / ');
}

/** Parse one reporter output; file paths become relative to `root`. Throws when it holds no test result. */
export function parseResults(format: ParsedFormat, text: string, root?: string): TestResults {
  const results = PARSERS[format](text, root);
  if (Object.keys(results).length === 0) throw new Error(`no test results in the ${format} output`);
  return results;
}

// ---------- the suite runner ----------

export interface ClockOptions {
  run?: ProcessRunner;
  /** Source of FAKETIME_LIB, SUITE_TIMEOUT_S and TZ; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** The largest reporter file that is parsed; MAX_RESULT_FILE_BYTES by default. */
  maxResultBytes?: number;
}

const MB = 1024 * 1024;

/** The reporter file's text; throws (the run's error, logged with it) when the file is over `maxBytes`. */
function readResultFile(path: string, maxBytes: number): string {
  const size = statSync(path).size;
  if (size > maxBytes) throw new Error(`the reporter file is ${(size / MB).toFixed(1)} MB, over the ${(maxBytes / MB).toFixed(0)} MB cap: not parsed`);
  return readFileSync(path, 'utf8');
}

/** The reporter output on stdout; a parse error says when its start was cut off. */
function parseStdout(format: ParsedFormat, proc: ProcessResult, root: string): TestResults {
  try {
    return parseResults(format, proc.stdout, root);
  } catch (error) {
    if (!proc.stdoutCut) throw error;
    throw new Error(`${(error as Error).message} (stdout was cut to its last ${OUTPUT_LIMIT_BYTES / 1024} KB)`);
  }
}

/** How a run moves the clock: JavaScript's Date in a Node suite (fast), or libfaketime for the whole process. */
export type ClockMode = 'node' | 'faketime';

/** The words the night's log uses for each mode ("clock: node date offset"). */
export const CLOCK_NAMES: Record<ClockMode, string> = { node: 'node date offset', faketime: 'libfaketime' };

/** The module a Node suite preloads to move its Date. */
export const DATE_OFFSET_SHIM = fileURLToPath(new URL('clock-shim/date-offset.mjs', import.meta.url));

/** A Node suite moves its Date, unless CLOCK_MODE=faketime; every other suite uses libfaketime. */
export function clockMode(nodeSuite: boolean, env: NodeJS.ProcessEnv = process.env): ClockMode {
  return nodeSuite && env.CLOCK_MODE !== 'faketime' ? 'node' : 'faketime';
}

export interface SuiteSpec {
  /** Shell command that runs the suite with a machine reporter. */
  command: string;
  cwd: string;
  format: ReportFormat;
  /** File the reporter writes, relative to cwd; stdout is parsed when absent. */
  resultFile?: string;
  /** How a run at a future date moves the clock; libfaketime when absent. */
  clock?: ClockMode;
}

export interface SuiteRun {
  /** TODAY or the faked instant in ISO form. */
  at: string;
  exitCode: number;
  timedOut: boolean;
  /** The tail of stdout and stderr. */
  output: string;
  results?: TestResults;
  /** The first failure messages the reporter gave. */
  failures?: string[];
  /** Message and stack of the failing tests, by test id. */
  details?: FailureDetails;
  error?: string;
  /** How the clock was moved (CLOCK_NAMES); absent for runs at the real clock. */
  clock?: string;
}

/** Wall-clock time of `at` in `timeZone` as "YYYY-MM-DD HH:MM:SS", the form libfaketime reads. */
export function wallClock(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}:${part('second')}`;
}

/** The environment that moves the clock to `at` for one test command (never for installs or network calls). */
export function faketimeEnv(at: Date, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const timeZone = env.TZ || 'UTC';
  return {
    LD_PRELOAD: env.FAKETIME_LIB || DEFAULT_FAKETIME_LIB,
    FAKETIME: `@${wallClock(at, timeZone)}`,
    DONT_FAKE_MONOTONIC: '1',
    FAKETIME_DONT_RESET: '1',
    TZ: timeZone,
  };
}

/**
 * The environment that moves JavaScript's Date of a Node suite to `at`: the shim is preloaded into every Node process
 * and the offset is taken from `now` (the moment the run starts). TZ is set as libfaketime runs set it.
 */
export function dateOffsetEnv(at: Date, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Record<string, string> {
  return {
    NODE_OPTIONS: `--import ${JSON.stringify(DATE_OFFSET_SHIM)}`,
    TIMEBOMB_OFFSET_MS: String(at.getTime() - now),
    TZ: env.TZ || 'UTC',
  };
}

/** The environment that moves the clock to `at` in this mode. */
export function clockEnv(mode: ClockMode, at: Date, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return mode === 'node' ? dateOffsetEnv(at, env) : faketimeEnv(at, env);
}

/** The command line a human (or the Fixer) can paste to reproduce a run at `at` (a Node offset counts from now). */
export function clockCommandLine(command: string, at: Date, mode: ClockMode, env: NodeJS.ProcessEnv = process.env): string {
  const vars = Object.entries(clockEnv(mode, at, env)).map(([name, value]) => `${name}=${JSON.stringify(value)}`);
  return `${vars.join(' ')} ${command}`;
}

/** The milliseconds of a positive number of seconds in `value`, else of `fallbackS`. */
export function secondsMs(value: string | undefined, fallbackS: number): number {
  const seconds = Number(value);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : fallbackS) * 1000;
}

export function suiteTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return secondsMs(env.SUITE_TIMEOUT_S, DEFAULT_TIMEOUT_S);
}

/** The hard limit of one install (INSTALL_TIMEOUT_S, 600 s by default): its whole process group is killed after it. */
export function installTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return secondsMs(env.INSTALL_TIMEOUT_S, DEFAULT_INSTALL_TIMEOUT_S);
}

const COVERAGE_THRESHOLD = /coverage threshold for \w+ \([\d.]+%\) not met/i;
const FAILED_TESTS = /^Tests:.*\b\d+ failed\b/m;

/** Jest exited non-zero only because a coverage threshold was not met: every test it ran passed. */
export const onlyCoverageFailed = (output: string) => {
  const text = output.replace(ANSI_COLOR, '');
  return COVERAGE_THRESHOLD.test(text) && !FAILED_TESTS.test(text);
};

/**
 * An exit-code suite: the per-test lines it printed (jest's ✓/✕, mocha's ✔ / "1) title") when it printed some, else
 * one test named after its command that passes when the command exits 0. A failing run keeps the last
 * EXIT_TAIL_LINES lines of its output as the failure (of each failing printed test). Beside printed tests the command
 * fails only when the run failed with none of them failing (a crash after the tests), so that is still caught.
 */
export function exitResults(command: string, exitCode: number, output: string): Pick<SuiteRun, 'results' | 'failures' | 'details'> {
  const printed = parsePrinted(output);
  const passed = exitCode === 0 || onlyCoverageFailed(output);
  // Numbered lines alone ("1) step") are not a test list: a printed list counts once a test in it passed.
  const listed = Object.values(printed).includes('pass');
  const explained = listed && Object.values(printed).includes('fail');
  const results: TestResults = { ...(listed ? printed : {}), [command]: passed || explained ? 'pass' : 'fail' };
  const failing = Object.keys(results).filter((id) => results[id] === 'fail');
  if (passed && !failing.length) return { results, failures: [], details: {} };
  const tail = output.replace(ANSI_COLOR, '').trimEnd().split(/\r?\n/).slice(-EXIT_TAIL_LINES).join('\n');
  const failure = tail || `exit code ${exitCode}`;
  return { results, failures: [failure], details: Object.fromEntries(failing.map((id) => [id, failure])) };
}

/** Run the suite once, at the real clock when `at` is undefined, else with the clock moved to `at` (spec.clock's way). */
export async function runSuite(spec: SuiteSpec, at: Date | undefined, options: ClockOptions = {}): Promise<SuiteRun> {
  const env = options.env ?? process.env;
  const mode = spec.clock ?? 'faketime';
  const root = resolve(spec.cwd);
  const resultPath = spec.resultFile ? resolve(root, spec.resultFile) : undefined;
  if (resultPath) rmSync(resultPath, { force: true });
  const proc = await (options.run ?? runProcess)({
    command: spec.command,
    shell: true,
    cwd: root,
    env: at ? clockEnv(mode, at, env) : {},
    timeoutMs: suiteTimeoutMs(env),
  });
  const run: SuiteRun = {
    at: at ? at.toISOString() : TODAY,
    exitCode: proc.exitCode,
    timedOut: proc.timedOut,
    output: `${proc.stdout}${proc.stderr}`.slice(-OUTPUT_TAIL),
    ...(at ? { clock: CLOCK_NAMES[mode] } : {}),
  };
  if (spec.format === 'exit') return { ...run, ...exitResults(spec.command, proc.exitCode, `${proc.stdout}${proc.stderr}`) };
  try {
    const text = resultPath ? readResultFile(resultPath, options.maxResultBytes ?? MAX_RESULT_FILE_BYTES) : proc.stdout;
    const results = resultPath ? parseResults(spec.format, text, root) : parseStdout(spec.format, proc, root);
    return { ...run, results, ...suiteFailures(spec.format, text, root) };
  } catch (error) {
    const why = proc.timedOut ? `timed out after ${suiteTimeoutMs(env) / 1000}s` : (error as Error).message;
    return { ...run, ...printedResults(spec.format, proc, why) };
  }
}

/**
 * A jest run without its reporter output: the tests it printed (the error kept as a note when it timed out, as those
 * are only the tests it reached), else the error.
 */
function printedResults(format: ParsedFormat, proc: ProcessResult, error: string): Pick<SuiteRun, 'results' | 'error'> {
  const results = format === 'jest' ? parsePrinted(`${proc.stdout}\n${proc.stderr}`) : {};
  if (!Object.keys(results).length) return { error };
  return proc.timedOut ? { results, error: `${error}; counted from the tests it printed` } : { results };
}

// ---------- time-bomb detection ----------

export interface Bomb {
  testId: string;
  /** Future dates (ISO) where the test failed in every run. */
  dates: string[];
  /** The test's failure message and stack (DETAIL_LINES lines), else the output tail of its first failing run. */
  output: string;
  /** Set when the "test" is the whole suite of an exit-code run (format 'exit'). */
  suiteLevel?: boolean;
  /** Set when a Node-offset failure also failed under libfaketime (the ground truth) at every date in `dates`. */
  confirmedBy?: 'libfaketime';
  /** The libfaketime command line that reproduces it at its first confirmed date. */
  reproduce?: string;
  /** Why a Node-offset failure could not be checked under libfaketime (FAKETIME_LIB is missing). */
  unconfirmed?: string;
}

/** A Node-offset failure that passed under libfaketime: not a time bomb, never sent to the Fixer. */
export interface Dismissal {
  file: string;
  /** The run date (ISO). */
  date: string;
  testIds: string[];
  nodeCommand: string;
  faketimeCommand: string;
  reason: string;
}

export const DISMISS_REASON = 'failed only under the Node Date offset; passed under libfaketime';

export interface Detection {
  bombs: Bomb[];
  /** Tests whose outcome differed between runs at the same date; they are dropped. */
  flaky: string[];
  /** Future dates where no run produced results although today did (the whole suite broke). */
  brokenDates: string[];
  /** Set when the suite does not run here (no test passes today, or the runner crashed): no date was compared. */
  cannotRun?: string;
  /** Node-offset failures that passed under libfaketime. */
  dismissed?: Dismissal[];
  /** The libfaketime runs' results by date (only the files they were narrowed to). */
  faketime?: Record<string, TestResults>;
}

export interface TravelOptions extends ClockOptions {
  dates?: readonly string[];
  /** Told when each suite run starts and finishes, for the night's log. */
  progress?: (message: string, data: Record<string, unknown>) => void;
  /** Runs each suite run at most once across stops (src/units.ts); by default it just runs. */
  once?: SuiteOnce;
}

export interface SuiteUnit {
  kind: 'suite' | 'confirm' | 'libfaketime';
  /** TODAY or the ISO date. */
  at: string;
  /** The test files a confirmation run narrows to; absent for the whole suite. */
  files?: string[];
  label: string;
}

export type SuiteOnce = (unit: SuiteUnit, work: () => Promise<SuiteRun>, describe: (run: SuiteRun) => string) => Promise<SuiteRun>;

/** A test missing from a parsed run counts as failed: it vanished at that date. */
function outcomeIn(run: SuiteRun, testId: string): Outcome {
  return run.results?.[testId] ?? 'fail';
}

function groupByDate(runs: SuiteRun[]): Map<string, SuiteRun[]> {
  const groups = new Map<string, SuiteRun[]>();
  for (const run of runs) groups.set(run.at, [...(groups.get(run.at) ?? []), run]);
  return groups;
}

/** Tests that passed in every run today; tests with mixed outcomes today go to `flaky`. */
function stablePassesToday(today: SuiteRun[], flaky: Set<string>): string[] {
  const ids = new Set(today.flatMap((run) => Object.keys(run.results ?? {})));
  return [...ids].filter((id) => {
    const outcomes = new Set(today.map((run) => outcomeIn(run, id)));
    if (outcomes.size > 1) flaky.add(id);
    return outcomes.size === 1 && outcomes.has('pass');
  });
}

function bombFor(testId: string, future: Map<string, SuiteRun[]>, flaky: Set<string>): Bomb | undefined {
  const dates: string[] = [];
  let output = '';
  for (const [date, group] of future) {
    if (group.some((run) => !run.results)) continue; // a broken run cannot confirm 2 of 2
    const fails = group.filter((run) => outcomeIn(run, testId) === 'fail');
    if (fails.length === group.length) {
      dates.push(date);
      output ||= fails.map((run) => run.details?.[testId]).find(Boolean) ?? fails[0].output;
    } else if (fails.length > 0) flaky.add(testId);
  }
  return dates.length > 0 && !flaky.has(testId) ? { testId, dates, output } : undefined;
}

/** A time bomb passes in every run today and fails in every run at some future date. */
export function detectBombs(runs: SuiteRun[]): Detection {
  const groups = groupByDate(runs);
  const today = (groups.get(TODAY) ?? []).filter((run) => run.results);
  groups.delete(TODAY);
  const flaky = new Set<string>();
  const candidates = today.length > 0 ? stablePassesToday(today, flaky) : [];
  const bombs = candidates.flatMap((id) => bombFor(id, groups, flaky) ?? []);
  const brokenDates = today.length > 0 ? [...groups].filter(([, g]) => g.every((run) => !run.results)).map(([d]) => d) : [];
  return { bombs, flaky: [...flaky].sort((a, b) => a.localeCompare(b)), brokenDates };
}

/** Tests that pass in the run today and fail (or vanished) in `run`. */
function newFailures(today: SuiteRun, run: SuiteRun): string[] {
  if (!today.results || !run.results) return [];
  return Object.entries(today.results).filter(([id, outcome]) => outcome === 'pass' && outcomeIn(run, id) === 'fail').map(([id]) => id);
}

/** The suite narrowed to these test files: they are appended to the test command. */
export function narrowSuite(spec: SuiteSpec, files: string[]): SuiteSpec {
  return { ...spec, command: `${spec.command} ${files.map(shellQuote).join(' ')}` };
}

/** The test files of these "file::title" ids (dotted names as paths), when every one names a file in cwd; else undefined. */
function testFiles(ids: string[], cwd: string): string[] | undefined {
  const files = new Set<string>();
  for (const id of ids) {
    const file = testFilePath(fileOf(id), cwd);
    if (!file) return undefined;
    files.add(file);
  }
  return [...files].sort((a, b) => a.localeCompare(b));
}

/**
 * Run only the files of the new failures at `at` once more; the other tests keep their first result. When a test id
 * names no file, or the narrowed run gives no results, the whole suite runs again instead.
 */
async function confirmRun(spec: SuiteSpec, first: SuiteRun, at: Date, files: string[] | undefined, options: ClockOptions): Promise<SuiteRun> {
  if (files) {
    const rerun = await runSuite(narrowSuite(spec, files), at, options);
    if (rerun.results) return { ...rerun, results: { ...first.results, ...rerun.results } };
  }
  return runSuite(spec, at, options);
}

function countRun(run: SuiteRun, today: SuiteRun | undefined) {
  const outcomes = Object.values(run.results ?? {});
  const passed = outcomes.filter((o) => o === 'pass').length;
  const failed = outcomes.filter((o) => o === 'fail').length;
  return { passed, failed, fresh: today ? newFailures(today, run).length : 0 };
}

/** What a finished run found, for the line that reuses it after a stop: "4 new failures". */
function describeRun(run: SuiteRun, today: SuiteRun | undefined): string {
  if (!run.results) return 'no results';
  const { passed, failed, fresh } = countRun(run, today);
  return today ? `${fresh} new failures` : `${passed} passed, ${failed} failed`;
}

/** One suite run with a log line when it starts and one with its duration and counts when it finishes. */
async function loggedRun(label: string, today: SuiteRun | undefined, work: () => Promise<SuiteRun>, options: TravelOptions): Promise<SuiteRun> {
  const say = options.progress ?? (() => {});
  say(`running ${label}`, { event: 'suite.start', label });
  const started = Date.now();
  const run = await work();
  const durationMs = Date.now() - started;
  const { passed, failed, fresh } = countRun(run, today);
  const counts = run.results ? `${passed} passed, ${failed} failed${today ? `, ${fresh} new failures vs today` : ''}` : `no results (${run.error})`;
  const clock = run.clock ? ` (clock: ${run.clock})` : '';
  const data = { event: 'suite.finish', label, at: run.at, durationMs, passed, failed, newFailures: fresh, ...(run.clock ? { clock: run.clock } : {}) };
  say(`${label} finished in ${duration(durationMs)}: ${counts}${clock}`, { ...data, ...(run.error ? { error: run.error } : {}) });
  return run;
}

/** A logged run that is one durable unit: after a stop, a finished one is read back instead of run again. */
function unitRun(unit: SuiteUnit, label: string, today: SuiteRun | undefined, work: () => Promise<SuiteRun>, options: TravelOptions): Promise<SuiteRun> {
  const once = options.once ?? ((_unit, run) => run());
  return once(unit, () => loggedRun(label, today, work, options), (run) => describeRun(run, today));
}

/** Why the suite cannot be compared across dates (no test passes today, or the runner crashed); else undefined. */
export function cannotRunReason(today: SuiteRun): string | undefined {
  const { passed, failed } = countRun(today, undefined);
  if (passed > 0) return undefined;
  const what = today.results ? `no test passes today (${passed} passed, ${failed} failed)` : `the runner gave no results (${today.error})`;
  const error = errorSummary(today.failures?.[0] ?? today.output);
  return error ? `${what}: ${error}` : what;
}

/** Jest's configuration error: its header, then the message lines up to its documentation link. */
const VALIDATION_ERROR = /●\s*Validation Error:[\s\S]*?(?=\n\s*Configuration Documentation:|$)/;
const VALIDATION_LINES = 12;

/** The first lines of an error; a jest Validation Error whole (its message follows the header after a blank line). */
export function errorSummary(text: string): string {
  const validation = VALIDATION_ERROR.exec(text.replace(ANSI_COLOR, ''))?.[0];
  return validation ? firstLines(validation, VALIDATION_LINES) : firstLines(text);
}

/** The night's lines for a suite that does not run here: the reason, then the first failure messages. */
function reportCannotRun(today: SuiteRun, reason: string, options: TravelOptions): void {
  const say = options.progress ?? (() => {});
  say(`the suite does not run here, no dates compared: ${reason}`, { event: 'suite.cannot-run', reason });
  for (const [i, failure] of (today.failures ?? []).entries()) {
    say(`failure ${i + 1} today: ${firstLines(failure)}`, { event: 'suite.failure', message: failure });
  }
}

/**
 * Run the suite once today and once at every future date; only where new failures appear, run just their test files
 * once more to confirm them (a test that passes the second time is flaky and dropped). Then detect the time bombs.
 * When the suite does not run here today, no future date is run: the result carries `cannotRun` instead.
 */
export async function timeTravel(spec: SuiteSpec, options: TravelOptions = {}): Promise<Detection & { runs: SuiteRun[] }> {
  const dates = (options.dates ?? FUTURE_DATES).map((d) => new Date(d));
  const total = dates.length + 1;
  const todayUnit: SuiteUnit = { kind: 'suite', at: TODAY, label: 'today' };
  const today = await unitRun(todayUnit, `the suite today (1/${total})`, undefined, () => runSuite(spec, undefined, options), options);
  const cannotRun = cannotRunReason(today);
  if (cannotRun) {
    reportCannotRun(today, cannotRun, options);
    return { runs: [today], bombs: [], flaky: [], brokenDates: [], cannotRun };
  }
  const runs = [today];
  for (const [i, at] of dates.entries()) {
    const day = at.toISOString().slice(0, 10);
    const unit: SuiteUnit = { kind: 'suite', at: at.toISOString(), label: day };
    const first = await unitRun(unit, `the suite at ${day} (${i + 2}/${total})`, today, () => runSuite(spec, at, options), options);
    runs.push(first);
    const suspects = newFailures(today, first);
    if (suspects.length === 0) continue;
    const files = testFiles(suspects, spec.cwd);
    const confirm: SuiteUnit = { kind: 'confirm', at: at.toISOString(), files: files ?? ['(whole suite)'], label: `the confirmation run at ${day}` };
    const label = `the ${suspects.length} new failure(s) at ${day} again to confirm them`;
    runs.push(await unitRun(confirm, label, today, () => confirmRun(spec, first, at, files, options), options));
  }
  const found = detectBombs(runs);
  // Only the command itself is suite-level: an exit-code run that printed its tests has per-test results.
  const bombs = found.bombs.map((bomb) => (spec.format === 'exit' && bomb.testId === spec.command ? { ...bomb, suiteLevel: true } : bomb));
  if (spec.clock !== 'node' || !bombs.length) return { runs, ...found, bombs };
  return { runs, ...found, ...(await confirmBombs(spec, bombs, options)) };
}

// ---------- confirmation under libfaketime ----------

/** Why Node-offset failures cannot be checked under libfaketime (its library FAKETIME_LIB is missing); else undefined. */
export function faketimeMissing(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const lib = env.FAKETIME_LIB || DEFAULT_FAKETIME_LIB;
  return existsSync(lib) ? undefined : `not checked under libfaketime: ${lib} does not exist`;
}

export interface FaketimeCheck {
  run: SuiteRun;
  /** The test files the run was narrowed to; undefined for the whole suite. */
  files?: string[];
  /** The same command (narrowed the same way) under the Node offset and under libfaketime. */
  nodeCommand: string;
  faketimeCommand: string;
}

/**
 * The tests' files (the whole suite when an id names no file) at `at` under libfaketime: one durable unit per date and
 * file set (kind "libfaketime"), so a resume never runs a confirmation again.
 */
export async function faketimeCheck(spec: SuiteSpec, at: string, testIds: string[], options: TravelOptions = {}): Promise<FaketimeCheck> {
  const files = testFiles(testIds, spec.cwd);
  const narrowed = files ? narrowSuite({ ...spec, clock: 'faketime' }, files) : { ...spec, clock: 'faketime' as const };
  const day = at.slice(0, 10);
  const unit: SuiteUnit = { kind: 'libfaketime', at, ...(files && { files }), label: `the libfaketime check at ${day}` };
  const label = `the ${testIds.length} Node-offset failure(s) at ${day} under libfaketime`;
  const run = await unitRun(unit, label, undefined, () => runSuite(narrowed, new Date(at), options), options);
  const env = options.env ?? process.env;
  const date = new Date(at);
  return { run, files, nodeCommand: clockCommandLine(narrowed.command, date, 'node', env), faketimeCommand: clockCommandLine(narrowed.command, date, 'faketime', env) };
}

/** True when the test also fails under libfaketime (a run without results cannot clear it). */
export const failsUnderFaketime = (check: FaketimeCheck, testId: string) => outcomeIn(check.run, testId) === 'fail';

export const dismissal = (check: FaketimeCheck, file: string, date: string, testIds: string[]): Dismissal =>
  ({ file, date, testIds, nodeCommand: check.nodeCommand, faketimeCommand: check.faketimeCommand, reason: DISMISS_REASON });

/**
 * Re-run the Node-offset bombs at each of their dates under libfaketime: a date where a test also fails there stays
 * (confirmed), one where it passes is dismissed; a bomb with no date left is not a bomb. Without libfaketime every bomb
 * is kept, marked unconfirmed.
 */
export async function confirmBombs(spec: SuiteSpec, bombs: Bomb[], options: TravelOptions = {}): Promise<Pick<Detection, 'bombs' | 'dismissed' | 'faketime'>> {
  const unconfirmed = faketimeMissing(options.env ?? process.env);
  if (unconfirmed) {
    return { bombs: bombs.map((bomb) => ({ ...bomb, unconfirmed })), dismissed: [], faketime: {} };
  }
  const checks = new Map<string, FaketimeCheck>();
  for (const date of [...new Set(bombs.flatMap((b) => b.dates))].sort((a, b) => a.localeCompare(b))) {
    checks.set(date, await faketimeCheck(spec, date, bombs.filter((b) => b.dates.includes(date)).map((b) => b.testId), options));
  }
  const dismissed = new Map<string, Dismissal>();
  const confirmed = bombs.flatMap((bomb) => {
    const dates = bomb.dates.filter((date) => failsUnderFaketime(checks.get(date) as FaketimeCheck, bomb.testId));
    for (const date of bomb.dates.filter((d) => !dates.includes(d))) {
      const file = fileOf(bomb.testId);
      const entry = dismissed.get(`${file}@${date}`) ?? dismissal(checks.get(date) as FaketimeCheck, file, date, []);
      entry.testIds.push(bomb.testId);
      dismissed.set(`${file}@${date}`, entry);
    }
    if (!dates.length) return [];
    return [{ ...bomb, dates, confirmedBy: 'libfaketime' as const, reproduce: (checks.get(dates[0]) as FaketimeCheck).faketimeCommand }];
  });
  const faketime = Object.fromEntries([...checks].flatMap(([date, check]) => (check.run.results ? [[date, check.run.results]] : [])));
  return { bombs: confirmed, dismissed: [...dismissed.values()], faketime };
}
