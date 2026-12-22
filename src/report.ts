// The morning report: runs/morning-report.md and runs/report.json, built only from the ledger and the
// night's events. The Reporter agent writes a three-sentence opening; code fills in every number.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import { dismissedFiles, groupFile } from '../web/dismissed.js';
import { bombList, fixLine, glance, glanceLines } from '../web/summary.js';
import { brief, withDetail } from './brief.ts';
import { reporterOpening, type BombOutcome, type FileChange } from './crew.ts';
import { failureOf, failureReason } from './failures.ts';
import type { PullRequest } from './github.ts';
import { groupInterruptions, type WrongGroup } from './interruptions.ts';
import { Ledger, isJob, readJson, writeJsonAtomic, type JobRecord } from './ledger.ts';
import type { LogEvent, RunLog } from './log.ts';
import type { SonarFinding } from './solve.ts';

/** A bomb group: the tests of one file that first fail on the same day. */
export interface FoundBomb {
  repo: string;
  /** The group's id: "<test file>@<date>". */
  group: string;
  testIds: string[];
  firstFailingDate: string;
  daysOfWarning: number;
  /** False when it was past MAX_FIXES_PER_REPO: found, not fixed tonight. */
  tonight: boolean;
  /** Set for an exit-code suite's group: the whole test command is its one test. */
  suiteLevel?: boolean;
  /** Set when the group's failures also failed under libfaketime. */
  confirmedBy?: 'libfaketime';
  /** The libfaketime command line that reproduces it. */
  reproduce?: string;
  /** Why a group found under the Node offset was not checked under libfaketime. */
  unconfirmed?: string;
}

/** Failures checked and dismissed: clock-shim artifacts (passed under libfaketime) or clock-sensitive tests. */
export interface DismissedBomb {
  repo: string;
  file: string;
  date: string;
  testIds: string[];
  nodeCommand: string;
  faketimeCommand: string;
  reason: string;
}

export interface FixedBomb {
  repo: string;
  group: string;
  suiteLevel?: boolean;
  attempts: number;
  pr?: PullRequest;
  qualityGate?: string | null;
  /** The page of our fork's SonarQube Cloud project. */
  sonarProject?: string;
  /** The files Tirion changed, with added and removed lines. */
  files?: FileChange[];
  /** Which suite checks the gate ran, and why. */
  gatePath?: string;
  /** The upstream commit it was decided at, when the ledger recorded one. */
  commit?: string;
}

/** A SonarQube issue Tirion fixed in a solve round during the night, with its repo and group. */
export interface SonarFixedIssue extends SonarFinding {
  repo: string;
  group: string;
}

export interface RefusedBomb {
  repo: string;
  group: string;
  suiteLevel?: boolean;
  attempts: number;
  rule?: string;
  /** The short form for people (src/brief.ts). */
  reason?: string;
  /** The full reason, when it says more than the short form. */
  detail?: string;
  /** Set when the fix got as far as a pull request (a quality gate refusal). */
  pr?: PullRequest;
  sonarProject?: string;
  gatePath?: string;
  commit?: string;
}

export interface ReportData {
  generatedAt: string;
  repos: {
    checked: number;
    done: number;
    failed: string[];
    /** Why each failed repo stopped: the short reason, and the full error as its detail. */
    failedReasons: Array<{ repo: string; reason: string; detail?: string }>;
    unfinished: string[];
    /** Repos skipped because their suite does not run here: the short reason, and the full error as its detail. */
    cannotRun: Array<{ repo: string; reason: string; detail?: string }>;
    /** Repos that failed only for an infrastructure reason (src/failures.ts): never counted as checked. */
    couldNotSetUp: Array<{ repo: string; reason: string }>;
  };
  /** Retries of infrastructure failures and once-per-build rechecks (src/retry.ts) and how each ended. */
  retries: Array<{ repo: string; attempt: number; result: string; recheck?: string; before?: string }>;
  found: FoundBomb[];
  fixed: FixedBomb[];
  refused: RefusedBomb[];
  /** Found and meant for tonight, but no fix was decided before the report. */
  undecided: FoundBomb[];
  /** Found, not fixed tonight: past MAX_FIXES_PER_REPO, nearest first per repo. */
  notTonight: FoundBomb[];
  /** Failures dismissed as clock-shim artifacts or clock-sensitive tests (`reason` says which): never bombs. */
  dismissed: DismissedBomb[];
  /** SonarQube issues Tirion fixed during the night, in the solve rounds of the gate (src/solve.ts). */
  sonarFixed: SonarFixedIssue[];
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
  /** Watch mode, after every repo had its turn. */
  watch: WatchSection;
  /** The night's interruptions grouped by cause (src/interruptions.ts): one line per crash run, the kills, the redeploys. */
  wrong: WrongGroup[];
  /** Records the report could not read (written by another version, or cut short): skipped, never trusted. */
  unreadableRecords: number;
}

export interface WatchSection {
  /** Upstream check rounds. */
  rounds: number;
  /** Repos run again because their upstream head moved, with the commit and how the run ended. */
  reran: Array<{ repo: string; commit: string; result: string }>;
  /** Reopenable refusals (crew.ts REGATE_RULES) re-opened by watch mode's regate. */
  reopened: number;
  /** Their new decisions (the latest per group). */
  regated: Array<{ repo: string; group: string; status: string; rule?: string }>;
}

