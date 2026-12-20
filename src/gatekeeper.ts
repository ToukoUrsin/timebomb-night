// The Gatekeeper: a pure decision, no LLM. Merge only when the suite stays green on every date,
// the fix policy passes and the pull request's quality gate is OK; one hand-back, then refusal.
import { TODAY, type TestResults } from './clock.ts';
import type { PolicyResult } from './policy.ts';

/** The first fix plus one hand-back to the Fixer. */
export const MAX_ATTEMPTS = 2;
const LISTED_TESTS = 5;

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

const failing = (ids: string[], date: string) => `${ids.length} test(s) fail at ${date}: ${listTests(ids)}`;

/** The tests that passed in every run before the fix: the baseline at a date no run covered. */
function steadyPasses(before: Record<string, TestResults>): TestResults {
  const runs = Object.values(before);
  const ids = Object.keys(before[TODAY] ?? {}).filter((id) => runs.every((results) => results[id] === 'pass'));
  return Object.fromEntries(ids.map((id) => [id, 'pass' as const]));
}

/**
 * Rule a: at each checked date, every test that passed there before the fix (at a date no run covered: every test
 * that never failed) and every test of the fixed group must pass with the fix; a missing test counts as failed.
 * Failures that existed before, such as other groups' time bombs, are tolerated.
 */
export function suiteProblems(before: Record<string, TestResults>, after: Record<string, TestResults>, fix: string[], dates = Object.keys(before)): string[] {
  const steady = steadyPasses(before);
  return dates.flatMap((date) => {
    const fixed = after[date];
    if (!fixed) return [`no suite run at ${date}`];
    const baseline = before[date] ?? steady;
    const mustPass = [...new Set([...Object.keys(baseline).filter((id) => baseline[id] === 'pass'), ...fix])];
    const broken = mustPass.filter((id) => fixed[id] !== 'pass');
    return broken.length > 0 ? [failing(broken, date)] : [];
  });
}

/** The cheap check: the group's own tests, run from their files only, must pass at its first failing date. */
export function groupProblems(results: TestResults | null, fix: string[], date: string): string[] {
  if (!results) return [`no results for the group's files at ${date}`];
  const broken = fix.filter((id) => results[id] !== 'pass');
  return broken.length > 0 ? [failing(broken, date)] : [];
}

/**
 * The dates of the full-suite gate runs. `urgent`: today, the group's first failing date and every run date where a
 * test that passed today failed before. `quiet`: the other run dates, run only once the urgent ones pass.
 */
export function gateDates(before: Record<string, TestResults>, firstFailingDate: string): { urgent: string[]; quiet: string[] } {
  const today = before[TODAY] ?? {};
  const hadFailures = (date: string) => Object.keys(today).some((id) => today[id] === 'pass' && before[date][id] !== 'pass');
  const runDates = Object.keys(before).filter((date) => date !== TODAY);
  const urgent = [...new Set([TODAY, firstFailingDate, ...runDates.filter(hadFailures)])];
  return { urgent, quiet: runDates.filter((date) => !urgent.includes(date)) };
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
