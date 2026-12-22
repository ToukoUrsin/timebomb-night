// The Omega crew: Scout, Diagnoser and Reporter agents plus one durable workflow per repo
// (scout -> traveller -> bisect -> diagnose -> fix -> gate -> record), checkpointed after every step.
import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  chatCompletionsModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentSpec,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type JsonValue,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from '@future-agi/omega-core';
import type { Bisected } from './bisect.ts';
import { FUTURE_DATES, type Bomb, type Dismissal, type ReportFormat, type TestResults } from './clock.ts';
import type { Disk } from './disk.ts';
import { MAX_ATTEMPTS } from './gatekeeper.ts';
import type { PullRequest } from './github.ts';
import { confirmationOf, groupBombs, groupLabel, maxFixesPerRepo, type BombGroup } from './groups.ts';
import { classifyFailure } from './failures.ts';
import { isQuarantined, Ledger, readJson, safeName, writeJsonAtomic } from './ledger.ts';
import type { RunLog } from './log.ts';
import type { SonarFinding } from './solve.ts';
import { NO_DIAGNOSIS } from './tirion.ts';

/** The crew steps of one repo, in order; "step k of n" counts in this list. */
export const CREW_STEPS = ['scout', 'traveller', 'bisect', 'diagnose', 'fix', 'gate', 'record'] as const;
export type CrewStep = (typeof CREW_STEPS)[number];
const ROLE: Record<CrewStep, string> = {
  scout: 'scout',
  traveller: 'traveller',
  bisect: 'bisector',
  diagnose: 'diagnoser',
  fix: 'fixer',
  gate: 'gatekeeper',
  record: 'recorder',
};
export const MODEL_TIMEOUT_MS = 120_000;
const DEFAULT_STEP_TIMEOUT_MIN = 120;
const DAY_MS = 24 * 60 * 60 * 1000;
const SUMMARY_CHARS = 240;

// ---------- the jobs ----------

/** One candidate repo of fleet.json; only `repo` is needed, src/detect.ts fills in the rest after cloning. */
export interface FleetEntry {
  /** owner/name of the upstream repository. */
  repo: string;
  /** https://github.com/<repo>.git by default. */
  cloneUrl?: string;
  language?: string;
  /** Install command, run with the real clock. */
  install?: string;
  /** Test command with a machine reporter; with `format`, it overrides detection. */
  test?: string;
  format?: ReportFormat;
  resultFile?: string;
}

/** The input of one repo's workflow. */
export interface RepoJob extends FleetEntry {
  /** Future dates (ISO) to travel to. */
  dates: string[];
  /** The Scout's date-risk signals (SonarQube issues), one line each. */
  signals: string[];
  /** Set by watch mode: the upstream commit this run is for (the clone moves to it; a finished run of another commit starts over). */
  commit?: string;
}

export interface TravelReport {
  bombs: Bomb[];
  flaky: string[];
  brokenDates: string[];
  /** Per-test results before any fix, keyed by TODAY and each future date (the Gatekeeper's baseline). */
  before: Record<string, TestResults>;
  summary: string;
  /** Set when the suite does not run here (no test passes today, the runner crashed, no known suite): the reason. */
  cannotRun?: string;
  /** Node-offset failures that passed under libfaketime: not bombs. */
  dismissed?: Dismissal[];
}

/** What a libfaketime re-check says about a group found under the Node offset. */
export type Confirmation =
  | { confirmedBy: 'libfaketime'; reproduce: string; firstFailingDate: string }
  | { unconfirmed: string }
  | { dismissed: Dismissal };

/** A dismissed group as the ledger ("dismissed:<repo>") and the report keep it. */
export interface DismissedGroup extends Dismissal {
  repo: string;
}

/** A bomb group after the Bisector: its first failing day and whether it gets a fix tonight. */
export interface DatedGroup extends BombGroup {
  firstFailingDate: string;
  daysOfWarning: number;
  /** The day (YYYY-MM-DD) the Bisector dated the group. */
  foundOn: string;
  /** Set when the Bisector kept the traveller's date: "first failing date not narrowed (reason)". */
  notNarrowed?: string;
  /** False for the groups past MAX_FIXES_PER_REPO: found, not fixed tonight. */
  tonight: boolean;
}

/** What the ledger keeps of a found group ("found:<repo>"): the group without its failure output. */
export type FoundGroup = Omit<DatedGroup, 'output' | 'id' | 'failsAt' | 'passesAt' | 'foundOn'> & { group: string };

/** One file the fix changed, with its added and removed lines. */
export interface FileChange {
  path: string;
  added: number;
  removed: number;
}

export interface GateVerdict {
  action: 'merge' | 'retry' | 'refuse';
  reason?: string;
  /** Which gate rule refused: "no-change", "b policy <rule>", "a suite", "slower-suite", "c quality gate" or "error". */
  rule?: string;
  /** The files Tirion changed. */
  files?: FileChange[];
  /** Which suite checks the gate ran, and why: "test files only: ..." or "full suite: ...". */
  gatePath?: string;
  pr?: PullRequest;
  qualityGate?: string | null;
  /** The page of our fork's SonarQube Cloud project. */
  sonarProject?: string;
  /** How many SonarQube rounds Tirion had on the pull request (src/solve.ts); unset when none was due. */
  sonarRounds?: number;
  /** The SonarQube issues Tirion fixed in those rounds. */
  sonarFixed?: SonarFinding[];
  /** Failures at a date that were already there before the fix: listed, never blocking. */
  alreadyFailing?: string[];
}

export interface BombOutcome {
  repo: string;
  /** The group's id: "<test file>@<date>". */
  group: string;
  testIds: string[];
  firstFailingDate: string;
  daysOfWarning: number;
  /** Set for an exit-code suite's group: the whole test command is its one test. */
  suiteLevel?: boolean;
  status: 'fixed' | 'refused';
  attempts: number;
  reason?: string;
  rule?: string;
  pr?: PullRequest;
  qualityGate?: string | null;
  sonarProject?: string;
  files?: FileChange[];
  gatePath?: string;
  sonarRounds?: number;
  sonarFixed?: SonarFinding[];
  alreadyFailing?: string[];
  /** Set when a regate decided the group (the regated:<build> mark keeps it from a second re-open under that build). */
  regated?: boolean;
}

/** The code behind the tool steps (src/crew-tools.ts for the real night, fakes in tests). */
export interface CrewTools {
  traveller(job: RepoJob): Promise<TravelReport>;
  /** The first failing day (ISO) of one bomb group, probing only its test files; why it was not narrowed when it was not. */
  bisect(job: RepoJob, group: BombGroup): Promise<Bisected>;
  /** True when the group's stored first failing date came from probes that gave no results: regate bisects it again. */
  probedWithoutResults?(job: RepoJob, group: DatedGroup): Promise<boolean>;
  /** One Fixer run (Tirion) for one group and attempt; returns a short summary. */
  fix(job: RepoJob, group: DatedGroup, diagnosis: string, handBack: string | undefined, attempt: number, fresh?: boolean): Promise<string>;
  /** The Gatekeeper for one group's current fix; merges when every rule holds. */
  gate(job: RepoJob, group: DatedGroup, before: Record<string, TestResults>, attempt: number): Promise<GateVerdict>;
  /** The gate again on the saved fix of this attempt, its gate runs cleared, Tirion not run; undefined without a saved fix. */
  regate(job: RepoJob, group: DatedGroup, before: Record<string, TestResults>, attempt: number): Promise<GateVerdict | undefined>;
  /** A group found under the Node offset by an earlier run, checked under libfaketime; undefined when its suite does not use the Node offset. */
  confirm(job: RepoJob, group: Pick<FoundGroup, 'file' | 'testIds' | 'firstFailingDate'>): Promise<Confirmation | undefined>;
}

