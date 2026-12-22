// The SonarQube solve loop: when a pull request's quality gate fails or its analysis reports new issues, Tirion gets
// them once more in the same worktree; the gate then checks, pushes and analyses the new commit. At most
// MAX_SOLVE_ROUNDS rounds, each a durable unit (repo + commit + round), so a resume never repeats a finished round.
import type { QualityGate, SonarClient, SonarIssue } from './sonar.ts';
import type { DoOnce } from './units.ts';

export const MAX_SOLVE_ROUNDS = 2;
const LISTED_ISSUES = 10;

/** One new open issue of the pull request, as Tirion and the reports see it. */
export interface SonarFinding {
  rule: string;
  severity?: string;
  file: string;
  line?: number;
  message: string;
}

/** What one analysis of the pull request said: its gate status, the failed conditions and the new open issues. */
export interface SonarFindings {
  gate: string;
  conditions: string[];
  issues: SonarFinding[];
}

/** One solve round: what the analysis before it found, Tirion's commit, and what the analysis of that commit said. */
export interface SonarRound {
  round: number;
  found: SonarFindings;
  /** Tirion's commit, pushed to the pull request; unset when the round stopped before a push. */
  commit?: string;
  /** The fix's whole diff after the round (against the upstream head), so a resume can put it back. */
  diff?: string;
  /** The analysis of that commit. */
  after?: SonarFindings;
  /** Why the round stopped before a push (policy, suite, speed, or no change). */
  problems?: string[];
  rule?: string;
}

/** What a round's work returns: the new commit and its analysis, or the problems that stopped it. */
export type RoundResult = { commit: string; diff: string; after: SonarFindings } | { problems: string[]; rule?: string };

export interface SolveInput {
  once: DoOnce;
  repo: string;
  /** The group's id, part of each round's key. */
  group: string;
  /** What the first analysis looked at (the hash of the fix's diff), part of the first round's key. */
  commit: string;
  findings: SonarFindings;
  /** Tirion's fix, the checks, the push and the analysis of the new commit, after the previous round (if any). */
  work: (round: number, found: SonarFindings, previous?: SonarRound) => Promise<RoundResult>;
  log: (line: string, data: Record<string, unknown>) => void;
  maxRounds?: number;
}

export interface SolveResult {
  rounds: SonarRound[];
  /** The last analysis. */
  findings: SonarFindings;
  /** Set when a round stopped on a local check: the gate refuses for it. */
  problems?: string[];
  rule?: string;
  /** Why the rounds were skipped on a failing gate (noRoundReason). */
  skipped?: string;
}

const fileOf = (component: string) => component.slice(component.indexOf(':') + 1);

/** An issue of the search, in the fields Tirion and the reports need. */
export function finding(issue: SonarIssue): SonarFinding {
  return { rule: issue.rule, ...(issue.severity && { severity: issue.severity }), file: fileOf(issue.component), ...(issue.line && { line: issue.line }), message: issue.message };
}

const COMPARATORS: Record<string, string> = { LT: '<', GT: '>', EQ: '=', NE: '!=' };
/** A failed condition on a coverage metric (new_coverage, new_line_coverage, new_branch_coverage, ...). */
const COVERAGE_CONDITION = /^\S*coverage /;

/** "new_coverage 41.2 < 80": one failed condition of the gate, its actual value against its threshold. */
function conditionText(condition: Record<string, unknown>): string {
  const { metricKey, comparator, errorThreshold, actualValue } = condition;
  const op = COMPARATORS[String(comparator)] ?? String(comparator ?? '?');
  return `${String(metricKey)} ${String(actualValue ?? '?')} ${op} ${String(errorThreshold ?? '?')}`;
}

/** The gate of the pull request, its failed conditions and its new open issues. */
export async function readFindings(sonar: Pick<SonarClient, 'qualityGateStatus' | 'searchIssues'>, projectKey: string, pullRequest: string): Promise<SonarFindings> {
  const gate: QualityGate = await sonar.qualityGateStatus(projectKey, { pullRequest });
  const issues = await sonar.searchIssues(projectKey, { pullRequest });
  const conditions = gate.conditions.filter((c) => c.status === 'ERROR').map(conditionText);
  return { gate: gate.status, conditions, issues: issues.map(finding) };
}

/** A round is due when the gate did not pass or the analysis reported new issues. */
export const needsSolving = (findings: SonarFindings) => findings.gate !== 'OK' || findings.issues.length > 0;

/** "SonarQube quality gate failed: new_coverage 41.2 < 80" */
export const gateFailed = (findings: SonarFindings) => `SonarQube quality gate failed: ${findings.conditions.join('; ') || findings.gate}`;

/**
 * Why no round runs on a gate that fails only on coverage with no issue: there is nothing for Tirion to fix, the
 * tests' coverage of the new lines is what the gate measures. Undefined when a round can help.
 */
export function noRoundReason(findings: SonarFindings): string | undefined {
  const { gate, conditions, issues } = findings;
  if (gate === 'OK' || issues.length || !conditions.length || !conditions.every((c) => COVERAGE_CONDITION.test(c))) return undefined;
  return `the only failing condition is coverage and there are no issues (${conditions.join('; ')})`;
}

/** "js:S1481 src/a.js:3 Remove this unused variable" */
export const findingLine = (f: SonarFinding) => `${f.rule}${f.severity ? ` (${f.severity})` : ''} ${f.file}${f.line ? `:${f.line}` : ''} ${f.message}`;

