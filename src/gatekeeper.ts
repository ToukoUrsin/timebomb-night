// The Gatekeeper: a pure decision, no LLM. Merge only when the suite stays green on every date,
// the fix policy passes and the pull request's quality gate is OK; one hand-back, then refusal.
import { TODAY, inFiles, type TestResults } from './clock.ts';
import { duration } from './log.ts';
import type { PolicyResult } from './policy.ts';

/** The first fix plus one hand-back to the Fixer. */
export const MAX_ATTEMPTS = 2;
const LISTED_TESTS = 5;
/** How much slower the group's tests may get: a source fix, and a fix of test files only (fixtures cost time). */
const SLOWER_LIMITS = { source: { factor: 2, slackMs: 5_000 }, tests: { factor: 3, slackMs: 30_000 } };

export interface GateInput {
  /** Every problem the checks found (suite, then policy); empty when they all passed. */
  problems: string[];
  /** The pull request's quality gate status, or null when there is none (not analysed). */
  qualityGate: string | null;
  /** 1 for the first fix, 2 after a hand-back. */
  attempt: number;
}

export type GateDecision = { action: 'merge' } | { action: 'retry'; reason: string } | { action: 'refuse'; reason: string };

function listTests(ids: string[]): string {
  const more = ids.length > LISTED_TESTS ? ` and ${ids.length - LISTED_TESTS} more` : '';
  return `${ids.slice(0, LISTED_TESTS).join(', ')}${more}`;
}

/** The problem of these tests failing at a date; none when there are none. */
export const failingAt = (ids: string[], date: string): string[] => (ids.length ? [`${ids.length} test(s) fail at ${date}: ${listTests(ids)}`] : []);

/** The tests that passed in every run before the fix: the baseline at a date no run covered. */
function steadyPasses(before: Record<string, TestResults>): TestResults {
  const runs = Object.values(before);
  const ids = Object.keys(before[TODAY] ?? {}).filter((id) => runs.every((results) => results[id] === 'pass'));
  return Object.fromEntries(ids.map((id) => [id, 'pass' as const]));
}

/** The fixed group as the suite check sees it. */
export interface FixedGroup {
  /** The group's tests: they must pass at its own dates. */
  tests: string[];
  /** The group's own dates: today and the date(s) it first failed at. */
  dates: string[];
  /** An exit-code group: its one "test" is the whole suite, so a failure before the fix leaves a date unknown. */
  suiteLevel?: boolean;
}

/** What the suite check found: the problems that block, and the failures that were already there before the fix. */
export interface SuiteCheck {
  problems: string[];
  notes: string[];
  /** The tests that block: they passed there before the fix (or are the group's own) and fail with it. */
  broken: string[];
}

function alreadyFailing(ids: string[], date: string, suiteLevel?: boolean): string {
  if (suiteLevel) return `unknown at ${date}: the suite already failed there before the fix`;
  return `${ids.length} test(s) already failing before the fix at ${date}: ${listTests(ids)}`;
}

function dateCheck(baseline: TestResults, fixed: TestResults | undefined, group: FixedGroup, date: string): SuiteCheck {
  if (!fixed) return { problems: [`no suite run at ${date}`], notes: [], broken: [] };
  const own = group.dates.includes(date) ? group.tests : [];
  const mustPass = [...new Set([...Object.keys(baseline).filter((id) => baseline[id] === 'pass'), ...own])];
  const broken = mustPass.filter((id) => fixed[id] !== 'pass');
  const old = Object.keys(baseline).filter((id) => baseline[id] === 'fail' && !mustPass.includes(id) && fixed[id] !== 'pass');
  return { problems: failingAt(broken, date), notes: old.length > 0 ? [alreadyFailing(old, date, group.suiteLevel)] : [], broken };
}

/**
 * Rule a: at each checked date the suite with the fix is compared with the traveller's run at that date before it
 * (at a date no run covered: with every test that never failed). Only new failures block: a test that passed there
 * before and fails (or vanished) with the fix. The group's own tests must also pass at its own dates. A failure that
 * was already there at that date, such as another group's time bomb, is noted as already failing and does not block.
 */
export function suiteCheck(before: Record<string, TestResults>, after: Record<string, TestResults>, group: FixedGroup, dates = Object.keys(before)): SuiteCheck {
  const steady = steadyPasses(before);
  const checks = dates.map((date) => dateCheck(before[date] ?? steady, after[date], group, date));
  return { problems: checks.flatMap((c) => c.problems), notes: checks.flatMap((c) => c.notes), broken: [...new Set(checks.flatMap((c) => c.broken))] };
}

/** The new failures the flaky guard runs again: not one of the group's tests and not in a file the fix changed. */
export function flakyCandidates(broken: string[], groupTests: string[], changed: string[]): string[] {
  return broken.filter((id) => !groupTests.includes(id) && !inFiles(id, changed));
}

/**
 * The flaky guard's verdict on a new failure, from its runs again at the same date: caused by the fix only when it
 * fails again with the fix (no result counts as failing) and passes again without it.
 */
export function causedByFix(id: string, withFix: TestResults | null, withoutFix: TestResults | null): boolean {
  return withFix?.[id] !== 'pass' && withoutFix?.[id] === 'pass';
}

/** The cheap check: the group's own tests, run from their files only, must pass at its first failing date. */
export function groupProblems(results: TestResults | null, fix: string[], date: string): string[] {
  if (!results) return [`no results for the group's files at ${date}`];
  return failingAt(fix.filter((id) => results[id] !== 'pass'), date);
}

/**
 * The speed check: the group's test files at today with the fix against before it. A source fix may take up to twice
 * as long or 5 s more, whichever is more; a fix of test files only (e.g. regenerated certificates) three times as long
 * or 30 s more. The slack keeps a cold first run or a second of noise from refusing a fix.
 */
export function speedProblems(beforeMs: number, afterMs: number, testOnly = false): string[] {
  const { factor, slackMs } = SLOWER_LIMITS[testOnly ? 'tests' : 'source'];
  if (afterMs <= Math.max(factor * beforeMs, beforeMs + slackMs)) return [];
  return [`the group's tests take ${duration(afterMs)} at today with the fix, ${duration(beforeMs)} before it (more than ${factor}x and ${duration(slackMs)} slower)`];
}

/** Rule b: every policy violation, named by rule and line. */
export function policyProblems(policy: PolicyResult): string[] {
  return policy.violations.map((v) => `policy ${v.rule} at ${v.file}:${v.line}`);
}

export function decide(input: GateInput): GateDecision {
  const problems = [...input.problems];
  if (problems.length === 0) {
    if (input.qualityGate === 'OK') return { action: 'merge' };
    problems.push(`quality gate ${input.qualityGate ?? 'missing'}`);
  }
  const reason = problems.join('; ');
  return input.attempt < MAX_ATTEMPTS ? { action: 'retry', reason } : { action: 'refuse', reason };
}