export interface CrewDeps {
  ledger: Ledger;
  log: RunLog;
  tools: CrewTools;
  /** Where checkpoints and tool journals live; the ledger's dir by default. */
  stateDir?: string;
  /** The deployed build (buildId): a regate re-opens a refusal once per build; "dev" when unset. */
  build?: string;
  /** The LLM; without one every agent answers with its fallback. */
  model?: ModelProvider;
  modelTimeoutMs?: number;
  /**
   * A crew step running longer is stopped and its repo marked failed (STEP_TIMEOUT_MIN, 120 minutes by default: a gate
   * on a big suite needs it); the units it finished stay in the ledger for the retry.
   */
  stepTimeoutMs?: number;
  now?: () => Date;
  /** The disk keeper (src/disk.ts): removes a finished repo's work folders and says when a repo stopped on a full disk. */
  disk?: Pick<Disk, 'release' | 'takeShortage' | 'freeUp'>;
}

/** STEP_TIMEOUT_MIN in milliseconds; 120 minutes when unset or not a positive number. */
export function stepTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const minutes = Number(env.STEP_TIMEOUT_MIN);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_STEP_TIMEOUT_MIN) * 60_000;
}

// ---------- agents with a fallback for every LLM call ----------

/** The OpenAI-compatible model from OMEGA_BASE_URL, OMEGA_API_KEY and OMEGA_MODEL, or undefined when unset. */
export function crewModel(env: NodeJS.ProcessEnv = process.env): ModelProvider | undefined {
  if (!env.OMEGA_BASE_URL || !env.OMEGA_MODEL) return undefined;
  return chatCompletionsModel({
    id: 'omega',
    baseUrl: env.OMEGA_BASE_URL,
    apiKey: env.OMEGA_API_KEY,
    model: env.OMEGA_MODEL,
    totalTimeoutMs: MODEL_TIMEOUT_MS,
  });
}

type ModelAnswer = { response: ModelResponse } | { problem: string };