/** The issues of a round that the analysis of Tirion's commit no longer reports. */
export function fixedIn(round: SonarRound): SonarFinding[] {
  if (!round.after) return [];
  const left = new Set(round.after.issues.map((f) => `${f.rule}\n${f.file}\n${f.message}`));
  return round.found.issues.filter((f) => !left.has(`${f.rule}\n${f.file}\n${f.message}`));
}

/** Every issue Tirion fixed over the rounds. */
export const solvedIssues = (rounds: SonarRound[]) => rounds.flatMap(fixedIn);

/** "gate ERROR, 2 issue(s): js:S1481, js:S125" */
export function findingsSummary(f: SonarFindings): string {
  const rules = f.issues.slice(0, LISTED_ISSUES).map((i) => i.rule);
  const more = f.issues.length > LISTED_ISSUES ? ` and ${f.issues.length - LISTED_ISSUES} more` : '';
  const failed = f.conditions.length ? `failed (${f.gate}): ${f.conditions.join('; ')};` : `failed (${f.gate}),`;
  return `gate ${f.gate === 'OK' ? 'passed,' : failed} ${f.issues.length} issue(s)${rules.length ? `: ${rules.join(', ')}${more}` : ''}`;
}

/** One line per round, for the night log and the pull request body. */
export function roundLine(round: SonarRound): string {
  const before = `round ${round.round}: ${findingsSummary(round.found)}`;
  if (!round.commit || !round.after) return `${before}; stopped before a push: ${round.problems?.join('; ') ?? 'no reason recorded'}`;
  return `${before}; Tirion's commit ${round.commit.slice(0, 7)}; then ${findingsSummary(round.after)}`;
}

/** What the gate still holds against the pull request after the last round, for a refusal. */
export function remaining(findings: SonarFindings): string[] {
  return [...findings.conditions.map((c) => `failed condition ${c}`), ...findings.issues.map(findingLine)];
}

/** The task of one solve round for Tirion. */
export function solveTask(repo: string, found: SonarFindings, policy: string): string {
  return [
    `SonarQube flagged these in your change to ${repo} (quality gate ${found.gate}):`,
    [...found.conditions.map((c) => `- failed condition: ${c}`), ...found.issues.map((f) => `- ${findingLine(f)}`)].join('\n'),
    'Fix them without changing behaviour, without suppressing rules (no NOSONAR, no exclusions, no config changes) and without touching unrelated code. Commit nothing.',
    'After editing, check the files you changed with your SonarQube tools (the "sonarqube" MCP server, when it is available) and fix what they report.',
    policy,
  ].join('\n\n');
}

/** The rounds: each due round runs once (a durable unit), and a round stopped by a local check ends them. */
export async function solveLoop(input: SolveInput): Promise<SolveResult> {
  const rounds: SonarRound[] = [];
  let { findings, commit } = input;
  for (let round = 1; round <= (input.maxRounds ?? MAX_SOLVE_ROUNDS) && needsSolving(findings); round++) {
    const skipped = noRoundReason(findings);
    if (skipped) {
      input.log(`SonarQube round ${round} skipped: ${skipped}`, { event: 'sonar.round.skipped', groupId: input.group, round, reason: skipped });
      return { rounds, findings, skipped };
    }
    const found = findings;
    const unit = { role: 'gatekeeper', repo: input.repo, kind: 'sonar-round', commit, at: `${input.group}#${round}`, label: `SonarQube round ${round} of ${input.group}` };
    const done = await input.once(unit, async () => {
      const result: SonarRound = { round, found, ...(await input.work(round, found, rounds.at(-1))) };
      input.log(`SonarQube ${roundLine(result)}`, { event: 'sonar.round', groupId: input.group, round, fixed: fixedIn(result).length });
      return result;
    }, { describe: (r) => (r.commit ? `commit ${r.commit.slice(0, 7)}` : 'stopped before a push') });
    rounds.push(done);
    if (!done.commit || !done.after) return { rounds, findings, problems: done.problems, rule: done.rule };
    findings = done.after;
    commit = done.commit;
  }
  return { rounds, findings };
}

/** The gate's decision after the rounds: a round stopped by a local check, or a gate still failing, refuses. */
export function solvedVerdict(solved: SolveResult): { action: 'merge' } | { action: 'refuse'; rule: string; reason: string } {
  if (solved.problems) return { action: 'refuse', rule: solved.rule ?? 'c quality gate', reason: solved.problems.join('; ') };
  if (solved.findings.gate === 'OK') return { action: 'merge' };
  if (!solved.rounds.length) return { action: 'refuse', rule: 'c quality gate', reason: gateFailed(solved.findings) };
  const left = remaining(solved.findings).join('; ') || 'no details';
  return { action: 'refuse', rule: 'c quality gate', reason: `quality gate ${solved.findings.gate} after ${solved.rounds.length} SonarQube round(s): ${left}` };
}

/** The pull request body's "SonarQube rounds" section; empty when no round ran and none was skipped. */
export function roundsSection(rounds: SonarRound[], skipped?: string): string[] {
  if (!rounds.length && !skipped) return [];
  const skip = skipped ? [`- skipped: ${skipped}`] : [];
  const listed = (r: SonarRound) => r.found.issues.map((f) => `  - \`${f.rule}\` ${f.file}${f.line ? `:${f.line}` : ''}: ${f.message}`);
  return ['## SonarQube rounds', '', ...rounds.flatMap((r) => [`- ${roundLine(r)}`, ...listed(r)]), ...skip, ''];
}
