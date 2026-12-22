// Time Bomb Night's command line: night, report, status, replay-check, regate, retry-failed and numbers.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { ModelProvider } from '@future-agi/omega-core';
import { FUTURE_DATES } from './clock.ts';
import { CREW_STEPS, REGATE_RULE, buildId, crewModel, regatePass, regateSummary, resumePoint, runRepo, scoutQueue, suiteRanBefore, type CrewDeps, type CrewTools, type FleetEntry, type RepoJob, type RepoResult } from './crew.ts';
import { dateRiskSignals, realTools } from './crew-tools.ts';
import { Disk } from './disk.ts';
import { onDiskFull } from './disk-full.ts';
import { GitHub } from './github.ts';
import { Ledger } from './ledger.ts';
import { createRunLog, type RunLog } from './log.ts';
import { numberProblems, writeNumbers } from './numbers.ts';
import { shownPath } from './paths.ts';
import { accountFromEnv } from './process.ts';
import { collectReport, readEvents, replayProblems, writeReport } from './report.ts';
import { recheckFailed, retryFailed } from './retry.ts';
import { SonarClient, sonarConfigFromEnv, sonarProjectKey } from './sonar.ts';
import { beforeDeadline, keepWatch, upstreamHead, watchIntervalMs, withRerunCommit, type WatchOptions } from './watch-mode.ts';
import { logPickUp, watch } from './watchman.ts';

const CLI_PATH = fileURLToPath(import.meta.url);

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

// ---------- the night ----------

export interface NightOptions {
  fleet: FleetEntry[];
  until: Date;
  dates: string[];
  deps: CrewDeps;
  /** The Scout's SonarQube date/time issues of one repo. */
  signals: (repo: string) => Promise<string[]>;
  /** Watch mode after every repo had its turn (src/watch-mode.ts). */
  watch?: Pick<WatchOptions, 'upstream' | 'intervalMs' | 'sleep'>;
}

export interface NightResult {
  results: Record<string, RepoResult>;
  /** True when the deadline came before every repo (or watch-mode re-run) was finished. */
  deadline: boolean;
  /** Watch mode's check rounds in this process. */
  watchRounds?: number;
}

async function scoutSignals(options: NightOptions): Promise<Record<string, string[]>> {
  const signals: Record<string, string[]> = {};
  for (const { repo } of options.fleet) {
    try {
      signals[repo] = await options.signals(repo);
    } catch (error) {
      options.deps.log.write('scout', `${repo}: no SonarQube signals (${message(error)})`, { repo });
    }
  }
  return signals;
}

/**
 * Run the fleet until the deadline: finished repos are skipped, unfinished ones resume from their checkpoint (a
 * watch-mode re-run with its commit). With `watch`, the night then keeps watch until the deadline.
 */
export async function runNight(options: NightOptions): Promise<NightResult> {
  const { deps, until } = options;
  const now = deps.now ?? (() => new Date());
  const queue = scoutQueue(options.fleet, await scoutSignals(options), options.dates, (repo) => suiteRanBefore(deps.ledger, repo))
    .map((job) => withRerunCommit(job, deps.ledger));
  deps.log.write('crew', `night starts: ${queue.length} repo(s), deadline ${until.toISOString()}`, { event: 'night.start' });
  const results: Record<string, RepoResult> = {};
  const guard = <T>(work: Promise<T>) => (now() < until ? beforeDeadline(work, until, now) : Promise.resolve('deadline' as const));
  // A start first decides the groups refused on old failures, or re-opened and never decided, before any new work.
  if ((await guard(regatePass(deps, { jobs: queue }, `night start: regate of rules ${REGATE_RULE}`))) === 'deadline') return { results, deadline: true };
  // A new build first checks again, once, every repo that failed or could not run; then the infrastructure retries.
  const rechecked = await recheckFailed(queue, deps, { guard });
  const again = rechecked.at(-1)?.result === 'deadline' ? rechecked : [...rechecked, ...(await retryFailed(queue, deps, { guard }))];
  for (const retried of again) {
    if (retried.result === 'deadline') return { results, deadline: true };
    results[retried.repo] = retried.result;
  }
  for (const job of queue) {
    const result = await guard(runRepo(job, deps));
    if (result === 'deadline') {
      deps.log.write('crew', `deadline reached during ${job.repo}; it resumes next time`, { event: 'deadline', repo: job.repo });
      return { results, deadline: true };
    }
    if (result === 'skipped') deps.log.write('crew', `${job.repo}: finished on an earlier run, skipped`, { repo: job.repo, event: 'skipped' });
    results[job.repo] ??= result;
    // Finished for the night: its work folders go; the ledger keeps every result.
    deps.disk?.release(job.repo);
  }
  deps.log.write('crew', 'every repo had its turn', { event: 'night.end' });
  if (!options.watch || now() >= until) return { results, deadline: false };
  const watched = await keepWatch({ ...options.watch, jobs: queue, until, deps });
  return { results, deadline: watched.deadline, watchRounds: watched.rounds };
}

