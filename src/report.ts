// The morning report: runs/morning-report.md and runs/report.json, built only from the ledger and the
// night's events. The Reporter agent writes a three-sentence opening; code fills in every number.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import { reporterOpening, type BombOutcome } from './crew.ts';
import type { PullRequest } from './github.ts';
import { writeJsonAtomic, type Ledger } from './ledger.ts';
import type { LogEvent, RunLog } from './log.ts';

export interface FoundBomb {
  repo: string;
  testId: string;
  firstFailingDate: string;
  daysOfWarning: number;
}

export interface FixedBomb {
  repo: string;
  testId: string;
  attempts: number;
  pr?: PullRequest;
  qualityGate?: string | null;
  /** The page of our fork's SonarQube Cloud project. */
  sonarProject?: string;
}

export interface RefusedBomb {
  repo: string;
  testId: string;
  attempts: number;
  rule?: string;
  reason?: string;
  /** Set when the fix got as far as a pull request (a quality gate refusal). */
  pr?: PullRequest;
  sonarProject?: string;
}

export interface ReportData {
  generatedAt: string;
  repos: {
    checked: number;
    done: number;
    failed: string[];
    unfinished: string[];
    /** Repos skipped because their suite does not run here, with the first lines of the error. */
    cannotRun: Array<{ repo: string; reason: string }>;
  };
  found: FoundBomb[];
  fixed: FixedBomb[];
  refused: RefusedBomb[];
  /** Found, but no fix was decided before the report. */
  undecided: FoundBomb[];
  broke: {
    stops: number;
    resumes: number;
    repeatedSteps: number;
    /** Installs, suite runs, probes and gate runs read back from the ledger after a stop instead of run again. */
    reusedUnits: number;
    /** Units of work that ran more than once; must be 0. */
    repeatedUnits: number;
    modelFallbacks: number;
    flaky: Array<{ repo: string; testId: string }>;
  };
  cost: { modelCalls: number; inputTokens: number; outputTokens: number; costUsd: number };
}

// ---------- events ----------

/** The events of runs/events.jsonl; a line cut short by a kill is skipped. */
export function readEvents(path: string): LogEvent[] {
  if (!existsSync(path)) return [];
  const events: LogEvent[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    try {
      if (line.trim()) events.push(JSON.parse(line) as LogEvent);
    } catch {
      // a partial last line
    }
  }
  return events;
}

const eventKind = (event: LogEvent) => event.data?.event;

type Repeats = Array<[what: string, times: number]>;

function counted(events: LogEvent[], keyOf: (event: LogEvent) => string | undefined): Repeats {
  const counts = new Map<string, number>();
  for (const event of events) {
    const key = keyOf(event);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].filter(([, times]) => times > 1);
}

/** Things done more than once: a finished crew step of a repo, or a bomb's gate decision. */
export function repeats(events: LogEvent[]): Repeats {
  return counted(events, (event) => {
    const data = event.data ?? {};
    if (eventKind(event) === 'step.finished') return `${data.repo} step ${data.step} finished`;
    if (event.role === 'gatekeeper' && data.testId) return `${data.repo} ${data.testId} decided`;
    return undefined;
  });
}

/** Units of work (src/units.ts) that ran more than once; a redo because its result was gone is on purpose. */
export function unitRepeats(events: LogEvent[]): Repeats {
  return counted(events, (event) => (eventKind(event) === 'unit.done' && !event.data?.redo ? `unit ${event.data?.unit}` : undefined));
}

const extra = (found: Repeats) => found.reduce((total, [, times]) => total + times - 1, 0);

/** The replay check: one line per repeated piece of work; empty when nothing was done twice. */
export function replayProblems(events: LogEvent[]): string[] {
  return [...repeats(events), ...unitRepeats(events)].map(([what, times]) => `${what} ${times} times`);
}

function modelCost(events: LogEvent[]): ReportData['cost'] & { fallbacks: number } {
  const calls = events.filter((e) => e.role === 'model' && e.data);
  const sum = (field: string) => calls.reduce((total, e) => total + (Number(e.data?.[field]) || 0), 0);
  const answered = calls.filter((e) => e.data?.fallback === false).length;
  return {
    modelCalls: answered,
    inputTokens: sum('inputTokens'),
    outputTokens: sum('outputTokens'),
    costUsd: sum('costUsd'),
    fallbacks: calls.length - answered,
  };
}

// ---------- the ledger ----------

function perRepo<T>(ledger: Ledger, prefix: string): Array<[repo: string, items: T[]]> {
  return ledger.entries(prefix).map(([key, value]) => [key.slice(prefix.length), Array.isArray(value) ? (value as T[]) : []]);
}