async function askModel(model: ModelProvider | undefined, request: ModelRequest, timeoutMs: number): Promise<ModelAnswer> {
  if (!model) return { problem: 'no model configured' };
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    const response = await Promise.race([model.generate(request), timeout]);
    const text = typeof response.content === 'string' ? response.content.trim() : '';
    return text ? { response: { content: text, usage: response.usage } } : { problem: 'empty answer' };
  } catch (error) {
    return { problem: (error as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

export interface FallbackOptions {
  log?: RunLog;
  timeoutMs?: number;
}

/**
 * A provider for one agent that never fails: no model, an error, an empty answer or a timeout
 * all return `fallback`. Each call is logged with its token usage (the report's cost).
 */
export function withFallback(agent: string, model: ModelProvider | undefined, fallback: string, options: FallbackOptions = {}): ModelProvider {
  return {
    id: `${agent}-model`,
    supports: ['text'],
    async generate(request) {
      const answer = await askModel(model, request, options.timeoutMs ?? MODEL_TIMEOUT_MS);
      if ('problem' in answer) {
        options.log?.write('model', `${agent}: ${answer.problem}, used the fallback`, { agent, fallback: true });
        return { content: fallback };
      }
      const usage = answer.response.usage ?? {};
      const data = { agent, fallback: false, inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0, costUsd: usage.costUsd ?? 0 };
      options.log?.write('model', `${agent}: ${data.inputTokens} in, ${data.outputTokens} out tokens`, data);
      return answer.response;
    },
  };
}

function agentSpec(id: string, name: string, instructions: string): AgentSpec {
  return { id, name, instructions, model: `${id}-model`, tools: [] };
}

export const SCOUT = agentSpec(
  'scout',
  'Scout',
  'You scout open-source repositories for date and time bugs. Given SonarQube date/time issues, say in at most three plain sentences which files and tests look most at risk. Never invent findings.',
);
export const DIAGNOSER = agentSpec(
  'diagnoser',
  'Diagnoser',
  'You diagnose time bombs: tests that pass today and fail at a future date. For each test, write a short plain diagnosis: the likely cause, the file/line if the output shows it, and what a real fix looks like (never freezing the clock or moving a date further out). Say whether the test bakes in an assumption about "now" (a hard-coded year or date, an expiring certificate or token, a fixture with a fixed validity window) or the code is wrong for every date (overflow, leap years, DST). When the library\'s date-dependent behaviour is intended or documented (two-digit-year windows, "relative to today" defaults, expiry checks), the fix belongs in the test: compute the expectation from the same rule or pass the API an explicit reference date.',
);
export const REPORTER = agentSpec(
  'reporter',
  'Reporter',
  'You write the opening of a morning report: exactly three short plain sentences, honest and a little funny. Use only the facts given; add no numbers that are not in them.',
);
const SCOUT_FALLBACK = 'No scout notes: the Time Traveller checks every test.';
const DIAGNOSER_FALLBACK = NO_DIAGNOSIS;

/** The Scout without SonarQube signals has nothing to read: it keeps the fleet order and never calls the model. */
function quietScout(job: RepoJob, log: RunLog): ModelProvider {
  return {
    id: 'scout-model',
    supports: ['text'],
    async generate() {
      log.write('scout', `${job.repo}: no SonarQube date/time issues yet, keeping fleet order`, { repo: job.repo, agent: 'scout', skipped: true });
      return { content: SCOUT_FALLBACK };
    },
  };
}

function crewProviders(job: RepoJob, deps: CrewDeps): ProviderRegistry {
  const options = { log: deps.log, timeoutMs: deps.modelTimeoutMs };
  const scout = job.signals.length ? withFallback('scout', deps.model, SCOUT_FALLBACK, options) : quietScout(job, deps.log);
  return new ProviderRegistry().register(scout).register(withFallback('diagnoser', deps.model, DIAGNOSER_FALLBACK, options));
}

/** The Reporter's opening: the model's three sentences, or `fallback` when the model cannot answer. */
export async function reporterOpening(facts: string, fallback: string, options: FallbackOptions & { model?: ModelProvider } = {}): Promise<string> {
  const providers = new ProviderRegistry().register(withFallback('reporter', options.model, fallback, options));
  const runtime = new OmegaRuntime({ providers, tools: new ToolRegistry() });
  try {
    const output = await runtime.run(REPORTER, { input: `Facts from the ledger:\n${facts}` });
    return typeof output.content === 'string' && output.content.trim() ? output.content.trim() : fallback;
  } catch {
    return fallback;
  }
}

// ---------- the Scout's queue (code) ----------

/** True when the repo's suite ran here on an earlier run (its Time Traveller finished, flaky tests recorded). */
export const suiteRanBefore = (ledger: Ledger, repo: string) => ledger.has(`flaky:${repo}`);

/**
 * The night's queue: repos whose suite ran here before go first (`ranBefore`), then repos with more date-risk signals;
 * ties keep the fleet order.
 */
export function scoutQueue(fleet: FleetEntry[], signals: Record<string, string[]>, dates: readonly string[], ranBefore: (repo: string) => boolean = () => false): RepoJob[] {
  const ran = (job: RepoJob) => (ranBefore(job.repo) ? 1 : 0);
  return fleet
    .map((entry) => ({ language: 'not known yet', ...entry, dates: [...dates], signals: signals[entry.repo] ?? [] }))
    .sort((a, b) => ran(b) - ran(a) || b.signals.length - a.signals.length);
}

// ---------- the steps behind the tools ----------

/** Run `work` once per ledger key: a resume reads the recorded value instead of doing it again. */
async function once<T>(ledger: Ledger, key: string, work: () => Promise<T>): Promise<T> {
  if (ledger.has(key)) return ledger.get(key) as T;
  const value = await work();
  ledger.mark(key, value);
  return value;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const outcomeKey = (repo: string, group: string) => `outcome:${repo}:${group}`;
const cannotRunKey = (repo: string) => `cannot-run:${repo}`;
/** The commit the Time Traveller last ran a repo's suite on (written by the real tools). */
export const testedKey = (repo: string) => `tested:${repo}`;
const stateDirOf = (deps: Pick<CrewDeps, 'stateDir' | 'ledger'>) => deps.stateDir ?? deps.ledger.dir;
/** The job and traveller report of a repo's last run, kept beside its checkpoint (which may be removed) for a regate. */
export const nightPath = (stateDir: string, repo: string) => join(stateDir, `${safeName(repo)}.night.json`);

/** A suite that does not run here stops the repo's workflow; runRepo then records it as "cannot-run", not failed. */
async function travellerStep(job: RepoJob, deps: CrewDeps): Promise<TravelReport> {
  const travel = await deps.tools.traveller(job);
  if (travel.cannotRun) {
    deps.ledger.mark(cannotRunKey(job.repo), travel.cannotRun);
    throw new Error(`the suite does not run here: ${travel.cannotRun}`);
  }
  deps.ledger.mark(`flaky:${job.repo}`, travel.flaky);
  recordDismissed(job.repo, travel.dismissed ?? [], deps);
  writeJsonAtomic(nightPath(stateDirOf(deps), job.repo), { job, travel });
  return travel;
}

/** The upstream commit a repo's decisions are made at: the watch-mode run's, else the one its suite was last tested on. */
const commitOf = (repo: string, deps: CrewDeps, job?: RepoJob) => job?.commit ?? (deps.ledger.get(testedKey(repo)) as string | undefined);

/** One record in the ledger's history (never removed): with the commit and build it was made at. */
function remember(kind: string, repo: string, record: object, deps: CrewDeps, job?: RepoJob): void {
  const commit = commitOf(repo, deps, job);
  deps.ledger.append({ kind, ...record, repo, ...(commit && { commit }), build: deps.build ?? 'dev' });
}

const suiteLevelOf = (group: Pick<BombGroup, 'suiteLevel'>) => (group.suiteLevel ? { suiteLevel: true } : {});

const notNarrowedOf = (group: Pick<DatedGroup, 'notNarrowed'>) => (group.notNarrowed ? { notNarrowed: group.notNarrowed } : {});

const foundGroup = ({ id, file, testIds, firstFailingDate, daysOfWarning, tonight, ...rest }: DatedGroup): FoundGroup =>
  ({ group: id, file, testIds, firstFailingDate, daysOfWarning, tonight, ...suiteLevelOf(rest), ...confirmationOf(rest), ...notNarrowedOf(rest) });

// ---------- libfaketime confirmation of groups found under the Node offset ----------

const foundKey = (repo: string) => `found:${repo}`;
export const dismissedKey = (repo: string) => `dismissed:${repo}`;

/** Add dismissals to the repo's list in the ledger, one per test file and date. */
function recordDismissed(repo: string, items: Dismissal[], deps: CrewDeps, role = 'traveller'): void {
  if (!items.length) return;
  const old = (deps.ledger.get(dismissedKey(repo)) as DismissedGroup[] | undefined) ?? [];
  const all = [...old, ...items.map((item) => ({ repo, ...item }))];
  deps.ledger.mark(dismissedKey(repo), [...new Map(all.map((d) => [`${d.file}@${d.date}`, d])).values()]);
  for (const item of items) {
    remember('dismissed', repo, item, deps);
    const what = `${item.file || 'the suite'} at ${item.date.slice(0, 10)} dismissed: ${item.reason}`;
    deps.log.write(role, `${repo}: ${what}`, { repo, event: 'confirm.dismissed', file: item.file, date: item.date });
  }
}

/** A dismissed group is not a bomb: its fixes, verdicts and outcome (a refusal or a pending fix) go. */
function dropDecisions(repo: string, group: string, deps: CrewDeps): void {
  remember('dropped', repo, { group }, deps);
  deps.ledger.unmark(outcomeKey(repo, group));
  deps.ledger.unmark(reopenedKey(repo, group));
  // A regate may have added an attempt past MAX_ATTEMPTS: every recorded one goes.
  for (const kind of ['verdict', 'fixer']) for (const [key] of deps.ledger.entries(`${kind}:${repo}:${group}:`)) deps.ledger.unmark(key);
}

/** A confirmed group whose first failing date moved: its bisect record moves too, so a later bisect step keeps it. */
function redate(repo: string, group: FoundGroup, firstFailingDate: string, deps: CrewDeps): FoundGroup {
  if (firstFailingDate === group.firstFailingDate) return group;
  const daysOfWarning = group.daysOfWarning + Math.round((Date.parse(firstFailingDate) - Date.parse(group.firstFailingDate)) / DAY_MS);
  const key = `bisect:${repo}:${group.group}`;
  const bisected = deps.ledger.get(key);
  if (bisected) deps.ledger.mark(key, { ...(bisected as object), firstFailingDate, daysOfWarning });
  return { ...group, firstFailingDate, daysOfWarning };
}

async function confirmation(job: RepoJob, group: FoundGroup, deps: CrewDeps): Promise<Confirmation | undefined> {
  try {
    return await deps.tools.confirm(job, group);
  } catch (error) {
    const text = `${job.repo}: ${group.group} not checked under libfaketime: ${message(error)}`;
    deps.log.write('traveller', text, { repo: job.repo, event: 'confirm.failed', group: group.group });
    return undefined;
  }
}

/**
 * Groups in the ledger from earlier runs, found under the Node offset and never checked under libfaketime, are checked
 * now: confirmed ones keep their place (moved to their first libfaketime failing date), dismissed ones leave "found" and
 * lose their fixes and decisions.
 */
export async function confirmFound(job: RepoJob, deps: CrewDeps): Promise<void> {
  const found = (deps.ledger.get(foundKey(job.repo)) as FoundGroup[] | undefined) ?? [];
  if (!found.some((g) => !g.confirmedBy && !g.unconfirmed)) return;
  const kept: FoundGroup[] = [];
  const dismissed: Dismissal[] = [];
  for (const group of found) {
    const result = group.confirmedBy || group.unconfirmed ? undefined : await confirmation(job, group, deps);
    if (!result) kept.push(group);
    else if ('dismissed' in result) {
      dismissed.push(result.dismissed);
      dropDecisions(job.repo, group.group, deps);
    } else if ('unconfirmed' in result) kept.push({ ...group, unconfirmed: result.unconfirmed });
    else kept.push({ ...redate(job.repo, group, result.firstFailingDate, deps), confirmedBy: result.confirmedBy, reproduce: result.reproduce });
  }
  deps.ledger.mark(foundKey(job.repo), kept);
  recordDismissed(job.repo, dismissed, deps);
}

/** The groups of a saved night as the ledger now knows them: dismissed ones dropped, confirmations and dates applied. */
export function ledgerGroups(repo: string, groups: DatedGroup[], deps: Pick<CrewDeps, 'ledger'>): DatedGroup[] {
  const found = deps.ledger.get(foundKey(repo)) as FoundGroup[] | undefined;
  if (!found) return groups;
  const byId = new Map(found.map((g) => [g.group, g]));
  return groups.flatMap((group) => {
    const known = byId.get(group.id);
    if (!known) return [];
    return [{ ...group, firstFailingDate: known.firstFailingDate, daysOfWarning: known.daysOfWarning, ...confirmationOf(known), ...notNarrowedOf(known) }];
  });
}

/**
 * Bisect every bomb group, then order them by first failing day (nearest first): the first MAX_FIXES_PER_REPO get a
 * fix tonight, the others are recorded as found, not fixed tonight.
 */
async function bisectStep(job: RepoJob, travel: TravelReport, deps: CrewDeps) {
  const now = (deps.now ?? (() => new Date()))().getTime();
  const foundOn = new Date(now).toISOString().slice(0, 10);
  const dated: Array<Omit<DatedGroup, 'tonight'>> = [];
  const clockSensitive: Dismissal[] = [];
  for (const group of groupBombs(travel.bombs ?? [], travel.before ?? {})) {
    const { clockSensitive: dismissed, ...day } = await once(deps.ledger, `bisect:${job.repo}:${group.id}`, async () => {
      const { firstFailingDate, notNarrowed, clockSensitive } = await deps.tools.bisect(job, group);
      return { firstFailingDate, daysOfWarning: Math.floor((Date.parse(firstFailingDate) - now) / DAY_MS), foundOn, ...notNarrowedOf({ notNarrowed }), ...(clockSensitive && { clockSensitive }) };
    });
    if (dismissed) {
      clockSensitive.push(dismissed);
      dropDecisions(job.repo, group.id, deps);
    }
    // A bisect recorded by an older version has no foundOn: it was dated tonight.
    else dated.push({ ...group, ...day, foundOn: day.foundOn ?? foundOn });
  }
  recordDismissed(job.repo, clockSensitive, deps, 'bisector');
  const limit = maxFixesPerRepo();
  const groups: DatedGroup[] = dated
    .sort((a, b) => Date.parse(a.firstFailingDate) - Date.parse(b.firstFailingDate))
    .map((group, i) => ({ ...group, tonight: i < limit }));
  deps.ledger.mark(foundKey(job.repo), groups.map(foundGroup));
  const later = groups.length - Math.min(groups.length, limit);
  const first = groups.map((g) => `${groupLabel(g)} from ${g.firstFailingDate.slice(0, 10)}`).join(', ');
  const summary = groups.length ? `${groups.length} bomb group(s), nearest first: ${first}${later ? `; ${later} not fixed tonight` : ''}` : 'no time bombs';
  return { groups: groups.filter((g) => g.tonight), summary };
}

function fixOnce(job: RepoJob, group: DatedGroup, diagnosis: string, attempt: number, handBack: string | undefined, deps: CrewDeps) {
  return once(deps.ledger, `fixer:${job.repo}:${group.id}:${attempt}`, async () => {
    try {
      return await deps.tools.fix(job, group, diagnosis, handBack, attempt);
    } catch (error) {
      return `fixer failed: ${message(error)}`;
    }
  });
}

async function fixStep(job: RepoJob, groups: DatedGroup[], diagnosis: string, deps: CrewDeps) {
  const open = groups.filter((group) => !deps.ledger.has(outcomeKey(job.repo, group.id)));
  const results: string[] = [];
  for (const group of open) results.push(`${groupLabel(group)}: ${await fixOnce(job, group, diagnosis, 1, undefined, deps)}`);
  return { summary: open.length ? `Tirion worked on ${open.length} bomb group(s). ${results.join('; ')}` : 'nothing to fix' };
}

async function verdictFor(job: RepoJob, group: DatedGroup, travel: TravelReport, attempt: number, deps: CrewDeps): Promise<GateVerdict> {
  return once(deps.ledger, `verdict:${job.repo}:${group.id}:${attempt}`, async () => {
    try {
      return await deps.tools.gate(job, group, baselineOf(travel), attempt);
    } catch (error) {
      return { action: 'refuse', rule: 'error', reason: `the gate could not finish: ${message(error)}` };
    }
  });
}

/** The fix/gate loop of one group: the first fix, at most one hand-back, then merge or refusal. */
async function gateGroup(job: RepoJob, group: DatedGroup, travel: TravelReport, diagnosis: string, deps: CrewDeps): Promise<BombOutcome> {
  let handBack: string | undefined;
  for (let attempt = 1; ; attempt++) {
    await fixOnce(job, group, diagnosis, attempt, handBack, deps);
    const verdict = await verdictFor(job, group, travel, attempt, deps);
    if (verdict.action !== 'retry' || attempt >= MAX_ATTEMPTS) return outcomeOf(job, group, verdict, attempt);
    handBack = verdict.reason;
  }
}

/** A group's outcome from its last verdict; a retry with no hand-back left counts as refused. */
function outcomeOf(job: RepoJob, group: DatedGroup, verdict: GateVerdict, attempts: number): BombOutcome {
  const { action, ...rest } = verdict;
  const { id, testIds, firstFailingDate, daysOfWarning } = group;
  const status = action === 'merge' ? 'fixed' : 'refused';
  return { repo: job.repo, group: id, testIds, firstFailingDate, daysOfWarning, status, attempts, ...suiteLevelOf(group), ...rest };
}

function describeOutcome(outcome: BombOutcome): string {
  const already = outcome.alreadyFailing?.length ? `; not caused by the fix: ${outcome.alreadyFailing.join('; ')}` : '';
  if (outcome.status === 'fixed') return `${outcome.group} fixed and merged (${outcome.pr?.url}, quality gate ${outcome.qualityGate}, ${outcome.gatePath ?? 'gate path not recorded'})${already}`;
  return `${outcome.group} refused (${outcome.rule ?? 'gate'}): ${outcome.reason}${already}`;
}

/** Each group's outcome goes to the ledger as soon as it is decided, so a resume never decides it again. */
async function gateStep(job: RepoJob, travel: TravelReport, groups: DatedGroup[], diagnosis: string, deps: CrewDeps) {
  const outcomes: BombOutcome[] = [];
  for (const group of groups) {
    const key = outcomeKey(job.repo, group.id);
    const known = deps.ledger.has(key);
    const outcome = await once(deps.ledger, key, () => gateGroup(job, group, travel, diagnosis, deps));
    if (!known) {
      remember('decision', job.repo, outcome, deps, job);
      deps.log.write('gatekeeper', `${job.repo}: ${describeOutcome(outcome)}`, { repo: job.repo, group: group.id, status: outcome.status });
    }
    outcomes.push(outcome);
  }
  const fixed = outcomes.filter((o) => o.status === 'fixed').length;
  return { outcomes, summary: `${fixed} fixed, ${outcomes.length - fixed} refused` };
}

function recordStep(job: RepoJob, outcomes: BombOutcome[], deps: CrewDeps) {
  const fixed = outcomes.filter((o) => o.status === 'fixed').length;
  const detail = { groups: outcomes.length, fixed, refused: outcomes.length - fixed };
  deps.ledger.saveJob(job.repo, { status: 'done', step: CREW_STEPS.length, detail });
  remember('finished', job.repo, detail, deps, job);
  return { ...detail, summary: `done: ${detail.groups} bomb group(s) worked on, ${fixed} fixed, ${detail.refused} refused` };
}

// ---------- the workflow ----------

type Args = Record<string, unknown>;

/**
 * A tool step. Each is idempotent through the ledger (every bisect, Fixer run, gate verdict, bomb outcome,
 * fork, push, pull request and merge is keyed and checked first), so it is declared idempotent: Omega's
 * durable tool journal replays a finished call and may safely re-run one that was cut off mid-way.
 * An error or a step that outlives the step timeout is logged and fails the workflow, so the repo is marked failed
 * (and gets its retry pass) instead of passing a failure on as "no time bombs" or blocking the night.
 */
function crewTool(name: CrewStep, deps: CrewDeps, run: (args: Args) => Promise<object> | object) {
  const limitMs = deps.stepTimeoutMs ?? stepTimeoutMs();
  return tool({
    name,
    description: `The ${ROLE[name]} step of Time Bomb Night`,
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { idempotent: true },
    execute: async (args: Args) => {
      try {
        return (await withStepTimeout(Promise.resolve().then(() => run(args)), limitMs)) as JsonValue;
      } catch (error) {
        const repo = (args.job as RepoJob).repo;
        const timedOut = error instanceof StepTimeoutError;
        const what = timedOut ? error.message : `${name} failed: ${message(error)}`;
        deps.log.write(ROLE[name], `${repo}: ${what}`, { repo, step: name, event: timedOut ? 'timeout' : 'step.failed', error: message(error) });
        deps.ledger.mark(stepErrorKey(repo), what);
        throw error;
      }
    },
  });
}

/** The error of the step that failed the repo's last run (recordError stores it with the failure). */
const stepErrorKey = (repo: string) => `step-error:${repo}`;

class StepTimeoutError extends Error {}

function withStepTimeout<T>(work: Promise<T>, limitMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    const minutes = Math.round((limitMs / 60_000) * 100) / 100;
    // unref: the watchdog alone never keeps the process alive (a step abandoned at the deadline must not block exit).
    timer = setTimeout(() => reject(new StepTimeoutError(`step stopped after ${minutes} min (STEP_TIMEOUT_MIN)`)), limitMs).unref();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function crewTools(deps: CrewDeps): ToolRegistry {
  const job = (args: Args) => args.job as RepoJob;
  const travel = (args: Args) => args.travel as TravelReport;
  const groups = (args: Args) => ledgerGroups(job(args).repo, (args.bisect as { groups?: DatedGroup[] }).groups ?? [], deps);
  const diagnosis = (args: Args) => String(args.diagnosis ?? DIAGNOSER_FALLBACK);
  const registry = new ToolRegistry();
  registry.register(crewTool('traveller', deps, (a) => travellerStep(job(a), deps)));
  registry.register(crewTool('bisect', deps, (a) => bisectStep(job(a), travel(a), deps)));
  registry.register(crewTool('fix', deps, (a) => fixStep(job(a), groups(a), diagnosis(a), deps)));
  registry.register(crewTool('gate', deps, (a) => gateStep(job(a), travel(a), groups(a), diagnosis(a), deps)));
  registry.register(crewTool('record', deps, (a) => recordStep(job(a), (a.gate as { outcomes?: BombOutcome[] }).outcomes ?? [], deps)));
  return registry;
}

const JOB = '{{input}}';
const TRAVEL = '{{nodes.traveller.content}}';
const BISECT = '{{nodes.bisect.content}}';
const DIAGNOSIS = '{{nodes.diagnose.content}}';

export function crewWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: 'time-bomb-night',
    name: 'Time Bomb Night crew',
    steps: [
      inputStep(),
      agentStep('scout', SCOUT, {
        input: 'Repository {{input.repo}} ({{input.language}}). SonarQube date/time issues of our fork: {{input.signals}}',
      }),
      toolStep('traveller', 'traveller', { arguments: { job: JOB } }),
      toolStep('bisect', 'bisect', { arguments: { job: JOB, travel: TRAVEL } }),
      agentStep('diagnose', DIAGNOSER, {
        input: `Time bomb groups to fix tonight in {{input.repo}} (test file, test ids, first failing date, failure message and stack of one test): ${BISECT}\nScout notes: {{nodes.scout.content}}`,
      }),
      toolStep('fix', 'fix', { arguments: { job: JOB, bisect: BISECT, diagnosis: DIAGNOSIS } }),
      toolStep('gate', 'gate', { arguments: { job: JOB, travel: TRAVEL, bisect: BISECT, diagnosis: DIAGNOSIS } }),
      toolStep('record', 'record', { arguments: { job: JOB, gate: '{{nodes.gate.content}}' } }),
      outputStep('done', { inputFrom: 'nodes.record.content' }),
    ],
  }).workflow;
}

// ---------- checkpoints and resume (cookbook 39) ----------

interface SavedStep {
  nodeId: string;
  status: string;
  output?: unknown;
}

/** The parts of an Omega workflow checkpoint the crew reads. */
export interface SavedCheckpoint {
  phase: string;
  completedNodeIds: string[];
  nextNodeIds: string[];
  state: { steps?: SavedStep[] };
}

export function checkpointPath(stateDir: string, repo: string): string {
  return join(stateDir, `${safeName(repo)}.checkpoint.json`);
}

/** The crew step (1-based) a checkpoint continues from; CREW_STEPS.length once nothing is left. */
export function stepNumber(checkpoint: SavedCheckpoint): number {
  const next = checkpoint.nextNodeIds.map((id) => CREW_STEPS.indexOf(id as CrewStep)).filter((i) => i >= 0);
  return next.length ? Math.min(...next) + 1 : CREW_STEPS.length;
}

function stepSummary(step: SavedStep): string {
  const content = (step.output as { content?: unknown } | undefined)?.content;
  const text = typeof content === 'string' ? content : (content as { summary?: unknown } | undefined)?.summary;
  const line = String(text ?? step.status).replace(/\s+/g, ' ').trim();
  return line.length > SUMMARY_CHARS ? `${line.slice(0, SUMMARY_CHARS - 3)}...` : line;
}

/**
 * Writes the checkpoint atomically on every "workflow.checkpointed" event, before the next step starts,
 * then logs each newly finished crew step. Logging after the write means a finished step is logged once.
 */
function checkpointHandler(job: RepoJob, path: string, deps: CrewDeps, saved?: SavedCheckpoint) {
  const logged = new Set(saved?.completedNodeIds ?? []);
  return (event: { kind: string; checkpoint?: AgentWorkflowCheckpoint }) => {
    if (event.kind !== 'workflow.checkpointed' || !event.checkpoint) return;
    writeJsonAtomic(path, event.checkpoint);
    const checkpoint = event.checkpoint as unknown as SavedCheckpoint;
    const fresh = (checkpoint.state.steps ?? []).filter(
      (step) => checkpoint.completedNodeIds.includes(step.nodeId) && CREW_STEPS.includes(step.nodeId as CrewStep) && !logged.has(step.nodeId),
    );
    for (const step of fresh) {
      logged.add(step.nodeId);
      const data = { repo: job.repo, step: step.nodeId, event: 'step.finished', ...(job.commit && { commit: job.commit }) };
      deps.log.write(ROLE[step.nodeId as CrewStep], `${job.repo}: ${stepSummary(step)}`, data);
    }
  };
}

const journalPath = (stateDir: string, repo: string) => join(stateDir, `${safeName(repo)}.journal.jsonl`);

/**
 * Only one crew process runs at a time (the watchman makes sure), so at startup every claim an earlier process left
 * is stale: its journal file lock is removed, and each "started" tool record (a step cut off by a crash, still
 * holding the dead process's journalClaimId) is closed as failed, the legal started -> failed transition. Crew
 * tools are idempotent, so Omega then runs that step again exactly once; succeeded records still replay.
 */
export async function releaseStaleClaims(store: FileOmegaDurableTaskJournalStore, path: string): Promise<number> {
  rmSync(`${path}.lock`, { recursive: true, force: true });
  const stale = await store.list({ status: 'started' });
  for (const { taskId, epochId, stepId, idempotencyKey, stepKind, input, metadata } of stale) {
    const error = 'Stopped mid-step: the process that claimed it is gone.';
    await store.save({ taskId, epochId, stepId, idempotencyKey, stepKind, input, metadata, status: 'failed', error });
  }
  return stale.length;
}

async function crewRunner(job: RepoJob, deps: CrewDeps, stateDir: string, saved?: SavedCheckpoint): Promise<AgentWorkflowRunner> {
  const runtime = new OmegaRuntime({ tools: crewTools(deps), providers: crewProviders(job, deps) });
  // Omega's durable tool journal: a tool call that finished before a crash is replayed from it, not run again.
  const store = new FileOmegaDurableTaskJournalStore(journalPath(stateDir, job.repo));
  const released = await releaseStaleClaims(store, journalPath(stateDir, job.repo));
  if (released) deps.log.write('crew', `${job.repo}: released ${released} stale step claim(s) of the stopped process`, { repo: job.repo, event: 'claims.released', released });
  return new AgentWorkflowRunner({
    runtime,
    journal: { store, runId: `night:${safeName(job.repo)}` },
    agents: [SCOUT, DIAGNOSER],
    onEvent: checkpointHandler(job, checkpointPath(stateDir, job.repo), deps, saved),
  });
}

/** "skipped": finished on an earlier run; "no-disk": stopped because the disk had no space left for it. */
export type RepoResult = 'done' | 'failed' | 'skipped' | 'cannot-run' | 'no-disk' | 'quarantined';

/**
 * How a repo's workflow error is recorded: "skipped" (no disk space) when it stopped on a full disk, "cannot-run" when
 * its suite does not run here, else "failed".
 */
function recordError(job: RepoJob, step: number, error: unknown, deps: CrewDeps): RepoResult {
  if (deps.disk?.takeShortage()) {
    deps.ledger.saveJob(job.repo, { status: 'skipped', step, detail: { reason: 'no disk space' } });
    deps.log.write('crew', `${job.repo}: skipped: no disk space`, { repo: job.repo, event: 'no-disk' });
    return 'no-disk';
  }
  const reason = deps.ledger.get(cannotRunKey(job.repo));
  if (typeof reason === 'string') {
    deps.ledger.saveJob(job.repo, { status: 'cannot-run', step, detail: { reason } });
    deps.log.write('crew', `${job.repo}: the suite does not run here, skipped: ${reason}`, { repo: job.repo, event: 'cannot-run', reason });
    return 'cannot-run';
  }
  // The failing step's own error, not Omega's "workflow failed": it says whether the code or the machine failed.
  const stepError = deps.ledger.get(stepErrorKey(job.repo));
  const text = typeof stepError === 'string' ? stepError : message(error);
  const failure = classifyFailure(text);
  deps.ledger.saveJob(job.repo, { status: 'failed', step, detail: { error: text, failure } });
  deps.log.write('crew', `${job.repo}: stopped on an error (${failure}): ${text}`, { repo: job.repo, event: 'failed', failure });
  return 'failed';
}

export interface RunRepoOptions {
  /** Run a repo that failed (or was quarantined) on an earlier try again: an infrastructure retry (src/retry.ts). */
  retry?: boolean;
}

/**
 * Run one repo's workflow, resuming from its saved checkpoint when there is one; a finished repo, or one whose suite
 * does not run here, is skipped, and so is a failed one unless this is its retry.
 */
export async function runRepo(job: RepoJob, deps: CrewDeps, options: RunRepoOptions = {}): Promise<RepoResult> {
  const record = deps.ledger.job(job.repo);
  if (isQuarantined(record) && !options.retry) {
    deps.log.write('crew', `${job.repo}: skipped: ${String(record?.detail?.error)}`, { repo: job.repo, event: 'quarantine.skipped' });
    return 'quarantined';
  }
  const stateDir = deps.stateDir ?? deps.ledger.dir;
  let saved = readJson<SavedCheckpoint | undefined>(checkpointPath(stateDir, job.repo), undefined);
  const newCommit = Boolean(job.commit) && savedCommit(saved) !== job.commit;
  if (record?.status === 'failed' && !options.retry && !newCommit) {
    deps.log.write('crew', `${job.repo}: failed on an earlier try, skipped: ${String(record.detail?.error)}`, { repo: job.repo, event: 'failed.skipped' });
    return 'failed';
  }
  const status = record?.status;
  if (newCommit) saved = startOver(job, deps, stateDir);
  else if (status === 'done' || status === 'cannot-run') return 'skipped';
  const step = saved ? stepNumber(saved) : 1;
  deps.disk?.takeShortage(); // a shortage an earlier repo's step caught itself is not this repo's
  deps.ledger.saveJob(job.repo, { status: 'running', step });
  if (saved) {
    const data = { repo: job.repo, event: 'resume', step, of: CREW_STEPS.length };
    deps.log.write('crew', `resuming ${job.repo} from step ${step} of ${CREW_STEPS.length}`, data);
  }
  deps.ledger.unmark(stepErrorKey(job.repo));
  try {
    await confirmFound(job, deps);
    const runner = await crewRunner(job, deps, stateDir, saved);
    const input = { input: job as unknown as Record<string, never> };
    const result = saved
      ? await runner.resume(crewWorkflow(), input, { checkpoint: saved as unknown as AgentWorkflowCheckpoint })
      : await runner.run(crewWorkflow(), input);
    if (result.status !== 'succeeded') throw new Error(`workflow ${result.status}`);
    return 'done';
  } catch (error) {
    return recordError(job, step, error, deps);
  }
}

/** The commit a checkpoint's run was for (set only for a watch-mode run). */
const savedCommit = (checkpoint: SavedCheckpoint | undefined) => (checkpointInput(checkpoint) as Partial<RepoJob> | undefined)?.commit;

/**
 * A run for a new upstream commit starts from the first step: the checkpoint and tool journal of the earlier run go.
 * The ledger stays, so a group already bisected or decided is not worked on again; units are keyed by commit.
 */
function startOver(job: RepoJob, deps: CrewDeps, stateDir: string): undefined {
  const journal = journalPath(stateDir, job.repo);
  for (const path of [checkpointPath(stateDir, job.repo), journal, `${journal}.lock`]) rmSync(path, { recursive: true, force: true });
  deps.log.write('crew', `${job.repo}: running its workflow again at upstream commit ${job.commit?.slice(0, 7)}`, { repo: job.repo, event: 'rerun.start', commit: job.commit });
  return undefined;
}

/** The build a recheck ran a repo again under: its suite runs are keyed apart from the earlier night's. */
export const freshRunKey = (repo: string) => `fresh-run:${repo}`;

/**
 * Forget how a failed or cannot-run repo went, so its next run starts from the first step and detects its suite again
 * (with every fallback there is now), its suite runs keyed by `build` so no earlier result is reused.
 */
export function forgetRun(repo: string, deps: CrewDeps, build: string): void {
  const stateDir = stateDirOf(deps);
  const journal = journalPath(stateDir, repo);
  for (const path of [checkpointPath(stateDir, repo), journal, `${journal}.lock`]) rmSync(path, { recursive: true, force: true });
  for (const key of [cannotRunKey(repo), stepErrorKey(repo), `detect:${repo}`]) deps.ledger.unmark(key);
  deps.ledger.mark(freshRunKey(repo), build);
  deps.ledger.saveJob(repo, { status: 'queued', step: 1 });
}

export interface ResumePoint {
  repo: string;
  step: number;
  of: number;
}

const checkpointInput = (checkpoint: SavedCheckpoint | undefined) => checkpoint?.state.steps?.find((s) => s.nodeId === 'input')?.output;

function checkpointRepo(checkpoint: SavedCheckpoint, file: string): string {
  const input = checkpointInput(checkpoint) as { repo?: unknown } | undefined;
  return typeof input?.repo === 'string' ? input.repo : file.replace(/\.checkpoint\.json$/, '');
}

// ---------- regate: the gate again on the refusals of rules the gate changed since, or of infrastructure ----------

/**
 * The rules whose refusals regate re-opens, once per deployed build: the suite check and the speed check (changed
 * since they refused), a gate that could not finish, and Tirion changing no file. Never a policy refusal.
 */
export const REGATE_RULES = ['a suite', 'slower-suite', 'error', 'no-change'];
/** How the log names them, with the coverage-only SonarQube refusals. */
export const REGATE_RULE = `${REGATE_RULES.join(', ')} or a SonarQube gate failed on new_coverage only`;
/** A quality-gate refusal whose one failed condition was new_coverage (src/solve.ts gateFailed and solvedVerdict). */
const COVERAGE_ONLY = /(?:quality gate failed: |SonarQube round\(s\): failed condition )new_coverage [^;]*$/;

/** The deployed build a regate pass keys its marks by: BUILD_COMMIT when set, else Fly's image of this deploy. */
export const buildId = (env: NodeJS.ProcessEnv) => env.BUILD_COMMIT || env.FLY_IMAGE_REF || 'dev';

/** True for a refusal a regate re-opens: one of REGATE_RULES, or a SonarQube gate that failed on coverage only. */
export function reopenable(outcome: Pick<BombOutcome, 'status' | 'rule' | 'reason'>): boolean {
  if (outcome.status !== 'refused') return false;
  if (REGATE_RULES.includes(outcome.rule ?? '')) return true;
  return outcome.rule === 'c quality gate' && COVERAGE_ONLY.test(outcome.reason ?? '');
}

/** Set when a group is re-opened under a build: it is not re-opened again under that build. */
const regatedKey = (build: string, repo: string, group: string) => `regated:${build}:${repo}:${group}`;

/** What a regate needs of a repo's last run: its job and the traveller's report. */
interface SavedNight {
  job: RepoJob;
  travel: TravelReport;
}

/** Which outcomes a regate looks at, and the fleet's jobs (the job of a repo whose night is gone). */
export interface RegateScope {
  repo?: string;
  jobs?: RepoJob[];
}

/** A re-opened group that has no new decision yet: set when it is re-opened, removed once it is decided. */
const reopenedKey = (repo: string, group: string) => `reopened:${repo}:${group}`;

/** The repo's last night from its night file, else from the checkpoint of its workflow (written by an older version). */
function savedNight(stateDir: string, repo: string): SavedNight | undefined {
  const kept = readJson<SavedNight | undefined>(nightPath(stateDir, repo), undefined);
  if (kept) return kept;
  const checkpoint = readJson<SavedCheckpoint | undefined>(checkpointPath(stateDir, repo), undefined);
  const job = checkpointInput(checkpoint) as RepoJob | undefined;
  const traveller = checkpoint?.state.steps?.find((s) => s.nodeId === 'traveller')?.output as { content?: TravelReport } | undefined;
  return job && traveller?.content ? { job, travel: traveller.content } : undefined;
}

/** The repo's job: its night's own, else its fleet entry, else its name with the default dates. */
function jobOf(repo: string, scope: RegateScope, stateDir: string): RepoJob {
  const known = savedNight(stateDir, repo)?.job ?? scope.jobs?.find((job) => job.repo === repo);
  return known ?? { repo, language: 'not known yet', dates: [...FUTURE_DATES], signals: [] };
}

/**
 * The repo's last night, rebuilt when its night file and checkpoint are gone: the traveller runs again (it clones the
 * repo again at the commit its suite was tested on; the suite runs it finished are units in the ledger, read not run).
 */
async function nightOf(repo: string, scope: RegateScope, deps: CrewDeps, stateDir: string): Promise<SavedNight> {
  const saved = savedNight(stateDir, repo);
  if (saved) return saved;
  const job = jobOf(repo, scope, stateDir);
  const travel = await travellerStep(job, deps);
  deps.log.write('traveller', `${repo}: its night rebuilt from the ledger for the regate (no checkpoint left)`, { repo, event: 'regate.rebuilt' });
  return { job, travel };
}

/** The group from the traveller's bombs, with its date, confirmation and bisect as the ledger now knows them. */
function groupOf(repo: string, night: SavedNight, id: string, deps: CrewDeps): DatedGroup | undefined {
  const group = groupBombs(night.travel.bombs ?? [], night.travel.before ?? {}).find((g) => g.id === id);
  if (!group) return undefined;
  const bisected = deps.ledger.get(`bisect:${repo}:${id}`) as { foundOn?: string } | undefined;
  const foundOn = bisected?.foundOn ?? group.failsAt.slice(0, 10);
  return ledgerGroups(repo, [{ ...group, firstFailingDate: group.failsAt, daysOfWarning: 0, foundOn, tonight: true }], deps)[0];
}

/** The gate's baseline: the traveller's results before any fix, without its flaky tests (they never block a fix). */
export function baselineOf(travel: Pick<TravelReport, 'before' | 'flaky'>): Record<string, TestResults> {
  const flaky = new Set(travel.flaky ?? []);
  const steady = (results: TestResults) => Object.fromEntries(Object.entries(results).filter(([id]) => !flaky.has(id)));
  return Object.fromEntries(Object.entries(travel.before ?? {}).map(([at, results]) => [at, steady(results)]));
}

/**
 * The saved Tirion diff gated again. Without one, Tirion runs again with the refusal handed back; when it fails the gate
 * (it was written for an older first failing date), Tirion gets one new attempt in a fresh worktree with the group's
 * current date and the saved diff's failure handed back. That fix is gated; its attempt number is returned with it.
 */
async function newVerdict(night: SavedNight, group: DatedGroup, outcome: BombOutcome, deps: CrewDeps): Promise<{ verdict: GateVerdict; attempts: number }> {
  const before = baselineOf(night.travel);
  const saved = await deps.tools.regate(night.job, group, before, outcome.attempts);
  if (saved?.action === 'merge') return { verdict: saved, attempts: outcome.attempts };
  const attempts = saved ? outcome.attempts + 1 : outcome.attempts;
  const why = saved ? `its saved Tirion diff failed the gate again (${saved.reason ?? 'no reason given'}): Tirion makes attempt ${attempts}` : 'has no saved Tirion diff: Tirion runs again';
  deps.log.write('gatekeeper', `${outcome.repo}: ${outcome.group} ${why}`, { repo: outcome.repo, event: 'regate.refix', groupId: group.id, attempt: attempts });
  const summary = await deps.tools.fix(night.job, group, DIAGNOSER_FALLBACK, saved ? saved.reason : outcome.reason, attempts, Boolean(saved));
  deps.ledger.mark(`fixer:${outcome.repo}:${group.id}:${attempts}`, summary);
  return { verdict: await deps.tools.gate(night.job, group, before, attempts), attempts };
}

/**
 * A group whose stored first failing date came from probes without results (counted as failing by an older bisect) is
 * bisected again before it is gated: its bisect and found records move to the new date. A group that turns out to fail
 * at any date after today is dismissed instead: its dismissal is returned, its found record and decisions go.
 */
async function rebisected(job: RepoJob, group: DatedGroup, deps: CrewDeps): Promise<DatedGroup | Dismissal> {
  if (!(await deps.tools.probedWithoutResults?.(job, group))) return group;
  const { firstFailingDate, notNarrowed, clockSensitive } = await deps.tools.bisect(job, group);
  const found = (deps.ledger.get(foundKey(job.repo)) as FoundGroup[] | undefined) ?? [];
  if (clockSensitive) {
    const bisectKey = `bisect:${job.repo}:${group.id}`;
    deps.ledger.mark(bisectKey, { ...(deps.ledger.get(bisectKey) as object | undefined), firstFailingDate, clockSensitive });
    deps.ledger.mark(foundKey(job.repo), found.filter((g) => g.group !== group.id));
    recordDismissed(job.repo, [clockSensitive], deps, 'bisector');
    dropDecisions(job.repo, group.id, deps);
    return clockSensitive;
  }
  // An undefined notNarrowed is dropped when the ledger writes JSON: the old mark goes.
  const moved = (g: FoundGroup): FoundGroup => ({ ...redate(job.repo, g, firstFailingDate, deps), notNarrowed });
  deps.ledger.mark(foundKey(job.repo), found.map((g) => (g.group === group.id ? moved(g) : g)));
  const bisectKey = `bisect:${job.repo}:${group.id}`;
  deps.ledger.mark(bisectKey, { ...(deps.ledger.get(bisectKey) as object | undefined), notNarrowed });
  const why = notNarrowed ?? `first failing date ${firstFailingDate.slice(0, 10)}`;
  deps.log.write('bisector', `${job.repo}: ${group.id} bisected again before the regate (its probes had no results): ${why}`, { repo: job.repo, event: 'regate.rebisected', groupId: group.id, firstFailingDate });
  return ledgerGroups(job.repo, [group], deps)[0] ?? group;
}

/** A re-opened group the regate could not decide, and why; it stays re-opened for the next pass. */
export interface Undecided {
  repo: string;
  group: string;
  reason: string;
}

/** A re-opened group dismissed by the regate (not a dated bomb), and why. */
export interface RegateDismissed {
  repo: string;
  group: string;
  dismissed: string;
}

/** The new decision of one re-opened group, replacing its verdict and outcome in the ledger (logged as a regate). */
async function regateGroup(outcome: BombOutcome, scope: RegateScope, deps: CrewDeps, stateDir: string): Promise<BombOutcome | Undecided | RegateDismissed> {
  const { repo, group: id } = outcome;
  deps.ledger.mark(reopenedKey(repo, id), outcome);
  deps.ledger.mark(regatedKey(deps.build ?? 'dev', repo, id), true);
  const opened = `re-opened ${id}, refused by rule ${outcome.rule ?? 'unknown'} at attempt ${outcome.attempts}: ${outcome.reason}`;
  deps.log.write('gatekeeper', `${repo}: ${opened}`, { repo, event: 'regate.reopened', groupId: id });
  try {
    const night = await nightOf(repo, scope, deps, stateDir);
    const known = groupOf(repo, night, id, deps);
    if (!known) throw new Error("the group is no longer among its repo's time bombs");
    const group = await rebisected(night.job, known, deps);
    if ('reason' in group) return { repo, group: id, dismissed: group.reason };
    const { verdict, attempts } = await newVerdict(night, group, outcome, deps);
    deps.ledger.mark(`verdict:${repo}:${id}:${attempts}`, verdict);
    const decided: BombOutcome = { ...outcomeOf(night.job, group, verdict, attempts), regated: true };
    deps.ledger.mark(outcomeKey(repo, id), decided);
    remember('decision', repo, decided, deps);
    deps.ledger.unmark(reopenedKey(repo, id));
    const data = { repo, group: id, status: decided.status, rule: decided.rule, reason: decided.reason, regate: true, event: 'regate.decided' };
    deps.log.write('gatekeeper', `${repo}: ${describeOutcome(decided)}`, data);
    return decided;
  } catch (error) {
    const reason = `the gate could not finish: ${message(error)}`;
    deps.log.write('gatekeeper', `${repo}: ${id} stays re-opened, not decided: ${reason}`, { repo, group: id, status: 'undecided', reason, event: 'regate.undecided' });
    return { repo, group: id, reason };
  }
}

/**
 * The groups to regate: the reopenable refusals not yet re-opened under this build, and the groups a regate re-opened
 * but did not decide (a stop or an error in between).
 */
function toRegate(deps: CrewDeps, repo?: string): BombOutcome[] {
  const outcomes = (prefix: string) => deps.ledger.entries(prefix).map(([, value]) => value as BombOutcome);
  const fresh = (o: BombOutcome) => !deps.ledger.has(regatedKey(deps.build ?? 'dev', o.repo, o.group));
  const refused = outcomes('outcome:').filter((o) => reopenable(o) && fresh(o));
  const all = new Map([...refused, ...outcomes('reopened:')].map((o) => [`${o.repo}\n${o.group}`, o]));
  return [...all.values()].filter((o) => !repo || o.repo === repo);
}

export interface RegateResult {
  /** The groups re-opened (with `repo`: of that repo only). */
  reopened: number;
  /** Their new decisions. */
  decided: BombOutcome[];
  /** The re-opened groups that could not be decided, with the reason. */
  undecided: Undecided[];
  /** The re-opened groups dismissed as not dated bombs (clock-sensitive), with the reason. */
  dismissed: RegateDismissed[];
}

/**
 * Re-open the groups refused by rule a (and those re-opened but never decided) and decide them again: Tirion's saved
 * diff is gated again (Tirion runs again only when there is none), its gate runs and decision replaced. It needs no
 * checkpoint: the night is rebuilt from the ledger when its files are gone. Earlier Node-offset groups are confirmed first.
 */
export async function regate(deps: CrewDeps, scope: RegateScope = {}): Promise<RegateResult> {
  const stateDir = stateDirOf(deps);
  for (const repo of new Set(toRegate(deps, scope.repo).map((o) => o.repo))) await confirmFound(jobOf(repo, scope, stateDir), deps);
  const open = toRegate(deps, scope.repo);
  const result: RegateResult = { reopened: open.length, decided: [], undecided: [], dismissed: [] };
  for (const outcome of open) {
    const again = await regateGroup(outcome, scope, deps, stateDir);
    if ('status' in again) result.decided.push(again);
    else if ('dismissed' in again) result.dismissed.push(again);
    else result.undecided.push(again);
  }
  // A regate may have cloned a repo again; its night is still over.
  for (const done of new Set(open.map((o) => o.repo))) deps.disk?.release(done);
  return result;
}

/** A reason cut to its first line and at most this many characters, so every group fits on the summary line. */
const SHORT_REASON = 120;
const shortReason = (reason = 'no reason given') => {
  const line = reason.split('\n')[0].trim();
  return line.length > SHORT_REASON ? `${line.slice(0, SHORT_REASON - 1)}…` : line;
};

/** One group's outcome on the summary line: "owner/repo group: refused (reason)". */
function groupOutcome(item: BombOutcome | Undecided | RegateDismissed): string {
  const [what, reason] = 'status' in item ? [item.status, item.status === 'fixed' ? undefined : item.reason] : 'dismissed' in item ? ['dismissed', item.dismissed] : ['undecided', item.reason];
  return `${item.repo} ${item.group}: ${what}${'status' in item && !reason ? '' : ` (${shortReason(reason)})`}`;
}

/** "3 re-opened, 1 decided again, 1 fixed, 0 refused, 1 dismissed, 1 undecided: a/b g1: fixed; ...": the counts, then every group. */
export function regateSummary(result: RegateResult): string {
  const refused = result.decided.filter((o) => o.status === 'refused').length;
  const fixed = result.decided.length - refused;
  const counts = `${result.reopened} re-opened, ${result.decided.length} decided again, ${fixed} fixed, ${refused} refused, ${result.dismissed.length} dismissed, ${result.undecided.length} undecided`;
  const groups = [...result.decided, ...result.dismissed, ...result.undecided].map(groupOutcome);
  return groups.length ? `${counts}: ${groups.join('; ')}` : counts;
}

/** One regate, logged as one line that starts with `label`. */
export async function regatePass(deps: CrewDeps, scope: RegateScope, label: string): Promise<RegateResult> {
  const result = await regate(deps, scope);
  const fixed = result.decided.filter((o) => o.status === 'fixed').length;
  const counts = { reopened: result.reopened, decided: result.decided.length, fixed, refused: result.decided.length - fixed, dismissed: result.dismissed.length, undecided: result.undecided.length };
  deps.log.write('crew', `${label}: ${regateSummary(result)}`, { event: 'regate.end', ...counts });
  return result;
}

/** The most recently saved unfinished checkpoint of a repo still in the night: where a restarted crew picks up again. */
export function resumePoint(stateDir: string): ResumePoint | undefined {
  let files: string[];
  try {
    files = readdirSync(stateDir).filter((f) => f.endsWith('.checkpoint.json'));
  } catch {
    return undefined;
  }
  const ledger = new Ledger({ dir: stateDir });
  const newest = files
    .map((file) => ({ file, mtime: statSync(join(stateDir, file)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const { file } of newest) {
    const checkpoint = readJson<SavedCheckpoint | undefined>(join(stateDir, file), undefined);
    const repo = checkpoint && checkpoint.phase !== 'finished' ? checkpointRepo(checkpoint, file) : undefined;
    if (repo && !isQuarantined(ledger.job(repo))) return { repo, step: stepNumber(checkpoint as SavedCheckpoint), of: CREW_STEPS.length };
  }
  return undefined;
}