// ---------- arguments ----------

export interface CliContext {
  /** Where state/, runs/ and work/ live. */
  root: string;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  /** The crew's tools; the real ones (crew-tools.ts) by default. */
  tools?: (ledger: Ledger) => CrewTools;
  signals?: (repo: string) => Promise<string[]>;
  /** The LLM; from OMEGA_* by default. */
  model?: ModelProvider;
  now?: () => Date;
  /** Watch mode's upstream head of a repo; git ls-remote by default. */
  upstream?: (job: RepoJob) => Promise<string>;
  /** Watch mode's wait between check rounds; a real timer by default. */
  sleep?: (ms: number) => Promise<void>;
  /** Free MB of DATA_DIR; statfs by default. */
  freeMb?: (dir: string) => number;
}

interface Values {
  fleet?: string;
  until?: string;
  chaos?: string;
  dates?: string;
  repo?: string;
}

export const USAGE = [
  'usage: node src/cli.ts <command>',
  '  night --fleet fleet.json --until <ISO time> [--chaos N] [--dates d1,d2,...]  (then watches upstream until --until)',
  '  report         rebuild runs/morning-report.md and runs/report.json from the ledger now (no crew run)',
  '  status         where every repo stands',
  '  replay-check   fail when a finished step or a decision was repeated',
  `  regate [--repo owner/name]  gate again the saved fixes refused by rules ${REGATE_RULE}, once per build`,
  '  numbers        write numbers.json from the ledger (else runs/report.json) and rewrite the README results section',
  '  retry-failed --fleet fleet.json [--dates d1,d2,...]  retry once the repos that failed for an infrastructure reason',
].join('\n');

const FLEET_FIELDS = ['cloneUrl', 'language', 'install', 'test', 'format', 'resultFile'] as const;
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

export function readFleet(fleetPath: string): FleetEntry[] {
  const fleet: unknown = JSON.parse(readFileSync(fleetPath, 'utf8'));
  const path = shownPath(fleetPath);
  if (!Array.isArray(fleet)) throw new Error(`${path}: expected a JSON array of repos`);
  fleet.forEach((entry: Record<string, unknown> | null, i) => {
    if (typeof entry?.repo !== 'string' || !REPO_NAME.test(entry.repo)) throw new Error(`${path}: repo ${i + 1} needs "repo": "owner/name"`);
    const wrong = FLEET_FIELDS.filter((field) => entry[field] !== undefined && typeof entry[field] !== 'string');
    if (wrong.length) throw new Error(`${path}: repo ${i + 1} has a non-text ${wrong.join(', ')}`);
  });
  return fleet as FleetEntry[];
}

function isoTime(value: string, what: string): string {
  if (Number.isNaN(Date.parse(value))) throw new Error(`${what} is not a date and time: ${value}`);
  return value;
}

export function parseDates(value: string | undefined): string[] {
  if (value === undefined) return [...FUTURE_DATES];
  return value.split(',').map((date) => isoTime(date.trim(), '--dates'));
}

function parseChaos(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`--chaos needs a number of kills, not ${value}`);
  return Number(value);
}

// ---------- commands ----------