function foundBombs(ledger: Ledger): FoundBomb[] {
  return perRepo<FoundBomb>(ledger, 'found:').flatMap(([repo, bombs]) =>
    bombs.map(({ testId, firstFailingDate, daysOfWarning }) => ({ repo, testId, firstFailingDate, daysOfWarning })),
  );
}

const toFixed = ({ repo, testId, attempts, pr, qualityGate, sonarProject }: BombOutcome): FixedBomb => ({ repo, testId, attempts, pr, qualityGate, sonarProject });
const toRefused = ({ repo, testId, attempts, rule, reason, pr, sonarProject }: BombOutcome): RefusedBomb =>
  ({ repo, testId, attempts, rule, reason, ...(pr && { pr }), ...(sonarProject && { sonarProject }) });

/** Everything the report says, from the ledger and the events only. */
export function collectReport(ledger: Ledger, events: LogEvent[], now: Date = new Date()): ReportData {
  const jobs = ledger.jobs();
  const found = foundBombs(ledger);
  const outcomes = ledger.entries('outcome:').map(([, value]) => value as BombOutcome);
  const decided = new Set(outcomes.map((o) => `${o.repo}\n${o.testId}`));
  const { fallbacks, ...cost } = modelCost(events);
  return {
    generatedAt: now.toISOString(),
    repos: {
      checked: jobs.length,
      done: jobs.filter((j) => j.status === 'done').length,
      failed: jobs.filter((j) => j.status === 'failed').map((j) => j.repo),
      unfinished: jobs.filter((j) => j.status === 'queued' || j.status === 'running').map((j) => j.repo),
      cannotRun: jobs.filter((j) => j.status === 'cannot-run').map((j) => ({ repo: j.repo, reason: String(j.detail?.reason ?? '') })),
    },
    found,
    fixed: outcomes.filter((o) => o.status === 'fixed').map(toFixed),
    refused: outcomes.filter((o) => o.status === 'refused').map(toRefused),
    undecided: found.filter((b) => !decided.has(`${b.repo}\n${b.testId}`)),
    broke: {
      stops: events.filter((e) => eventKind(e) === 'stopped').length,
      resumes: events.filter((e) => eventKind(e) === 'resume').length,
      repeatedSteps: extra(repeats(events)),
      reusedUnits: events.filter((e) => eventKind(e) === 'unit.reused').length,
      repeatedUnits: extra(unitRepeats(events)),
      modelFallbacks: fallbacks,
      flaky: perRepo<string>(ledger, 'flaky:').flatMap(([repo, ids]) => ids.map((testId) => ({ repo, testId }))),
    },
    cost,
  };
}

// ---------- the opening ----------

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The facts the Reporter may use, one per line. */
export function reportFacts(data: ReportData): string {
  const soonest = [...data.found].sort((a, b) => a.daysOfWarning - b.daysOfWarning)[0];
  return [
    `repos checked: ${data.repos.checked}`,
    `time bombs found: ${data.found.length}`,
    `fixed and merged: ${data.fixed.length}`,
    `refused: ${data.refused.length}`,
    `process stops: ${data.broke.stops}`,
    `repeated steps: ${data.broke.repeatedSteps}`,
    `units of work reused after a stop: ${data.broke.reusedUnits}`,
    `units of work repeated: ${data.broke.repeatedUnits}`,
    ...(soonest ? [`soonest time bomb: ${soonest.testId} in ${soonest.repo}, ${soonest.daysOfWarning} days of warning`] : []),
  ].join('\n');
}

/** The code-written opening, used when the Reporter cannot answer or says too much. */
export function fallbackOpening(data: ReportData): string {
  return [
    `The clocks went forward on ${count(data.repos.checked, 'repo')} and ${count(data.found.length, 'time bomb')} went off.`,
    `${count(data.fixed.length, 'fix', 'fixes')} passed every gate and got merged; ${data.refused.length} did not.`,
    `The process was stopped ${count(data.broke.stops, 'time')} and repeated ${count(data.broke.repeatedSteps, 'step')}.`,
  ].join(' ');
}

const numbers = (text: string) => new Set(text.match(/\d+(?:\.\d+)?/g) ?? []);

/** The Reporter's text only when every number in it is one of the facts; else the fallback. */
export function honestOpening(text: string, facts: string, fallback: string): string {
  const allowed = numbers(facts);
  const claimed = [...numbers(text)];
  return text.trim() && claimed.every((n) => allowed.has(n)) ? text.trim() : fallback;
}

// ---------- markdown ----------

