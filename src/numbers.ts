// numbers.json: the one source of every number shown in the README, the page and the film. It is read from
// runs/report.json and runs/events.jsonl only; the README's results section is then written from it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from './ledger.ts';
import type { LogEvent } from './log.ts';
import { shownPath } from './paths.ts';
import { readEvents, readReportJson, type ReportData } from './report.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
export const START_MARKER = '<!-- numbers:start -->';
export const END_MARKER = '<!-- numbers:end -->';

export interface NumberedBomb {
  repo: string;
  group: string;
  firstFailingDate: string;
  /** When the Bisector finished with the repo (its "step.finished" event); null when the events do not say. */
  foundAt: string | null;
  /** Whole days from foundAt to the first failing date. */
  daysOfWarning: number;
}

export interface Numbers {
  night: { start: string | null; end: string | null; hoursUnattended: number };
  repos: { checked: number; cannotRun: number };
  timeBombs: NumberedBomb[];
  /** Fixes merged with the pull request's quality gate OK. */
  merged: Array<{ repo: string; group: string; pullRequest: string | null }>;
  refused: Array<{ repo: string; group: string; rule: string; reason: string }>;
  process: { stops: number; crashes: number; kills: number; resumes: number; repeatedSteps: number; repeatedUnits: number; reusedUnits: number };
  model: { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
  /** Records the report could not read (another version's, or cut short); skipped. */
  unreadableRecords: number;
}

const kind = (event: LogEvent) => event.data?.event;

function nightSpan(events: LogEvent[]): Numbers['night'] {
  const start = events[0]?.ts ?? null;
  const end = events.at(-1)?.ts ?? null;
  const hours = start && end ? (Date.parse(end) - Date.parse(start)) / HOUR_MS : 0;
  return { start, end, hoursUnattended: Math.round(hours * 10) / 10 };
}

function foundAt(events: LogEvent[], repo: string): string | null {
  const event = events.find((e) => kind(e) === 'step.finished' && e.data?.step === 'bisect' && e.data?.repo === repo);
  return event?.ts ?? null;
}

function timeBombs(report: ReportData, events: LogEvent[]): NumberedBomb[] {
  return report.found.map(({ repo, group, firstFailingDate, daysOfWarning }) => {
    const at = foundAt(events, repo);
    const days = at ? Math.floor((Date.parse(firstFailingDate) - Date.parse(at)) / DAY_MS) : daysOfWarning;
    return { repo, group, firstFailingDate, foundAt: at, daysOfWarning: days };
  });
}

const stoppedBy = (events: LogEvent[], by: string) => events.filter((e) => kind(e) === 'stopped' && e.data?.by === by).length;

/** Every number, from the morning report and the night's events. */
export function collectNumbers(report: ReportData, events: LogEvent[]): Numbers {
  const { broke, cost } = report;
  return {
    night: nightSpan(events),
    repos: { checked: report.repos.checked, cannotRun: report.repos.cannotRun.length },
    timeBombs: timeBombs(report, events),
    merged: report.fixed.filter((f) => f.qualityGate === 'OK').map((f) => ({ repo: f.repo, group: f.group, pullRequest: f.pr?.url ?? null })),
    refused: report.refused.map((r) => ({ repo: r.repo, group: r.group, rule: r.rule ?? 'gate', reason: r.reason ?? '' })),
    process: {
      stops: broke.stops,
      crashes: stoppedBy(events, 'crash'),
      kills: stoppedBy(events, 'watchman'),
      resumes: broke.resumes,
      repeatedSteps: broke.repeatedSteps,
      repeatedUnits: broke.repeatedUnits,
      reusedUnits: broke.reusedUnits,
    },
    model: { calls: cost.modelCalls, inputTokens: cost.inputTokens, outputTokens: cost.outputTokens, costUsd: cost.costUsd },
    unreadableRecords: report.unreadableRecords,
  };
}

/** What must be 0 and is not, one line each. */
export function numberProblems(numbers: Numbers): string[] {
  const { repeatedSteps, repeatedUnits } = numbers.process;
  return [
    ...(repeatedSteps ? [`repeated steps: ${repeatedSteps}`] : []),
    ...(repeatedUnits ? [`repeated units: ${repeatedUnits}`] : []),
  ];
}

// ---------- the README section ----------

const cell = (value: string) => value.replace(/\|/g, '\\|').replace(/\s+/g, ' ');
const row = (cells: string[]) => `| ${cells.map(cell).join(' | ')} |`;

function table(head: string[], rows: string[][]): string[] {
  return rows.length ? ['', row(head), row(head.map(() => '---')), ...rows.map(row)] : [];
}

function nightLine({ night }: Numbers): string {
  if (!night.start || !night.end) return '- The night has not run yet.';
  return `- The night ran from ${night.start.slice(0, 16)} to ${night.end.slice(0, 16)} UTC: ${night.hoursUnattended} hours unattended.`;
}

/** The README's results section, in plain words, from numbers.json alone. */
export function renderNumbers(numbers: Numbers): string {
  const { repos, process: p, model } = numbers;
  return [
    nightLine(numbers),
    `- Repos checked: ${repos.checked}. Repos whose suite cannot run here: ${repos.cannotRun}.`,
    `- Time bombs found: ${numbers.timeBombs.length}.`,
    ...table(['Repo', 'Group', 'First failing date', 'Days of warning'],
      numbers.timeBombs.map((b) => [b.repo, b.group, b.firstFailingDate.slice(0, 10), String(b.daysOfWarning)])),
    '',
    `- Fixes merged with the SonarQube quality gate OK: ${numbers.merged.length}. Fixes refused: ${numbers.refused.length}.`,
    ...table(['Repo', 'Group', 'Pull request'], numbers.merged.map((m) => [m.repo, m.group, m.pullRequest ?? 'none'])),
    ...table(['Repo', 'Group', 'Rule', 'Reason'], numbers.refused.map((r) => [r.repo, r.group, r.rule, r.reason])),
    '',
    `- Process stops: ${p.stops} (${p.kills} by the watchman, ${p.crashes} ${p.crashes === 1 ? 'crash' : 'crashes'}). Resumes from a checkpoint: ${p.resumes}.`,
    `- Repeated steps: ${p.repeatedSteps}. Repeated units of work: ${p.repeatedUnits}. Units reused after a stop: ${p.reusedUnits}.`,
    `- Model calls: ${model.calls} (${model.inputTokens} input and ${model.outputTokens} output tokens), cost $${model.costUsd.toFixed(2)}.`,
    ...(numbers.unreadableRecords ? [`- Records the report could not read (skipped): ${numbers.unreadableRecords}.`] : []),
  ].join('\n');
}

/** `text` with the part between the numbers markers replaced by `section`. */
export function replaceSection(text: string, section: string): string {
  const start = text.indexOf(START_MARKER);
  const end = text.indexOf(END_MARKER);
  if (start < 0 || end < start) throw new Error(`the README needs ${START_MARKER} followed by ${END_MARKER}`);
  return `${text.slice(0, start + START_MARKER.length)}\n${section}\n${text.slice(end)}`;
}

// ---------- writing ----------

export interface NumbersPaths {
  /** Holds report.json and events.jsonl. */
  runsDir: string;
  jsonPath: string;
  readmePath: string;
}

export function writeNumbers(paths: NumbersPaths): Numbers {
  const reportPath = join(paths.runsDir, 'report.json');
  if (!existsSync(reportPath)) throw new Error(`${shownPath(reportPath)} is missing: run "node src/cli.ts report" first`);
  const report = readReportJson(JSON.parse(readFileSync(reportPath, 'utf8')));
  const numbers = collectNumbers(report, readEvents(join(paths.runsDir, 'events.jsonl')));
  writeJsonAtomic(paths.jsonPath, numbers);
  const readme = readFileSync(paths.readmePath, 'utf8');
  writeFileSync(paths.readmePath, replaceSection(readme, renderNumbers(JSON.parse(readFileSync(paths.jsonPath, 'utf8')) as Numbers)));
  return numbers;
}