const stateDir = (ctx: CliContext) => join(ctx.root, 'state');
const runsDir = (ctx: CliContext) => join(ctx.root, 'runs');
const eventsPath = (ctx: CliContext) => join(runsDir(ctx), 'events.jsonl');
const clock = (ctx: CliContext) => ctx.now ?? (() => new Date());

/** The night's log file is named after the night's first start, kept in the ledger so restarts share it. */
function nightLog(ctx: CliContext, ledger: Ledger, until: Date): RunLog {
  const key = `night:${until.toISOString()}`;
  if (!ledger.has(key)) ledger.mark(key, clock(ctx)().toISOString().slice(0, 10));
  const echo = ctx.env.ECHO_LOG === '1' ? ctx.out : undefined;
  return createRunLog({ dir: runsDir(ctx), now: ctx.now, nightDate: String(ledger.get(key)), echo });
}

/** Set while a crew process runs its night; still set at startup means that process was stopped. */
const RUNNING = 'night:running';

/**
 * After a stop the watchman did not see (kill -9, Ctrl+C, a crash), log the stop and where the crew picks up again;
 * after one of its own kills the watchman has just logged both.
 */
function logRestart(ctx: CliContext, ledger: Ledger, log: RunLog): void {
  const stopped = ledger.get(RUNNING) === true && readEvents(log.eventsPath).at(-1)?.data?.event !== 'picked-up';
  ledger.mark(RUNNING, true);
  if (!stopped) return;
  log.write('system', 'process stopped before the night was over (found on restart)', { event: 'stopped', by: 'outside' });
  logPickUp(log, stateDir(ctx));
}

/** The Scout's code part on our fork's SonarQube project; no signals without SONAR_TOKEN and SONAR_ORG. */
function forkSignals(sonar: SonarClient | undefined, github: GitHub | undefined) {
  return async (repo: string): Promise<string[]> => {
    if (!sonar) return [];
    const fork = github ? `${await github.owner()}/${repo.split('/')[1]}` : repo;
    return dateRiskSignals(sonar, sonarProjectKey(sonar.organization, fork));
  };
}

/** The unprivileged accounts of scripts/start.sh: "runner" for installs and suites, "night" for Tirion. */
function accounts(env: NodeJS.ProcessEnv) {
  return { runner: accountFromEnv(env.RUNNER_ACCOUNT), night: accountFromEnv(env.NIGHT_ACCOUNT) };
}

/** The disk keeper of DATA_DIR (src/disk.ts), also what a write that finds the disk full frees (src/disk-full.ts). */
function diskKeeper(ctx: CliContext, ledger: Ledger, log: RunLog): Disk {
  const disk = new Disk({ dataDir: ctx.root, workDir: join(ctx.root, 'work'), ledger, log, env: ctx.env, free: ctx.freeMb });
  onDiskFull(() => disk.freeUp('a write found the disk full'));
  return disk;
}

function crewSetup(ctx: CliContext, ledger: Ledger, log: RunLog, disk: Disk) {
  const { env } = ctx;
  const github = env.GITHUB_TOKEN ? new GitHub({ ledger }) : undefined;
  const sonar = env.SONAR_TOKEN && env.SONAR_ORG ? new SonarClient(sonarConfigFromEnv(env)) : undefined;
  return {
    tools: ctx.tools?.(ledger) ?? realTools({ ledger, env, github, sonar, log, workDir: join(ctx.root, 'work'), now: ctx.now, disk, ...accounts(env) }),
    signals: ctx.signals ?? forkSignals(sonar, github),
    model: ctx.model ?? crewModel(env),
  };
}

async function chaosNight(values: Values, fleetPath: string, until: Date, disk: Disk, log: RunLog, ctx: CliContext): Promise<number> {
  const args = [CLI_PATH, 'night', '--fleet', fleetPath, '--until', until.toISOString(), ...(values.dates ? ['--dates', values.dates] : [])];
  const kills = parseChaos(values.chaos ?? '0');
  const summary = await watch({ command: process.execPath, args, cwd: ctx.root, until, kills, log, stateDir: stateDir(ctx), disk });
  ctx.out(`watchman: ${summary.kills} kill(s), ${summary.crashes} crash(es)`);
  return summary.exitCode;
}

