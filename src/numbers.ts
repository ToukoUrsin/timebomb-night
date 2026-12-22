// numbers.json: the one source of every number shown in the README, the page and the film. It is read from the
// same source as the report: the ledger (state/) and runs/events.jsonl, else runs/report.json when there is no
// ledger; the README's results section is then written from it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ledger, writeJsonAtomic } from './ledger.ts';
import type { LogEvent } from './log.ts';
import { shownPath } from './paths.ts';
import { collectReport, readEvents, readReportJson, type ReportData } from './report.ts';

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
  /** The libfaketime command that reproduces it; null when it was not confirmed under libfaketime. */
  reproduce: string | null;
}

export interface Numbers {
  night: { start: string | null; end: string | null; hoursUnattended: number };
  /** withBombs: repos with at least one counted time bomb. */
  repos: { checked: number; cannotRun: number; withBombs: number; couldNotSetUp: Array<{ repo: string; reason: string }> };
  /** Groups confirmed under libfaketime or found under it; an unconfirmed Node-offset group is not counted. */
  timeBombs: NumberedBomb[];
  /** Node-offset groups kept but not confirmed, because libfaketime was missing. */
  unconfirmed: number;
  /** Node-offset failures that passed under libfaketime: dismissed as clock-shim artifacts, never counted as bombs. */
  dismissed: Array<{ repo: string; file: string; date: string; faketimeCommand: string }>;
  /** Fixes merged with the pull request's quality gate OK. */
  merged: Array<{ repo: string; group: string; pullRequest: string | null }>;
  refused: Array<{ repo: string; group: string; rule: string; reason: string }>;
  /** SonarQube issues Tirion fixed during the night, in the gate's solve rounds. */
  sonarFixed: Array<{ repo: string; group: string; rule: string; file: string }>;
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
  return report.found.filter((b) => !b.unconfirmed).map(({ repo, group, firstFailingDate, daysOfWarning, reproduce }) => {
    const at = foundAt(events, repo);
    const days = at ? Math.floor((Date.parse(firstFailingDate) - Date.parse(at)) / DAY_MS) : daysOfWarning;
    return { repo, group, firstFailingDate, foundAt: at, daysOfWarning: days, reproduce: reproduce ?? null };
  });
}

const stoppedBy = (events: LogEvent[], by: string) => events.filter((e) => kind(e) === 'stopped' && e.data?.by === by).length;

/** Every number, from the morning report and the night's events. */
export function collectNumbers(report: ReportData, events: LogEvent[]): Numbers {
  const { broke, cost } = report;
  const bombs = timeBombs(report, events);
  return {
    night: nightSpan(events),
    repos: { checked: report.repos.checked, cannotRun: report.repos.cannotRun.length, withBombs: new Set(bombs.map((b) => b.repo)).size, couldNotSetUp: report.repos.couldNotSetUp },
    timeBombs: bombs,
    unconfirmed: report.found.filter((b) => b.unconfirmed).length,
    dismissed: report.dismissed.map(({ repo, file, date, faketimeCommand }) => ({ repo, file, date, faketimeCommand })),
    merged: report.fixed.filter((f) => f.qualityGate === 'OK').map((f) => ({ repo: f.repo, group: f.group, pullRequest: f.pr?.url ?? null })),
    refused: report.refused.map((r) => ({ repo: r.repo, group: r.group, rule: r.rule ?? 'gate', reason: r.reason ?? '' })),
    sonarFixed: report.sonarFixed.map(({ repo, group, rule, file }) => ({ repo, group, rule, file })),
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
  const sonarFixed = numbers.sonarFixed ?? []; // a numbers.json written before the SonarQube rounds
  return [
    nightLine(numbers),
    `- Repos checked: ${repos.checked}. Repos whose suite cannot run here: ${repos.cannotRun}.`,
    ...(repos.couldNotSetUp?.length ? [`- Could not set up tonight (infrastructure, not counted as checked): ${repos.couldNotSetUp.length}, ${repos.couldNotSetUp.map((r) => `${r.repo} (${r.reason})`).join('; ')}.`] : []),
    `- Time bombs found: ${numbers.timeBombs.length}, in ${repos.withBombs} ${repos.withBombs === 1 ? 'repo' : 'repos'} (confirmed under libfaketime or found under it).`,
    ...table(['Repo', 'Group', 'First failing date', 'Days of warning', 'Reproduce under libfaketime'],
      numbers.timeBombs.map((b) => [b.repo, b.group, b.firstFailingDate.slice(0, 10), String(b.daysOfWarning), b.reproduce ? `\`${b.reproduce}\`` : 'found under libfaketime'])),
    '',
    `- Checked and dismissed as clock-shim artifacts: ${numbers.dismissed.length} (failed under the Node Date offset, passed under libfaketime).`,
    ...(numbers.unconfirmed ? [`- Found under the Node Date offset but not confirmed (libfaketime missing), not counted as time bombs: ${numbers.unconfirmed}.`] : []),
    ...table(['Repo', 'Test file', 'Date', 'libfaketime command'],
      numbers.dismissed.map((d) => [d.repo, d.file || 'the suite', d.date.slice(0, 10), `\`${d.faketimeCommand}\``])),
    '',
    `- Fixes merged with the SonarQube quality gate OK: ${numbers.merged.length}. Fixes refused: ${numbers.refused.length}.`,
    ...table(['Repo', 'Group', 'Pull request'], numbers.merged.map((m) => [m.repo, m.group, m.pullRequest ?? 'none'])),
    ...table(['Repo', 'Group', 'Rule', 'Reason'], numbers.refused.map((r) => [r.repo, r.group, r.rule, r.reason])),
    '',
    `- SonarQube issues Tirion fixed during the night (the gate's SonarQube rounds): ${sonarFixed.length}.`,
    ...table(['Repo', 'Group', 'Rule', 'File'], sonarFixed.map((f) => [f.repo, f.group, f.rule, f.file])),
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
  /** The ledger ("state"); when it exists the numbers are built from it, as the report is. */
  stateDir?: string;
  jsonPath: string;
  readmePath: string;
}

/** The report's data: from the ledger when there is one, else from runs/report.json. */
function reportData(paths: NumbersPaths, events: LogEvent[]): ReportData {
  if (paths.stateDir && existsSync(paths.stateDir)) return collectReport(new Ledger({ dir: paths.stateDir }), events);
  const reportPath = join(paths.runsDir, 'report.json');
  if (!existsSync(reportPath)) throw new Error(`${shownPath(reportPath)} is missing: run "node src/cli.ts report" first`);
  return readReportJson(JSON.parse(readFileSync(reportPath, 'utf8')));
}

export function writeNumbers(paths: NumbersPaths): Numbers {
  const events = readEvents(join(paths.runsDir, 'events.jsonl'));
  const numbers = collectNumbers(reportData(paths, events), events);
  writeJsonAtomic(paths.jsonPath, numbers);
  const readme = readFileSync(paths.readmePath, 'utf8');
  writeFileSync(paths.readmePath, replaceSection(readme, renderNumbers(JSON.parse(readFileSync(paths.jsonPath, 'utf8')) as Numbers)));
  return numbers;
}