// ---------- events ----------

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isEvent = (value: unknown): value is LogEvent => isObject(value) && isText(value.ts) && isText(value.role) && isText(value.message);

/** The events of runs/events.jsonl; a line cut short by a kill, or one that is not an event, is skipped. */
export function readEvents(path: string): LogEvent[] {
  if (!existsSync(path)) return [];
  const events: LogEvent[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    try {
      const event: unknown = line.trim() ? JSON.parse(line) : undefined;
      if (isEvent(event)) events.push(event);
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

/** Things done more than once: a finished crew step of a repo, or a bomb's gate decision (a regate decides again on purpose). */
export function repeats(events: LogEvent[]): Repeats {
  return counted(events, (event) => {
    const data = event.data ?? {};
    if (eventKind(event) === 'step.finished') return `${data.repo}${data.commit ? ` at ${data.commit}` : ''} step ${data.step} finished`;
    if (event.role === 'gatekeeper' && data.group && !data.regate) return `${data.repo} ${data.group} decided`;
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

// ---------- reading records of any version ----------

/** Keeps the items `read` understands and counts the rest; a missing list is empty, anything else not a list is one unreadable record. */
class Skipped {
  count = 0;

  keep<T>(list: unknown, read: (item: unknown) => T | undefined): T[] {
    if (list === undefined) return [];
    if (!Array.isArray(list)) {
      this.count++;
      return [];
    }
    return list.flatMap((item) => {
      const value = read(item);
      if (value === undefined) this.count++;
      return value === undefined ? [] : [value];
    });
  }
}

const amount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const texts = (value: unknown) => (Array.isArray(value) ? value.filter(isText) : []);

/**
 * A found group; the ledger keeps the repo in the key, report.json in the item. Older groups without "tonight" were
 * all worked on; older ones without test ids keep an empty list (only repo, group and dates are needed).
 */
function readFound(item: unknown, repo: unknown = (item as Partial<FoundBomb> | null)?.repo): FoundBomb | undefined {
  if (!isObject(item) || !isText(repo)) return undefined;
  const { group, testIds, firstFailingDate, daysOfWarning } = item;
  if (!isText(group) || !isText(firstFailingDate) || typeof daysOfWarning !== 'number') return undefined;
  return { repo, group, testIds: texts(testIds), firstFailingDate, daysOfWarning, tonight: item.tonight !== false, ...suiteLevel(item), ...confirmation(item) };
}

/** The libfaketime confirmation fields a found record carries, only those that are set. */
function confirmation(item: Record<string, unknown>): Pick<FoundBomb, 'confirmedBy' | 'reproduce' | 'unconfirmed'> {
  return {
    ...(item.confirmedBy === 'libfaketime' && { confirmedBy: 'libfaketime' as const }),
    ...(isText(item.reproduce) && { reproduce: item.reproduce }),
    ...(isText(item.unconfirmed) && { unconfirmed: item.unconfirmed }),
  };
}

function readDismissed(item: unknown, repo: unknown = (item as Partial<DismissedBomb> | null)?.repo): DismissedBomb | undefined {
  if (!isObject(item) || !isText(repo)) return undefined;
  const { file, date, nodeCommand, faketimeCommand, reason } = item;
  if (!isText(file) || !isText(date) || !isText(nodeCommand) || !isText(faketimeCommand) || !isText(reason)) return undefined;
  return { repo, file, date, testIds: texts(item.testIds), nodeCommand, faketimeCommand, reason };
}

/** `{ suiteLevel: true }` for a record of an exit-code suite's group, else nothing. */
const suiteLevel = (item: Record<string, unknown>) => (item.suiteLevel === true ? { suiteLevel: true } : {});

type Decision = Omit<BombOutcome, 'testIds' | 'firstFailingDate' | 'daysOfWarning'> & { detail?: string; commit?: string };

function readDecision(item: unknown): Decision | undefined {
  if (!isObject(item) || !isText(item.repo) || !isText(item.group) || (item.status !== 'fixed' && item.status !== 'refused')) return undefined;
  const pr = isObject(item.pr) && isText(item.pr.url) ? (item.pr as unknown as PullRequest) : undefined;
  const optionalText = (value: unknown) => (isText(value) ? value : undefined);
  return {
    repo: item.repo,
    group: item.group,
    status: item.status,
    attempts: amount(item.attempts),
    rule: optionalText(item.rule),
    reason: optionalText(item.reason),
    detail: optionalText(item.detail),
    pr,
    qualityGate: optionalText(item.qualityGate),
    sonarProject: optionalText(item.sonarProject),
    files: Array.isArray(item.files) ? item.files.flatMap(readFileChange) : undefined,
    gatePath: optionalText(item.gatePath),
    ...(isText(item.commit) && { commit: item.commit }),
    sonarFixed: Array.isArray(item.sonarFixed) ? item.sonarFixed.flatMap((f) => readFinding(f) ?? []) : undefined,
    ...suiteLevel(item),
  };
}

function readFinding(item: unknown): SonarFinding | undefined {
  if (!isObject(item) || !isText(item.rule) || !isText(item.file) || !isText(item.message)) return undefined;
  const { rule, file, message, severity, line } = item;
  return { rule, ...(isText(severity) && { severity }), file, ...(typeof line === 'number' && { line }), message };
}

function readFixedIssue(item: unknown): SonarFixedIssue | undefined {
  const finding = readFinding(item);
  if (!finding || !isObject(item) || !isText(item.repo) || !isText(item.group)) return undefined;
  return { repo: item.repo, group: item.group, ...finding };
}
/** Every SonarQube issue the decided groups' solve rounds fixed. */
const fixedIssues = (decisions: Decision[]) => decisions.flatMap((o) => (o.sonarFixed ?? []).map((f) => ({ repo: o.repo, group: o.group, ...f })));

function readFileChange(item: unknown): FileChange[] {
  if (!isObject(item) || !isText(item.path)) return [];
  return [{ path: item.path, added: amount(item.added), removed: amount(item.removed) }];
}

const atCommit = (commit?: string) => (commit ? { commit } : {});
const toFixed = ({ repo, group, attempts, pr, qualityGate, sonarProject, files, gatePath, commit, ...rest }: Decision): FixedBomb =>
  ({ repo, group, ...suiteLevel(rest), attempts, pr, qualityGate, sonarProject, ...(files && { files }), ...(gatePath && { gatePath }), ...atCommit(commit) });
/** The short reason and, when it says more, the full one (a report.json written before keeps its detail). */
const shortReason = (reason?: string, detail?: string) => (reason === undefined ? { reason } : withDetail(detail ?? reason));

const toRefused = ({ repo, group, attempts, rule, reason, detail, pr, sonarProject, gatePath, commit, ...rest }: Decision): RefusedBomb =>
  ({ repo, group, ...suiteLevel(rest), attempts, rule, ...shortReason(reason, detail), ...(pr && { pr }), ...(sonarProject && { sonarProject }), ...(gatePath && { gatePath }), ...atCommit(commit) });

const readRetry = (item: unknown) =>
  isObject(item) && isText(item.repo) && typeof item.attempt === 'number' && isText(item.result)
    ? { repo: item.repo, attempt: item.attempt, result: item.result, ...(isText(item.recheck) && { recheck: item.recheck }), ...(isText(item.before) && { before: item.before }) }
    : undefined;
const readCannotRun = (item: unknown) =>
  isObject(item) && isText(item.repo) ? { repo: item.repo, ...withDetail(isText(item.detail) ? item.detail : String(item.reason ?? '')) } : undefined;
const readFlaky = (item: unknown) => (isObject(item) && isText(item.repo) && isText(item.testId) ? { repo: item.repo, testId: item.testId } : undefined);

// ---------- the ledger ----------

const perRepo = (ledger: Ledger, prefix: string) => ledger.entries(prefix).map(([key, value]) => [key.slice(prefix.length), value] as const);

/** A failed or cannot-run job of a repo that later finished (a recheck or retry) counts as done. */
const ENDED_EARLIER = new Set(['failed', 'cannot-run']);
const laterDone = (job: JobRecord, finished: Set<string>): JobRecord =>
  ENDED_EARLIER.has(job.status) && finished.has(job.repo) ? { ...job, status: 'done' } : job;

const firstLine = (text: string) => text.split('\n')[0].slice(0, 200);

/** The retries and rechecks from the events, with the failure before each; a repo shown done after a failure keeps it here. */
function retriesOf(events: LogEvent[], jobs: JobRecord[], finished: Set<string>): ReportData['retries'] {
  const logged = events.filter((e) => eventKind(e) === 'retry.done').flatMap((e) => {
    const before = isText(e.data?.error) && e.data.error ? firstLine(e.data.error) : undefined;
    return readRetry({ ...e.data, before }) ?? [];
  });
  const unlogged = jobs.filter((j) => laterDone(j, finished) !== j && !logged.some((r) => r.repo === j.repo));
  return [...logged, ...unlogged.map((j) => ({ repo: j.repo, attempt: 1, result: 'done', before: firstLine(String(j.detail?.error ?? j.detail?.reason ?? j.status)) }))];
}

function reposSection(ended: JobRecord[], finished: Set<string>): ReportData['repos'] {
  const all = ended.map((j) => laterDone(j, finished));
  const notSetUp = all.filter((j) => failureOf(j) === 'infrastructure');
  const jobs = all.filter((j) => !notSetUp.includes(j));
  const failed = jobs.filter((j) => j.status === 'failed');
  return {
    checked: jobs.length,
    done: jobs.filter((j) => j.status === 'done').length,
    failed: failed.map((j) => j.repo),
    failedReasons: failed.map((j) => ({ repo: j.repo, ...withDetail(String(j.detail?.error ?? 'stopped on an error')) })),
    couldNotSetUp: notSetUp.map((j) => ({ repo: j.repo, reason: failureReason(j) })),
    unfinished: jobs.filter((j) => j.status === 'queued' || j.status === 'running' || j.status === 'skipped').map((j) => j.repo),
    cannotRun: jobs.filter((j) => j.status === 'cannot-run').map((j) => ({ repo: j.repo, ...withDetail(String(j.detail?.reason ?? '')) })),
  };
}

function brokeCounts(events: LogEvent[], fallbacks: number): Omit<ReportData['broke'], 'flaky'> {
  return {
    stops: events.filter((e) => eventKind(e) === 'stopped').length,
    resumes: events.filter((e) => eventKind(e) === 'resume').length,
    repeatedSteps: extra(repeats(events)),
    reusedUnits: events.filter((e) => eventKind(e) === 'unit.reused').length,
    repeatedUnits: extra(unitRepeats(events)),
    modelFallbacks: fallbacks,
  };
}

const WRONG_CAUSES = new Set<unknown>(['disk-full', 'out-of-memory', 'crash', 'watchman', 'redeploy']);
const readWrong = (item: unknown): WrongGroup | undefined =>
  isObject(item) && WRONG_CAUSES.has(item.cause) && isText(item.text)
    ? { cause: item.cause as WrongGroup['cause'], count: amount(item.count), times: texts(item.times), text: item.text }
    : undefined;

const readRerun = (item: unknown) => (isObject(item) && isText(item.repo) && isText(item.commit) ? { repo: item.repo, commit: item.commit, result: String(item.result ?? '') } : undefined);
const readRegated = (item: unknown) =>
  isObject(item) && isText(item.repo) && isText(item.group) && isText(item.status)
    ? { repo: item.repo, group: item.group, status: item.status, ...(isText(item.rule) && { rule: item.rule }) }
    : undefined;

/** Watch mode's rounds and re-runs, and every regate's groups, from the events (a group regated twice keeps its last decision). */
function watchSection(events: LogEvent[]): WatchSection {
  const of = (kind: string) => events.filter((e) => eventKind(e) === kind).map((e) => e.data);
  const regated = new Map(of('regate.decided').map(readRegated).filter((r) => r !== undefined).map((r) => [`${r.repo}\n${r.group}`, r]));
  return {
    rounds: of('watch.round').length,
    reran: of('watch.rerun').map(readRerun).filter((r) => r !== undefined),
    reopened: new Set(of('regate.reopened').map((d) => `${d?.repo}\n${d?.groupId}`)).size,
    regated: [...regated.values()],
  };
}

// ---------- decisions across every run and build ----------

type History = Array<Record<string, unknown>>;
const groupOf = (d: { repo: string; group: string }) => `${d.repo}\n${d.group}`;
/** The repo and test file of a group ("test/session.js@2027-01-01" is in "test/session.js") or of a dismissal. */
const fileOf = (d: { repo: string; group: string }) => `${d.repo}\n${groupFile(d.group)}`;
const dismissedFile = (d: DismissedBomb) => `${d.repo}\n${d.file}`;

function forget(latest: Map<string, Decision>, gone: (decision: Decision) => boolean): void {
  for (const [key, decision] of latest) if (gone(decision)) latest.delete(key);
}

/** A gate decision from the night log's gatekeeper line, for a ledger that lost its records: "<group> fixed and merged (<url>, quality gate OK, ...)". */
function loggedDecision(event: LogEvent): Decision | undefined {
  const data = event.data ?? {};
  if (event.role !== 'gatekeeper' || !isText(data.repo) || !isText(data.group)) return undefined;
  const merged = /fixed and merged \((https:\/\/\S+\/pull\/(\d+)), quality gate (\w+)/.exec(event.message);
  if (data.status === 'fixed' && merged) {
    return readDecision({ repo: data.repo, group: data.group, status: 'fixed', attempts: 1, pr: { number: Number(merged[2]), url: merged[1] }, qualityGate: merged[3] });
  }
  return data.status === 'refused' ? readDecision({ repo: data.repo, group: data.group, status: 'refused', attempts: 1, rule: data.rule, reason: data.reason }) : undefined;
}

/**
 * The latest decision of each group at each upstream commit: the ledger's history first (every run, regate and recheck;
 * a drop drops the group's earlier ones, a dismissal of a repo and test file those of every group in the file), then for
 * a group it does not hold the current outcome record, else the night log's line (a ledger written before the history),
 * unless its file is dismissed (`dismissed`). A run at a new commit never hides a merge at an earlier one.
 */
function latestDecisions(ledger: Ledger, history: History, events: LogEvent[], skipped: Skipped, dismissed: Set<string>): Decision[] {
  const latest = new Map<string, Decision>();
  const dropped = new Set<string>();
  for (const entry of history) {
    const decision = entry.kind === 'decision' ? readDecision(entry) : undefined;
    const dismissal = entry.kind === 'dismissed' ? readDismissed(entry) : undefined;
    if (entry.kind === 'dropped' && isText(entry.repo) && isText(entry.group)) {
      const group = groupOf({ repo: entry.repo, group: entry.group });
      dropped.add(group);
      forget(latest, (d) => groupOf(d) === group);
    }
    if (dismissal) forget(latest, (d) => fileOf(d) === dismissedFile(dismissal));
    if (decision) latest.set(`${groupOf(decision)}\n${decision.commit ?? ''}`, decision);
  }
  const held = new Set([...latest.values()].map(groupOf));
  const outcomes = skipped.keep(ledger.entries('outcome:').map(([, value]) => value), readDecision);
  const logged = events.flatMap((e) => loggedDecision(e) ?? []).filter((d) => !dropped.has(groupOf(d)));
  const fallback = new Map([...logged, ...outcomes].map((d) => [groupOf(d), d]));
  return [...latest.values(), ...[...fallback.values()].filter((d) => !held.has(groupOf(d)) && !dismissed.has(fileOf(d)))];
}

/** The repo and test files the history dismissed and later decided again: the decision, the latest word, stands. */
function redecidedFiles(history: History): Set<string> {
  const last = new Map<string, 'dismissed' | 'decision'>();
  for (const entry of history) {
    const dismissal = entry.kind === 'dismissed' ? readDismissed(entry) : undefined;
    const decision = entry.kind === 'decision' ? readDecision(entry) : undefined;
    if (dismissal) last.set(dismissedFile(dismissal), 'dismissed');
    if (decision && last.has(fileOf(decision))) last.set(fileOf(decision), 'decision');
  }
  return new Set([...last].filter(([, word]) => word === 'decision').map(([file]) => file));
}

/**
 * Every dismissal: the ledger's current list, its history and the night log's lines, one per repo, file and date; a
 * file the history decided again after its dismissal is left out.
 */
function allDismissed(ledger: Ledger, history: History, events: LogEvent[], skipped: Skipped): DismissedBomb[] {
  const current = perRepo(ledger, 'dismissed:').flatMap(([repo, items]) => skipped.keep(items, (item) => readDismissed(item, repo)));
  const remembered = history.filter((e) => e.kind === 'dismissed').flatMap((e) => readDismissed(e) ?? []);
  const logged = events.filter((e) => eventKind(e) === 'confirm.dismissed').flatMap((e) => {
    const reason = /dismissed: (.*)$/.exec(e.message)?.[1] ?? 'dismissed';
    return readDismissed({ ...e.data, nodeCommand: '', faketimeCommand: '', reason }) ?? [];
  });
  const key = (d: DismissedBomb) => `${d.repo}\n${d.file}\n${d.date}`;
  const all = new Map<string, DismissedBomb>();
  for (const d of [...logged, ...remembered, ...current]) all.set(key(d), d);
  const redecided = redecidedFiles(history);
  return [...all.values()].filter((d) => !redecided.has(dismissedFile(d)));
}

/** The repos the history or the log says finished a run. */
const finishedRepos = (history: History, events: LogEvent[]) => new Set([
  ...history.filter((e) => e.kind === 'finished').map((e) => e.repo),
  ...events.filter((e) => eventKind(e) === 'retry.done' && e.data?.result === 'done').map((e) => e.data?.repo),
].filter(isText));

/** Everything the report says, from the ledger and the events only; records it cannot read are skipped and counted. */
export function collectReport(ledger: Ledger, events: LogEvent[], now: Date = new Date()): ReportData {
  const skipped = new Skipped();
  const jobs = skipped.keep(ledger.jobFiles(), (job) => (isJob(job) ? job : undefined)).sort((a, b) => a.repo.localeCompare(b.repo));
  const found = perRepo(ledger, 'found:').flatMap(([repo, groups]) => skipped.keep(groups, (group) => readFound(group, repo)));
  const history = ledger.history();
  const dismissed = allDismissed(ledger, history, events, skipped);
  const dismissedTests = new Set(dismissed.map(dismissedFile));
  const decisions = latestDecisions(ledger, history, events, skipped, dismissedTests);
  const finished = finishedRepos(history, events);
  const decided = new Set(decisions.map(groupOf));
  const flaky = perRepo(ledger, 'flaky:').flatMap(([repo, ids]) => skipped.keep(ids, (testId) => readFlaky({ repo, testId })));
  const { fallbacks, ...cost } = modelCost(events);
  return {
    generatedAt: now.toISOString(),
    repos: reposSection(jobs, finished),
    retries: retriesOf(events, jobs, finished),
    found,
    fixed: decisions.filter((o) => o.status === 'fixed').map(toFixed),
    refused: decisions.filter((o) => o.status === 'refused').map(toRefused),
    undecided: found.filter((b) => b.tonight && !decided.has(groupOf(b)) && !dismissedTests.has(fileOf(b))),
    notTonight: found.filter((b) => !b.tonight),
    dismissed,
    sonarFixed: fixedIssues(decisions),
    broke: { ...brokeCounts(events, fallbacks), flaky },
    cost,
    watch: watchSection(events),
    wrong: groupInterruptions(events),
    unreadableRecords: skipped.count,
  };
}

/**
 * The report's data as every reader builds it (the report command, the page, numbers.json): the ledger in `stateDir`
 * and the events (the ledger's history, the night log for an older ledger) when there is a ledger, else runs/report.json;
 * undefined when there is neither.
 */
export function reportData(stateDir: string | undefined, runsDir: string, events: LogEvent[], now: Date = new Date()): ReportData | undefined {
  if (stateDir && existsSync(stateDir)) return collectReport(new Ledger({ dir: stateDir }), events, now);
  const written = readJson<unknown>(join(runsDir, 'report.json'), undefined);
  return written === undefined ? undefined : readReportJson(written);
}

// ---------- report.json of any version ----------

const section = (value: unknown) => (isObject(value) ? value : {});
const decidedAs = (status: Decision['status']) => (item: unknown) => (isObject(item) ? readDecision({ ...item, status }) : undefined);

/** runs/report.json as this version reads it: what it cannot read is left out and counted; a minimal report claims nothing. */
export function readReportJson(value: unknown): ReportData {
  const json = section(value);
  const [repos, broke, cost, watch] = [section(json.repos), section(json.broke), section(json.cost), section(json.watch)];
  const skipped = new Skipped();
  const data: ReportData = {
    generatedAt: isText(json.generatedAt) ? json.generatedAt : '',
    repos: { checked: amount(repos.checked), done: amount(repos.done), failed: texts(repos.failed), failedReasons: skipped.keep(repos.failedReasons, readCannotRun), unfinished: texts(repos.unfinished), cannotRun: skipped.keep(repos.cannotRun, readCannotRun), couldNotSetUp: skipped.keep(repos.couldNotSetUp, readCannotRun) },
    retries: skipped.keep(json.retries, readRetry),
    found: skipped.keep(json.found, (item) => readFound(item)),
    fixed: skipped.keep(json.fixed, decidedAs('fixed')).map(toFixed),
    refused: skipped.keep(json.refused, decidedAs('refused')).map(toRefused),
    undecided: skipped.keep(json.undecided, (item) => readFound(item)),
    notTonight: skipped.keep(json.notTonight, (item) => readFound(item)),
    dismissed: Array.isArray(json.dismissed) ? skipped.keep(json.dismissed, (item) => readDismissed(item)) : [],
    sonarFixed: Array.isArray(json.sonarFixed) ? skipped.keep(json.sonarFixed, readFixedIssue) : [],
    broke: { ...brokeFrom(broke), flaky: skipped.keep(broke.flaky, readFlaky) },
    cost: { modelCalls: amount(cost.modelCalls), inputTokens: amount(cost.inputTokens), outputTokens: amount(cost.outputTokens), costUsd: amount(cost.costUsd) },
    watch: { rounds: amount(watch.rounds), reran: skipped.keep(watch.reran, readRerun), reopened: amount(watch.reopened), regated: skipped.keep(watch.regated, readRegated) },
    wrong: skipped.keep(json.wrong, readWrong),
    unreadableRecords: 0,
  };
  return { ...data, unreadableRecords: amount(json.unreadableRecords) + skipped.count };
}

function brokeFrom(broke: Record<string, unknown>): Omit<ReportData['broke'], 'flaky'> {
  const fields = ['stops', 'resumes', 'repeatedSteps', 'reusedUnits', 'repeatedUnits', 'modelFallbacks'] as const;
  return Object.fromEntries(fields.map((field) => [field, amount(broke[field])])) as Omit<ReportData['broke'], 'flaky'>;
}

// ---------- the opening ----------

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The facts the Reporter may use, one per line. */
export function reportFacts(data: ReportData): string {
  const soonest = [...data.found].sort((a, b) => a.daysOfWarning - b.daysOfWarning)[0];
  const top = glance(data);
  return [
    `repos checked: ${data.repos.checked}`,
    `repos that could not be set up tonight: ${top.couldNotSetUp.length}`,
    `time bomb groups confirmed and not dismissed: ${top.confirmed}`,
    `repos with a confirmed time bomb: ${top.confirmedRepos}`,
    `found, not fixed tonight: ${data.notTonight.length}`,
    `fixed and merged: ${data.fixed.length}`,
    `refused: ${data.refused.length}`,
    `checked and dismissed as clock-shim artifacts: ${data.dismissed.length}`,
    `SonarQube issues Tirion fixed during the night: ${data.sonarFixed.length}`,
    `process stops: ${data.broke.stops}`,
    `repeated steps: ${data.broke.repeatedSteps}`,
    `units of work reused after a stop: ${data.broke.reusedUnits}`,
    `units of work repeated: ${data.broke.repeatedUnits}`,
    `records the report could not read: ${data.unreadableRecords}`,
    ...(soonest ? [`soonest time bomb: ${soonest.group} in ${soonest.repo}, ${soonest.daysOfWarning} days of warning`] : []),
  ].join('\n');
}

/** The code-written opening, used when the Reporter cannot answer or says too much. */
export function fallbackOpening(data: ReportData): string {
  return [
    `The clocks went forward on ${count(data.repos.checked, 'repo')} and ${count(glance(data).confirmed, 'time bomb group')} went off.`,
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
  const listed = (items: Array<{ repo: string; reason: string }>) => items.map((r) => `${r.repo} (${r.reason})`).join('; ') || 'none';
  const retries = data.retries.map((r) => `${r.repo} ${r.recheck ? `recheck for build ${r.recheck}` : `retry ${r.attempt}`}: ${brief(r.result)}${r.before ? ` (before: ${brief(r.before)})` : ''}`).join('; ') || 'none';
  return [
    '## What broke during the night',
    '',
    `- Process stops: ${broke.stops}; repo resumes: ${broke.resumes}; repeated steps: ${broke.repeatedSteps}`,
    `- Units of work (installs, suite runs, probes, gate runs) reused after a stop: ${broke.reusedUnits}; repeated: ${broke.repeatedUnits}`,
    `- Flaky tests dropped: ${flaky}`,
    `- Model answers replaced by a fallback: ${broke.modelFallbacks}`,
    `- Repos stopped by an error: ${repos.failed.join(', ') || 'none'}; unfinished: ${repos.unfinished.join(', ') || 'none'}`,
    `- Suites that do not run here (skipped, no dates compared): ${listed(repos.cannotRun)}`,
    `- Could not set up tonight (infrastructure, not counted as checked): ${repos.couldNotSetUp.length}, ${listed(repos.couldNotSetUp)}`,
    `- Retries of infrastructure failures and rechecks of failed or cannot-run repos (${data.retries.length}): ${retries}`,
    `- Records the report could not read (written by another version, or cut short; skipped): ${data.unreadableRecords}`,
    '',
  ];
}

function watchLines({ watch }: ReportData): string[] {
  const reran = watch.reran.map((r) => `${r.repo} at ${r.commit.slice(0, 7)} (${brief(r.result)})`).join(', ') || 'none';
  const regated = watch.regated.map((g) => `${g.repo} ${g.group}: ${g.status}${g.rule ? ` (${g.rule})` : ''}`).join('; ') || 'none';
  return [
    '## Watch',
    '',
    `- Upstream check rounds after every repo had its turn: ${watch.rounds}`,
    `- Repos run again because upstream moved (${watch.reran.length}): ${reran}`,
    `- Refusals re-opened by the regate: ${watch.reopened}; decided again (${watch.regated.length}): ${regated}`,
    '',
  ];
}

/** What the dates in this report mean: how far the clock really moved. */
const CLOCK_SECTION = [
  '## How the clock was moved',
  '',
  "- In Node suites the crew moves JavaScript's Date (Date.now() and new Date()); timers and performance.now() keep real time.",
  '- Code that reads the time another way (native code, child processes that are not Node) is moved only under libfaketime, which Python and other suites use (and Node suites too with CLOCK_MODE=faketime).',
  '',
];

/** "src/a.js +3 -1, test/a.js +1 -1", or "not recorded" for an older outcome. */
const filesChanged = (files?: FileChange[]) => (files ? files.map((f) => `${f.path} +${f.added} -${f.removed}`).join(', ') || 'none' : 'not recorded');

/** The group's id, marked "(suite-level)" for an exit-code suite's group. */
const groupCell = (b: { group: string; suiteLevel?: boolean; commit?: string }) =>
  `${b.suiteLevel ? `${b.group} (suite-level)` : b.group}${b.commit ? ` at ${b.commit.slice(0, 7)}` : ''}`;

const foundRow = (b: FoundBomb) => [b.repo, groupCell(b), b.suiteLevel ? 'suite-level' : b.testIds.length, b.firstFailingDate.slice(0, 10), b.daysOfWarning];

/** How the group was confirmed: libfaketime and its command, unconfirmed and why, or found under libfaketime itself. */
const confirmedCell = (b: FoundBomb) => (b.confirmedBy ? `libfaketime: \`${b.reproduce ?? ''}\`` : b.unconfirmed ? `unconfirmed (${b.unconfirmed})` : 'libfaketime run');

/**
 * The dismissed failures, one row per repo and test file with the dates it was checked at, then the two commands of
 * each file's earliest date in a short list (report.json keeps every date's record).
 */
function dismissedSection(data: ReportData): string[] {
  const files = dismissedFiles(data.dismissed);
  const rows = files.map((d) => [d.repo, d.file || 'the suite', d.dates.map((date) => date.slice(0, 10)).join(', '), d.testIds.length, d.reason]);
  const lines = table('Dismissed: not dated time bombs', ['Repo', 'Test file', 'Dates checked', 'Tests', 'Why'],
    rows, 'No failure was dismissed as a clock-shim artifact.');
  if (!files.length) return lines;
  const commands = files.flatMap((d) => [
    `- ${d.repo} ${d.file || 'the suite'}, ${d.dates[0].slice(0, 10)}`,
    `  - Node offset: \`${d.nodeCommand}\``,
    `  - libfaketime: \`${d.faketimeCommand}\``,
  ]);
  return [...lines, 'Commands at the earliest date checked:', '', ...commands, ''];
}

/** The top section, the same lines as the page's: each count with its pull request links or reasons under it. */
function glanceSection(data: ReportData): string[] {
  const lines = glanceLines(data).flatMap((line) => [
    `- **${line.head}**`,
    ...line.items.map((item) => `  - ${item.url ? `[${item.text}](${item.url})` : item.text}`),
  ]);
  return ['## At a glance', '', ...lines, ''];
}

const STATUS: Record<string, string> = { merged: 'Merged', fixed: 'Fixed, gate not passed', refused: 'Refused', found: 'Found', dismissed: 'Dismissed' };

/** One row of the time bombs: merged with its pull request and gate, refused with its reason, dismissed with why. */
function bombRow(item: ReturnType<typeof bombList>[number]): unknown[] {
  const d = item.decision ?? {};
  const what = item.kind === 'dismissed' ? item.dismissed.reason : item.kind === 'refused' ? d.reason ?? d.rule ?? '' : fixLine(d);
  return [STATUS[item.kind], item.repo, item.group, item.firstFailingDate.slice(0, 10), item.daysOfWarning, d.pr?.url ?? '', d.qualityGate ?? '', what];
}

/** The night's interruptions grouped by cause; every stop's time under a collapsed toggle. */
function wrongSection({ wrong }: ReportData): string[] {
  if (!wrong.length) return ['## What went wrong', '', 'Nothing interrupted the night.', ''];
  const times = wrong.map((g) => `- ${g.cause}: ${g.times.join(', ')}`);
  return ['## What went wrong', '', ...wrong.map((g) => `- ${g.text}`), '', '<details><summary>Every stop</summary>', '', ...times, '', '</details>', ''];
}

export function renderMarkdown(data: ReportData, opening: string): string {
  const { cost } = data;
  return [
    `# Morning report, ${data.generatedAt.slice(0, 10)}`,
    '',
    opening,
    '',
    ...glanceSection(data),
    ...table('Time bombs', ['Status', 'Repo', 'Group', 'First failing date', 'Days of warning', 'Pull request', 'SonarQube gate', 'Kind of fix or reason'],
      bombList(data).map(bombRow), 'No time bombs found.'),
    ...wrongSection(data),
    `Repos checked: ${data.repos.checked} (${data.repos.done} finished).`,
    '',
    ...table('Found', ['Repo', 'Group', 'Tests', 'First failing date', 'Days of warning', 'Confirmed'], data.found.map((b) => [...foundRow(b), confirmedCell(b)]), 'No time bombs found.'),
    ...dismissedSection(data),
    ...table('Fixed', ['Repo', 'Group', 'Pull request', 'Quality gate', 'SonarQube project', 'Files changed', 'Gate path'],
      data.fixed.map((b) => [b.repo, groupCell(b), b.pr?.url ?? 'none', b.qualityGate ?? 'unknown', b.sonarProject ?? 'none', filesChanged(b.files), b.gatePath ?? 'not recorded']), 'Nothing was merged.'),
    ...table('Refused', ['Repo', 'Group', 'Rule', 'Reason', 'Pull request', 'SonarQube project', 'Gate path'],
      data.refused.map((b) => [b.repo, groupCell(b), b.rule ?? 'gate', b.reason ?? '', b.pr?.url ?? 'none', b.sonarProject ?? 'none', b.gatePath ?? 'not recorded']), 'Nothing was refused.'),
    ...table('SonarQube issues Tirion fixed during the night', ['Repo', 'Group', 'Rule', 'Severity', 'File', 'Message'],
      data.sonarFixed.map((f) => [f.repo, f.group, f.rule, f.severity ?? '', `${f.file}${f.line ? `:${f.line}` : ''}`, f.message]), 'No SonarQube round fixed an issue.'),
    ...table('Found, not fixed tonight', ['Repo', 'Group', 'Tests', 'First failing date', 'Days of warning'],
      data.notTonight.map(foundRow), 'Every group found was worked on tonight.'),
    ...table('Not decided yet', ['Repo', 'Group', 'Tests', 'First failing date', 'Days of warning'],
      data.undecided.map(foundRow), 'Every group worked on got a decision.'),
    ...brokeSection(data),
    ...watchLines(data),
    ...CLOCK_SECTION,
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
  /** Null when the report could not be written in full and a minimal one was written instead. */
  data: ReportData | null;
  opening: string;
  markdownPath: string;
  jsonPath: string;
}

const paths = (dir: string) => ({ markdownPath: join(dir, 'morning-report.md'), jsonPath: join(dir, 'report.json') });

async function writeFullReport(options: ReportOptions, now: Date): Promise<WrittenReport> {
  const data = collectReport(options.ledger, readEvents(options.eventsPath), now);
  const facts = reportFacts(data);
  const fallback = fallbackOpening(data);
  const said = await reporterOpening(facts, fallback, { model: options.model, log: options.log });
  const opening = honestOpening(said, facts, fallback);
  const { markdownPath, jsonPath } = paths(options.dir);
  writeJsonAtomic(jsonPath, { ...data, opening });
  writeFileSync(markdownPath, renderMarkdown(data, opening));
  options.log?.write('reporter', `morning report written: ${data.found.length} found, ${data.fixed.length} fixed, ${data.refused.length} refused`, { event: 'report' });
  return { data, opening, markdownPath, jsonPath };
}

/** A report that claims nothing but the error, so the page and the numbers still read the ledger's live numbers. */
function writeMinimalReport(options: ReportOptions, now: Date, error: unknown): WrittenReport {
  const full = error instanceof Error ? error.message : String(error);
  const { reason, detail } = withDetail(full);
  options.log?.write('reporter', `the morning report could not be written in full: ${full}; wrote a minimal one`, { event: 'report.error', error: full });
  const opening = `The morning report could not be written in full (${reason}). Every step of the night is in the log.`;
  const { markdownPath, jsonPath } = paths(options.dir);
  writeJsonAtomic(jsonPath, { generatedAt: now.toISOString(), opening, error: reason, ...(detail && { detail }) });
  writeFileSync(markdownPath, `# Morning report, ${now.toISOString().slice(0, 10)}\n\n${opening}\n`);
  return { data: null, opening, markdownPath, jsonPath };
}

/** The morning report; an error while writing it is logged and leaves a minimal report, never a failed night. */
export async function writeReport(options: ReportOptions): Promise<WrittenReport> {
  const now = (options.now ?? (() => new Date()))();
  try {
    return await writeFullReport(options, now);
  } catch (error) {
    return writeMinimalReport(options, now, error);
  }
}