async function night(values: Values, ctx: CliContext): Promise<number> {
  if (!values.fleet || !values.until) throw new Error('night needs --fleet <fleet.json> and --until <ISO time>');
  const fleetPath = resolve(ctx.root, values.fleet);
  const fleet = readFleet(fleetPath);
  const until = new Date(isoTime(values.until, '--until'));
  const dates = parseDates(values.dates);
  const ledger = new Ledger({ dir: stateDir(ctx) });
  const log = nightLog(ctx, ledger, until);
  const disk = diskKeeper(ctx, ledger, log);
  if (values.chaos !== undefined) return chaosNight(values, fleetPath, until, disk, log, ctx);

  logRestart(ctx, ledger, log);
  const { tools, signals, model } = crewSetup(ctx, ledger, log, disk);
  const deps: CrewDeps = { ledger, log, tools, model, now: ctx.now, disk, build: buildId(ctx.env) };
  const watch = { upstream: ctx.upstream ?? ((job: RepoJob) => upstreamHead(job)), intervalMs: watchIntervalMs(ctx.env), sleep: ctx.sleep ?? sleep };
  const result = await runNight({ fleet, until, dates, deps, signals, watch });
  const report = await writeReport({ ledger, eventsPath: log.eventsPath, dir: runsDir(ctx), model, log, now: ctx.now });
  ledger.mark(RUNNING, false);
  ctx.out(`night ${result.deadline ? 'stopped at the deadline' : 'finished'}; report: ${shownPath(report.markdownPath)}`);
  return 0;
}

async function report(_values: Values, ctx: CliContext): Promise<number> {
  const ledger = new Ledger({ dir: stateDir(ctx) });
  const log = createRunLog({ dir: runsDir(ctx), now: ctx.now });
  const written = await writeReport({ ledger, eventsPath: log.eventsPath, dir: runsDir(ctx), model: ctx.model ?? crewModel(ctx.env), log, now: ctx.now });
  ctx.out(`report: ${shownPath(written.markdownPath)} and ${shownPath(written.jsonPath)}`);
  return 0;
}

async function status(_values: Values, ctx: CliContext): Promise<number> {
  const ledger = new Ledger({ dir: stateDir(ctx) });
  const jobs = ledger.jobs();
  if (!jobs.length) ctx.out('no repos yet');
  for (const job of jobs) ctx.out(`${job.repo}: ${job.status}, step ${job.step} of ${CREW_STEPS.length}`);
  const point = resumePoint(stateDir(ctx));
  if (point) ctx.out(`picks up again at ${point.repo}, step ${point.step} of ${point.of}`);
  const data = collectReport(ledger, readEvents(eventsPath(ctx)), clock(ctx)());
  ctx.out(`found ${data.found.length}, fixed ${data.fixed.length}, refused ${data.refused.length}, process stops ${data.broke.stops}`);
  return 0;
}

async function replayCheck(_values: Values, ctx: CliContext): Promise<number> {
  const problems = replayProblems(readEvents(eventsPath(ctx)));
  for (const problem of problems) ctx.out(`repeated: ${problem}`);
  ctx.out(problems.length ? `replay check failed: ${problems.length} repeated` : 'replay check passed: no finished step, unit of work or decision was repeated');
  return problems.length ? 1 : 0;
}

/**
 * One more logged run after (or between) nights: the reopenable refusals (crew.ts REGATE_RULE) are gated again,
 * then the report is rewritten.
 */
