// The Gatekeeper: a pure decision, no LLM. Merge only when the suite stays green on every date,
// the fix policy passes and the pull request's quality gate is OK; one hand-back, then refusal.
import { TODAY, type TestResults } from './clock.ts';
import type { PolicyResult } from './policy.ts';

/** The first fix plus one hand-back to the Fixer. */
export const MAX_ATTEMPTS = 2;
const LISTED_TESTS = 5;

export interface GateInput {
  /** Results before the fix, keyed by TODAY and each future date. */
  before: Record<string, TestResults>;
  /** Results with the fix, same keys. */
  after: Record<string, TestResults>;
  policy: PolicyResult;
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

/**
 * Rule a: at every date, each test that passed today, or at that date, before the fix must pass with
 * the fix (a missing test counts as failed). Failures that existed before are tolerated.
 */
export function suiteProblems(before: Record<string, TestResults>, after: Record<string, TestResults>): string[] {
  const baseline = before[TODAY] ?? {};
  return Object.entries(before).flatMap(([date, results]) => {
    const fixed = after[date];
    if (!fixed) return [`no suite run at ${date}`];
    const mustPass = Object.keys({ ...baseline, ...results }).filter((id) => baseline[id] === 'pass' || results[id] === 'pass');
    const broken = mustPass.filter((id) => fixed[id] !== 'pass');
    return broken.length > 0 ? [`${broken.length} test(s) fail at ${date}: ${listTests(broken)}`] : [];
  });
}

/** Rule b: every policy violation, named by rule and line. */
export function policyProblems(policy: PolicyResult): string[] {
  return policy.violations.map((v) => `policy ${v.rule} at ${v.file}:${v.line}`);
}

export function decide(input: GateInput): GateDecision {
  const problems = [...suiteProblems(input.before, input.after), ...policyProblems(input.policy)];
  if (problems.length === 0) {
    if (input.qualityGate === 'OK') return { action: 'merge' };
    problems.push(`quality gate ${input.qualityGate ?? 'missing'}`);
  }
  const reason = problems.join('; ');
  return input.attempt < MAX_ATTEMPTS ? { action: 'retry', reason } : { action: 'refuse', reason };
}
