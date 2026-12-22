// The body of the pull request the Gatekeeper opens on our fork: everything a maintainer needs, on one screen.
import { TODAY } from './clock.ts';
import type { DatedGroup, FileChange } from './crew.ts';
import { roundsSection, type SonarRound } from './solve.ts';
import { FIX_KIND_PREFIX } from './tirion.ts';

const MESSAGE_CHARS = 200;
const SIGNATURE = 'Found and fixed overnight by Time Bomb Night (Omega crew, fix written by Tirion).';
const POLICY_PASSED = 'passed (no frozen or mocked clock, no date moved further out, no test skipped or weakened, no file outside source and tests)';

/** One gate run on the fix: what ran, at which date, and how many of its tests passed. */
export interface GateRunCount {
  what: string;
  date: string;
  passed: number;
  total: number;
}

/** The group's tests at today, before and with the fix. */
export interface SpeedCheck {
  beforeMs: number;
  afterMs: number;
}

/** The pull request's SonarQube quality gate status and the page of its analysis. */
export interface QualityGateLink {
  status: string;
  url: string;
  /** The failed conditions, actual against threshold ("new_coverage 0.0 < 80"). */
  conditions?: string[];
}

export interface PrBodyInput {
  group: Pick<DatedGroup, 'testIds' | 'firstFailingDate' | 'daysOfWarning' | 'foundOn' | 'output'>;
  /** Tirion's own short summary of the fix. */
  explanation: string;
  files: FileChange[];
  gatePath: string;
  runs: GateRunCount[];
  /** Unset when the group has no test file of its own to time. */
  speed?: SpeedCheck;
  /** Unset while the analysis has not finished. */
  qualityGate?: QualityGateLink;
  /** The SonarQube rounds Tirion had on this pull request (src/solve.ts). */
  sonarRounds?: SonarRound[];
  /** Why the SonarQube rounds were skipped on a failing gate. */
  sonarSkipped?: string;
}

/** "today" for TODAY, else the day (YYYY-MM-DD) of an ISO date. */
export const dayOf = (date: string) => (date === TODAY ? 'today' : date.slice(0, 10));

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** The first non-empty line of the failure output, cut short. */
export function firstLine(output: string): string {
  const line = output.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > MESSAGE_CHARS ? `${line.slice(0, MESSAGE_CHARS)}...` : line;
}

function speedLine(speed?: SpeedCheck): string {
  if (!speed) return '- Speed check: not run (the group has no test file of its own to time)';
  return `- Speed check: the group's tests took ${seconds(speed.beforeMs)} before the fix and ${seconds(speed.afterMs)} with it`;
}

function qualityGateLine(gate?: QualityGateLink): string {
  if (!gate) return 'analysis pending';
  const failed = gate.conditions?.length ? ` (failed: ${gate.conditions.join('; ')})` : '';
  return `**${gate.status}**${failed} ([analysis](${gate.url}))`;
}

/** Tirion's kind-of-fix line first, then the rest of its summary. */
export function whatChanged(explanation: string): string[] {
  const lines = explanation.trim().split('\n');
  const kind = lines.find((l) => l.trim().toLowerCase().startsWith(FIX_KIND_PREFIX.toLowerCase()));
  const rest = lines.filter((l) => l !== kind).join('\n').trim();
  return [kind?.trim() ?? `${FIX_KIND_PREFIX} not stated by Tirion`, '', rest || 'Tirion left no summary.'];
}

export function prBody(input: PrBodyInput): string {
  const { group } = input;
  const days = `${group.daysOfWarning} day${group.daysOfWarning === 1 ? '' : 's'}`;
  return [
    `These tests will start failing on ${dayOf(group.firstFailingDate)} (${days} from ${group.foundOn}).`,
    '',
    ...group.testIds.map((id) => `- \`${id}\``),
    '',
    `Failure: ${firstLine(group.output) || 'not recorded'}`,
    '',
    '## What changed',
    '',
    ...whatChanged(input.explanation),
    '',
    ...input.files.map((f) => `- \`${f.path}\` +${f.added} -${f.removed}`),
    '',
    '## How it was checked',
    '',
    `- Gate path: ${input.gatePath}`,
    ...input.runs.map((r) => `- ${r.what} at ${dayOf(r.date)}: ${r.passed} of ${r.total} tests passed`),
    `- Fix policy: ${POLICY_PASSED}`,
    speedLine(input.speed),
    `- SonarQube quality gate of this pull request: ${qualityGateLine(input.qualityGate)}`,
    '',
    ...roundsSection(input.sonarRounds ?? [], input.sonarSkipped),
    SIGNATURE,
  ].join('\n');
}