const cell = (value: unknown) => String(value ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ');

function table(title: string, head: string[], rows: unknown[][], empty: string): string[] {
  const lines = [`## ${title} (${rows.length})`, ''];
  if (!rows.length) return [...lines, empty, ''];
  const line = (cells: unknown[]) => `| ${cells.map(cell).join(' | ')} |`;
  return [...lines, line(head), line(head.map(() => '---')), ...rows.map(line), ''];
}

function brokeSection(data: ReportData): string[] {
  const { broke, repos } = data;
  const flaky = broke.flaky.map((f) => `${f.testId} (${f.repo})`).join(', ') || 'none';
  const cannotRun = repos.cannotRun.map((r) => `${r.repo} (${r.reason})`).join('; ') || 'none';
  return [
    '## What broke during the night',
    '',
    `- Process stops: ${broke.stops}; repo resumes: ${broke.resumes}; repeated steps: ${broke.repeatedSteps}`,
    `- Units of work (installs, suite runs, probes, gate runs) reused after a stop: ${broke.reusedUnits}; repeated: ${broke.repeatedUnits}`,
    `- Flaky tests dropped: ${flaky}`,
    `- Model answers replaced by a fallback: ${broke.modelFallbacks}`,
    `- Repos stopped by an error: ${repos.failed.join(', ') || 'none'}; unfinished: ${repos.unfinished.join(', ') || 'none'}`,
    `- Suites that do not run here (skipped, no dates compared): ${cannotRun}`,
    '',
  ];
}

export function renderMarkdown(data: ReportData, opening: string): string {
  const { cost } = data;
  return [
    `# Morning report, ${data.generatedAt.slice(0, 10)}`,
    '',
    opening,
    '',
    `Repos checked: ${data.repos.checked} (${data.repos.done} finished).`,
    '',
    ...table('Found', ['Repo', 'Test', 'First failing date', 'Days of warning'],
      data.found.map((b) => [b.repo, b.testId, b.firstFailingDate.slice(0, 10), b.daysOfWarning]), 'No time bombs found.'),
    ...table('Fixed', ['Repo', 'Test', 'Pull request', 'Quality gate', 'SonarQube project'],
      data.fixed.map((b) => [b.repo, b.testId, b.pr?.url ?? 'none', b.qualityGate ?? 'unknown', b.sonarProject ?? 'none']), 'Nothing was merged.'),
    ...table('Refused', ['Repo', 'Test', 'Rule', 'Reason', 'Pull request', 'SonarQube project'],
      data.refused.map((b) => [b.repo, b.testId, b.rule ?? 'gate', b.reason ?? '', b.pr?.url ?? 'none', b.sonarProject ?? 'none']), 'Nothing was refused.'),
    ...table('Not decided yet', ['Repo', 'Test', 'First failing date', 'Days of warning'],
      data.undecided.map((b) => [b.repo, b.testId, b.firstFailingDate.slice(0, 10), b.daysOfWarning]), 'Every time bomb found got a decision.'),
    ...brokeSection(data),
    '## Cost',
    '',
    `- Omega agents: ${count(cost.modelCalls, 'model call')}, ${cost.inputTokens} input and ${cost.outputTokens} output tokens, $${cost.costUsd.toFixed(4)}`,
    "- Tirion's own usage is not in the ledger and is not counted here.",
    '',
  ].join('\n');
}

// ---------- writing ----------

export interface ReportOptions {
  ledger: Ledger;
  eventsPath: string;
  /** Where morning-report.md and report.json go ("runs"). */
  dir: string;
  model?: ModelProvider;
  log?: RunLog;
  now?: () => Date;
}

export interface WrittenReport {
  data: ReportData;
  opening: string;
  markdownPath: string;
  jsonPath: string;
}

export async function writeReport(options: ReportOptions): Promise<WrittenReport> {
  const data = collectReport(options.ledger, readEvents(options.eventsPath), (options.now ?? (() => new Date()))());
  const facts = reportFacts(data);
  const fallback = fallbackOpening(data);
  const said = await reporterOpening(facts, fallback, { model: options.model, log: options.log });
  const opening = honestOpening(said, facts, fallback);
  const markdownPath = join(options.dir, 'morning-report.md');
  const jsonPath = join(options.dir, 'report.json');
  writeJsonAtomic(jsonPath, { ...data, opening });
  writeFileSync(markdownPath, renderMarkdown(data, opening));
  options.log?.write('reporter', `morning report written: ${data.found.length} found, ${data.fixed.length} fixed, ${data.refused.length} refused`, { event: 'report' });
  return { data, opening, markdownPath, jsonPath };
}
