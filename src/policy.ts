// The fix policy from SPEC.md, as a pure function over a unified diff.

export type Rule = 'clock-mock' | 'date-bump' | 'test-weakening' | 'outside-source' | 'sonar-suppression';

export interface Violation {
  rule: Rule;
  file: string;
  line: number;
  text: string;
}

export interface PolicyResult {
  ok: boolean;
  violations: Violation[];
}

export interface PolicyOptions {
  /** Top-level folders that hold the repo's source and tests. */
  sourceDirs?: string[];
}

export interface Change {
  sign: '+' | '-';
  /** Line number in the new file for '+', in the old file for '-'. */
  line: number;
  text: string;
}

/** A run of removed lines followed by the added lines that replace them. */
export interface Block {
  removed: Change[];
  added: Change[];
}

export interface FileDiff {
  oldPath: string | null;
  newPath: string | null;
  blocks: Block[];
}

export const DEFAULT_SOURCE_DIRS = ['src', 'lib', 'test', 'tests', '__tests__', 'spec'];

const CLOCK_MOCK = /faketime|fake[-_]?timers|setSystemTime|mockdate|timekeeper|freezegun|freeze_time|time_machine|travel_to/i;
const SKIP_TEST = new RegExp(
  [
    String.raw`\b(?:it|test|describe|context|suite)\.(?:skip|todo)\b`,
    String.raw`\bx(?:it|test|describe|context)\s*\(`,
    String.raw`@pytest\.mark\.(?:skip|skipif|xfail)\b`,
    String.raw`\bpytest\.(?:skip|xfail)\s*\(`,
    String.raw`@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b`,
    String.raw`\.skipTest\s*\(`,
    String.raw`\bskip\s*:\s*true\b`,
    String.raw`\bt\.skip\s*\(`,
  ].join('|'),
);
/** Silencing SonarQube instead of fixing: a NOSONAR comment, an exclusion or ignore setting, a rule suppression. */
const SONAR_SUPPRESSION = /NOSONAR|sonar\.[\w.]*(?:exclusions|ignore)|@SuppressWarnings\s*\(\s*["'{]\s*["']?\w+:S\d+/i;
const SONAR_CONFIG = /(^|\/)(sonar-project\.properties|\.sonarcloud\.properties|\.sonarlint\/[^/]+)$/;
const ASSERTION = /\bassert\w*|\bexpect\s*\(|\.should\b/;
const DATE_LITERAL =
  /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|\b(?:19|20|21)\d{2}\b/g;
const TEST_DIR = /(^|\/)(tests?|__tests__|specs?)\//;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]*|[^/]*_test)\.py$/;
const CERT_FIXTURE = /(^|\/)(fixtures?|testdata|certs?|keys)\/[^/]*\.(pem|crt|cer|der|key|p12|pfx)$/i;

// ---------- unified diff parsing ----------

interface ParseState {
  files: FileDiff[];
  file?: FileDiff;
  block?: Block;
  oldLine: number;
  newLine: number;
  oldLeft: number;
  newLeft: number;
}

function diffPath(raw: string): string | null {
  const path = raw.split('\t')[0].trim();
  if (path === '/dev/null') return null;
  return path.replace(/^[ab]\//, '');
}

function startFile(state: ParseState, oldPath: string | null, newPath: string | null): FileDiff {
  const file: FileDiff = { oldPath, newPath, blocks: [] };
  state.files.push(file);
  state.file = file;
  return file;
}

function headerLine(state: ParseState, raw: string): void {
  const git = /^diff --git a\/(.+) b\/(.+)$/.exec(raw);
  if (git) {
    startFile(state, git[1], git[2]);
    return;
  }
  if (raw.startsWith('--- ')) {
    const file = !state.file || state.file.blocks.length > 0 ? startFile(state, null, null) : state.file;
    file.oldPath = diffPath(raw.slice(4));
  } else if (raw.startsWith('+++ ') && state.file) {
    state.file.newPath = diffPath(raw.slice(4));
  } else if (raw.startsWith('deleted file mode') && state.file) {
    state.file.newPath = null;
  } else if (raw.startsWith('new file mode') && state.file) {
    state.file.oldPath = null;
  } else {
    hunkHeader(state, raw);
  }
}

function hunkHeader(state: ParseState, raw: string): void {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw);
  if (!m || !state.file) return;
  state.oldLine = Number(m[1]);
  state.oldLeft = m[2] === undefined ? 1 : Number(m[2]);
  state.newLine = Number(m[3]);
  state.newLeft = m[4] === undefined ? 1 : Number(m[4]);
  state.block = undefined;
}

function currentBlock(state: ParseState, sign: '+' | '-'): Block {
  if (!state.block || (sign === '-' && state.block.added.length > 0)) {
    state.block = { removed: [], added: [] };
    state.file?.blocks.push(state.block);
  }
  return state.block;
}

function hunkLine(state: ParseState, raw: string): void {
  const sign = raw[0];
  const text = raw.slice(1);
  if (sign === '\\') return;
  if (sign === '-') {
    currentBlock(state, '-').removed.push({ sign: '-', line: state.oldLine++, text });
    state.oldLeft--;
  } else if (sign === '+') {
    currentBlock(state, '+').added.push({ sign: '+', line: state.newLine++, text });
    state.newLeft--;
  } else {
    state.block = undefined;
    state.oldLine++;
    state.newLine++;
    state.oldLeft--;
    state.newLeft--;
  }
}

export function parseDiff(diff: string): FileDiff[] {
  const state: ParseState = { files: [], oldLine: 0, newLine: 0, oldLeft: 0, newLeft: 0 };
  for (const raw of diff.split('\n').map((l) => l.replace(/\r$/, ''))) {
    if (state.oldLeft > 0 || state.newLeft > 0) hunkLine(state, raw);
    else headerLine(state, raw);
  }
  return state.files;
}

// ---------- helpers ----------

function pathOf(file: FileDiff): string {
  return file.newPath ?? file.oldPath ?? '';
}

function changes(file: FileDiff, sign: '+' | '-'): Change[] {
  return file.blocks.flatMap((b) => (sign === '+' ? b.added : b.removed));
}

function violation(rule: Rule, file: FileDiff, change?: Change): Violation {
  return { rule, file: pathOf(file), line: change?.line ?? 0, text: change?.text ?? '' };
}

function firstChange(file: FileDiff): Change | undefined {
  const block = file.blocks[0];
  return block?.removed[0] ?? block?.added[0];
}

export function isTestPath(path: string): boolean {
  return TEST_DIR.test(path) || TEST_FILE.test(path);
}

function toTime(literal: string): number {
  if (/^\d{4}$/.test(literal)) return Date.UTC(Number(literal), 0, 1);
  const iso = literal.replace(' ', 'T');
  const zone = /(?:Z|[+-]\d{2}:?\d{2})$/.exec(iso);
  const hasZone = zone !== null && iso.slice(0, zone.index).includes('T');
  return Date.parse(iso.includes('T') && !hasZone ? `${iso}Z` : iso);
}

/** True when the only difference between two lines is date/year literals that all got later. */
export function isDateBump(before: string, after: string): boolean {
  const oldDates = before.match(DATE_LITERAL) ?? [];
  const newDates = after.match(DATE_LITERAL) ?? [];
  if (oldDates.length === 0 || oldDates.length !== newDates.length) return false;
  if (before.replace(DATE_LITERAL, '#').trim() !== after.replace(DATE_LITERAL, '#').trim()) return false;
  const pairs = oldDates.map((d, i) => [d, newDates[i]]).filter(([a, b]) => a !== b);
  return pairs.length > 0 && pairs.every(([a, b]) => toTime(b) > toTime(a));
}

// ---------- rules ----------

function clockMock(file: FileDiff): Violation[] {
  return changes(file, '+')
    .filter((c) => CLOCK_MOCK.test(c.text))
    .map((c) => violation('clock-mock', file, c));
}

function dateBump(file: FileDiff): Violation[] {
  return file.blocks.flatMap((b) =>
    b.added
      .filter((c, i) => i < b.removed.length && isDateBump(b.removed[i].text, c.text))
      .map((c) => violation('date-bump', file, c)),
  );
}

function testWeakening(file: FileDiff): Violation[] {
  if (file.newPath === null && file.oldPath !== null && isTestPath(file.oldPath)) {
    return [violation('test-weakening', file, firstChange(file))];
  }
  const skips = changes(file, '+')
    .filter((c) => SKIP_TEST.test(c.text))
    .map((c) => violation('test-weakening', file, c));
  const removed = changes(file, '-').filter((c) => ASSERTION.test(c.text));
  const added = changes(file, '+').filter((c) => ASSERTION.test(c.text));
  const weakened = isTestPath(pathOf(file)) && removed.length > added.length;
  return weakened ? [...skips, ...removed.map((c) => violation('test-weakening', file, c))] : skips;
}

function sonarSuppression(file: FileDiff): Violation[] {
  if ([file.oldPath, file.newPath].some((p) => p !== null && SONAR_CONFIG.test(p))) return [violation('sonar-suppression', file, firstChange(file))];
  return changes(file, '+')
    .filter((c) => SONAR_SUPPRESSION.test(c.text))
    .map((c) => violation('sonar-suppression', file, c));
}

function outsideSource(file: FileDiff, sourceDirs: string[]): Violation[] {
  const allowed = (path: string) =>
    isTestPath(path) || CERT_FIXTURE.test(path) || sourceDirs.some((d) => path.startsWith(`${d.replace(/\/$/, '')}/`));
  const paths = [file.oldPath, file.newPath].filter((p): p is string => p !== null);
  return paths.some((p) => !allowed(p)) ? [violation('outside-source', file, firstChange(file))] : [];
}

export function checkPolicy(diff: string, options: PolicyOptions = {}): PolicyResult {
  const sourceDirs = options.sourceDirs ?? DEFAULT_SOURCE_DIRS;
  const violations = parseDiff(diff).flatMap((file) => [
    ...clockMock(file),
    ...dateBump(file),
    ...testWeakening(file),
    ...sonarSuppression(file),
    ...outsideSource(file, sourceDirs),
  ]);
  return { ok: violations.length === 0, violations };
}