async function regateCommand(values: Values, ctx: CliContext): Promise<number> {
  if (values.repo !== undefined && !REPO_NAME.test(values.repo)) throw new Error(`--repo needs owner/name, not ${values.repo}`);
  const ledger = new Ledger({ dir: stateDir(ctx) });
  const echo = ctx.env.ECHO_LOG === '1' ? ctx.out : undefined;
  const log = createRunLog({ dir: runsDir(ctx), now: ctx.now, echo });
  const disk = diskKeeper(ctx, ledger, log);
  const { tools, model } = crewSetup(ctx, ledger, log, disk);
  const scope = values.repo ?? 'every repo';
  log.write('crew', `regate starts: refusals of rules ${REGATE_RULE} in ${scope}`, { event: 'regate.start', repo: values.repo });
  const result = await regatePass({ ledger, log, tools, model, now: ctx.now, disk, build: buildId(ctx.env) }, { repo: values.repo }, 'regate');
  const written = await writeReport({ ledger, eventsPath: log.eventsPath, dir: runsDir(ctx), model, log, now: ctx.now });
  ctx.out(`regate: ${regateSummary(result)}; report: ${shownPath(written.markdownPath)}`);
  return 0;
}

/** On demand: one retry of each infrastructure failure that has one left (src/retry.ts), then the report is rewritten. */
async function retryFailedCommand(values: Values, ctx: CliContext): Promise<number> {
  if (!values.fleet) throw new Error('retry-failed needs --fleet <fleet.json>');
  const fleet = readFleet(resolve(ctx.root, values.fleet));
  const ledger = new Ledger({ dir: stateDir(ctx) });
  const echo = ctx.env.ECHO_LOG === '1' ? ctx.out : undefined;
  const log = createRunLog({ dir: runsDir(ctx), now: ctx.now, echo });
  const disk = diskKeeper(ctx, ledger, log);
  const { tools, model } = crewSetup(ctx, ledger, log, disk);
  const jobs = scoutQueue(fleet, {}, parseDates(values.dates)).map((job) => withRerunCommit(job, ledger));
  const retried = await retryFailed(jobs, { ledger, log, tools, model, now: ctx.now, disk });
  const summary = `retry-failed: ${retried.length} retried${retried.map((r) => `, ${r.repo} ${r.result}`).join('')}`;
  log.write('crew', summary, { event: 'retry.end', retried: retried.length });
  const written = await writeReport({ ledger, eventsPath: log.eventsPath, dir: runsDir(ctx), model, log, now: ctx.now });
  ctx.out(`${summary}; report: ${shownPath(written.markdownPath)}`);
  return 0;
}

async function numbers(_values: Values, ctx: CliContext): Promise<number> {
  const jsonPath = join(ctx.root, 'numbers.json');
  const problems = numberProblems(writeNumbers({ runsDir: runsDir(ctx), stateDir: stateDir(ctx), jsonPath, readmePath: join(ctx.root, 'README.md') }));
  ctx.out(`numbers: ${shownPath(jsonPath)}; README results section rewritten`);
  for (const problem of problems) ctx.out(`must be 0: ${problem}`);
  return problems.length ? 1 : 0;
}

const COMMANDS: Record<string, (values: Values, ctx: CliContext) => Promise<number>> = {
  night,
  report,
  status,
  'replay-check': replayCheck,
  regate: regateCommand,
  'retry-failed': retryFailedCommand,
  numbers,
};

const defaultContext = (): CliContext => ({ root: process.env.DATA_DIR ?? process.cwd(), env: process.env, out: (line) => console.log(line) });

/** Run one command; returns the exit code. */
export async function main(argv: string[], ctx: CliContext = defaultContext()): Promise<number> {
  try {
    const options = { fleet: { type: 'string' }, until: { type: 'string' }, chaos: { type: 'string' }, dates: { type: 'string' }, repo: { type: 'string' } } as const;
    const { positionals, values } = parseArgs({ args: argv, options, allowPositionals: true });
    const command = Object.hasOwn(COMMANDS, positionals[0] ?? '') ? COMMANDS[positionals[0]] : undefined;
    if (!command) {
      ctx.out(USAGE);
      return 2;
    }
    return await command(values, ctx);
  } catch (error) {
    ctx.out(`error: ${message(error)}`);
    return 1;
  }
}

// The night may leave a repo's work cut off at the deadline (it resumes next time), so exit explicitly.
if (process.argv[1] && resolve(process.argv[1]) === CLI_PATH) process.exit(await main(process.argv.slice(2)));
