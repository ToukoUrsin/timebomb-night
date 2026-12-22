// The real code behind the crew's tool steps: clock.ts, bisect.ts, tirion.ts, gatekeeper.ts, github.ts, sonar.ts.
// Every side effect is either repeatable (clone/worktree reuse) or keyed in the ledger (github.ts, units.ts).
// Installs and suites run as the "runner" account and Tirion as "night" when those are given; git runs as us.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { join, resolve } from 'node:path';
import { CLOCK_SENSITIVE, NEAR_MS, NoProbeResults, firstFailingDay, notNarrowed, type Bisected } from './bisect.ts';
import { TODAY, clockCommandLine, dismissal, fileOf, inFiles, testFilePath, clockMode, failsUnderFaketime, faketimeCheck, faketimeMissing, installTimeoutMs, narrowSuite, runSuite, suiteTimeoutMs, timeTravel, type ClockOptions, type Dismissal, type FaketimeCheck, type SuiteOnce, type SuiteSpec, type TestResults } from './clock.ts';
import { freshRunKey, testedKey, type CrewTools, type DatedGroup, type FileChange, type GateVerdict, type RepoJob, type TravelReport } from './crew.ts';
import { coverageRun, type CoverageReport, type CoverageRun } from './coverage.ts';
import type { Disk } from './disk.ts';
import { lastCommit } from './watch-mode.ts';
import { MISSING_MODULE_ROUNDS, afterMissingModule, detectSuite, installFallback, isNodeSuite, missingModule, nextFallback, pipInstall, pythonPackage, requiresPython, testDependencies, type Detection, type Fallback, type SuitePlan } from './detect.ts';
import { AFTER_FALLBACKS } from './failures.ts';
import { causedByFix, decide, failingAt, flakyCandidates, groupProblems, policyProblems, speedProblems, suiteCheck, type FixedGroup, type SuiteCheck } from './gatekeeper.ts';
import { groupBombs, groupLabel, travelSummary, type BombGroup } from './groups.ts';
import { GitHub, type PullRequest } from './github.ts';
import { safeName, type Ledger } from './ledger.ts';
import { duration, type RunLog } from './log.ts';
import { checkPolicy, isTestPath, parseDiff } from './policy.ts';
import { dayOf, prBody, type GateRunCount, type QualityGateLink, type SpeedCheck } from './pr-body.ts';
import { heavyLane, runProcess, type Account, type Lane, type ProcessRunner } from './process.ts';
import { readFindings, solveLoop, solveTask, solvedIssues, solvedVerdict, type RoundResult, type SolveResult, type SonarFindings, type SonarRound } from './solve.ts';
import { DATE_RISK_RULES, SonarClient, isBridgeFailure, scannerCommand, scannerFailure, scannerMaxSpace, sonarProjectKey, type CeTask, type ScanTarget } from './sonar.ts';
import { POLICY_TEXT, dropStaleWorktree, fixBranch, fixerTask, prepareWorktree, runFixer, testSlug, tirionInstalled, type FixerRunner } from './tirion.ts';
import { clearUnit, shortHash, unitKey, unitsOnce, type Unit } from './units.ts';

/** The files an install depends on: the same ones (and command) in the same folder need no second install. */
const INSTALL_INPUTS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pyproject.toml', 'poetry.lock', 'uv.lock', 'requirements.txt', 'setup.py', 'setup.cfg'];

function installHash(dir: string, command: string): string {
  const inputs = INSTALL_INPUTS.filter((name) => existsSync(join(dir, name))).map((name) => `${name}\n${readFileSync(join(dir, name), 'utf8')}`);
  return shortHash([command, ...inputs].join('\n'));
}

const EXPLANATION_CHARS = 600;
export const NO_TOKENS = 'pull request and SonarQube skipped: no tokens';
export const NO_TIRION = 'Tirion not installed: no fix attempted';
const REOPENED = 'reopened by regate';
const failedCount = (results: TestResults | null) => (results ? `${Object.values(results).filter((o) => o === 'fail').length} failed` : 'no results');

export interface RealToolsOptions {
  ledger: Ledger;
  /** Clones and worktrees live here ("work" by default). */
  workDir?: string;
  run?: ProcessRunner;
  env?: NodeJS.ProcessEnv;
  github?: GitHub;
  sonar?: SonarClient;
  fixer?: FixerRunner;
  /** Gets one line per install and per suite run of the Time Traveller. */
  log?: RunLog;
  now?: () => Date;
  /** Installs and suite runs start as this account (RUNNER_ACCOUNT). */
  runner?: Account;
  /** Tirion starts as this account (NIGHT_ACCOUNT). */
  night?: Account;
  /** Where installs, suites, the scanner and Tirion wait for each other (the process-wide heavyLane by default). */
  heavy?: Lane;
  /** Checks the free space before each install and suite run (src/disk.ts); none in tests by default. */
  disk?: Pick<Disk, 'ensureSpace'>;
  /** Free memory in bytes, for the scanner's bridge heap (os.freemem by default). */
  freeMemory?: () => number;
  /** Waits before the scanner's second try (a real timer by default). */
  pause?: (ms: number) => Promise<void>;
}

/** How long the scanner waits before its one retry after the bridge did not start. */
export const BRIDGE_RETRY_MS = 30_000;
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** The Scout's code part: open SonarQube date/time issues of a project, one line each. */
export async function dateRiskSignals(sonar: SonarClient, projectKey: string): Promise<string[]> {
  const issues = await sonar.searchIssues(projectKey, { rules: DATE_RISK_RULES });
  return issues.map((i) => `${i.rule} ${i.component}${i.line ? `:${i.line}` : ''} ${i.message}`);
}

/** What the SonarQube analyses look at: the files the fix changed (the diff's) and the group's test file. */
export function scanFiles(diff: string, testFile: string): string[] {
  const changed = parseDiff(diff).flatMap((file) => file.newPath ?? file.oldPath ?? []);
  return [...new Set([...changed, ...(testFile ? [testFile] : [])])].sort((a, b) => a.localeCompare(b));
}

/** Which gate rule a set of problems breaks first: a (suite), b (policy) or c (quality gate). */
export function refusalRule(suite: string[], policy: string[]): string {
  if (suite.length) return 'a suite';
  if (policy.length) return `b ${policy[0].split(' at ')[0]}`;
  return 'c quality gate';
}

/** The files a fix changed, with their added and removed lines. */
export function diffStat(diff: string): FileChange[] {
  return parseDiff(diff).map((file) => {
    const count = (sign: 'added' | 'removed') => file.blocks.reduce((total, block) => total + block[sign].length, 0);
    return { path: file.newPath ?? file.oldPath ?? '', added: count('added'), removed: count('removed') };
  });
}

interface TimedResults {
  results: TestResults | null;
  ms: number;
}

/** What stage c runs on a fix (keyed by `fix`, the hash of its diff): `files` only, or the whole suite when unset. */
export interface GateRun {
  fix: string;
  files?: string[];
  /** The group's tests that must pass besides the baseline. */
  mustPass: string[];
  gatePath: string;
  /** Every file the fix changes. */
  changed: string[];
}

interface Checked {
  problems: string[];
  rule?: string;
  gatePath: string;
  /** The gate runs on the fix, in order, with their pass counts. */
  runs: GateRunCount[];
  speed?: SpeedCheck;
  /** Failures that were already there at a date before the fix: listed, never blocking. */
  alreadyFailing?: string[];
}

/** A fix's pull request on our fork and what its latest SonarQube analysis said. */
interface Published {
  fork: string;
  pr: PullRequest;
  projectKey: string;
  pullRequest: { key: string; branch: string; base: string };
  inclusions: string[];
  /** The analysed files that are tests (the group's test file and the fix's test files). */
  testFiles: string[];
  /** The pull request's body with the quality gate's status and failed conditions and the SonarQube rounds. */
  body: (findings?: SonarFindings, rounds?: SonarRound[], skipped?: string) => string;
  sonarProject: string;
  findings: SonarFindings;
}

/** How many of a run's tests passed. */
function counted(what: string, date: string, results: TestResults | null): GateRunCount {
  const outcomes = Object.values(results ?? {});
  return { what, date, passed: outcomes.filter((o) => o === 'pass').length, total: outcomes.length };
}

/** The refusal of a fix that changes no file, with Tirion's own reason. */
export function noChange(explanation: string): GateVerdict {
  const why = explanation.trim() || 'it gave no reason';
  return { action: 'refuse', rule: 'no-change', reason: `Tirion changed no file: ${why}`, files: [], gatePath: 'stopped: Tirion changed no file', qualityGate: null };
}

const listed = (paths: string[]) => (paths.length > 3 ? `${paths.slice(0, 3).join(', ')} and ${paths.length - 3} more` : paths.join(', '));

/** A fix of test files only runs just those files; a fix that changes any other file runs the whole suite. */
export function gateRun(diff: string, group: DatedGroup, fix: string): GateRun {
  const paths = diffStat(diff).map((file) => file.path);
  const others = paths.filter((path) => !isTestPath(path));
  if (paths.length && !others.length && !group.suiteLevel) {
    const files = parseDiff(diff).flatMap((file) => file.newPath ?? []);
    const gatePath = `test files only: the fix changes only test files (${listed(paths)}), so those run at every date`;
    return { fix, files, mustPass: group.testIds.filter((id) => inFiles(id, files)), gatePath, changed: paths };
  }
  const changes = others.length ? `the fix changes ${listed(others)}` : 'the fix changes no file';
  const why = group.suiteLevel ? 'the group is suite-level (only the exit code is known)' : changes;
  return { fix, mustPass: group.testIds, gatePath: `full suite: ${why}, so the whole suite runs at every date`, changed: paths };
}

/** The group as the suite check sees it: its tests must pass at today and at its own failing dates. */
function fixedGroup(group: DatedGroup, run: GateRun): FixedGroup {
  return { tests: run.mustPass, dates: [TODAY, group.failsAt, group.firstFailingDate], suiteLevel: group.suiteLevel };
}

/** Stage c's dates: every run date, and the first failing date for a group without files (stage b covers it otherwise). */
function gateDates(group: DatedGroup, before: Record<string, TestResults>): string[] {
  return [...new Set([...Object.keys(before), ...(group.file ? [] : [group.firstFailingDate])])];
}

/** A group confirmed under libfaketime runs there in the Fixer, the probes and the gate. */
const clockOf = (group: Pick<BombGroup, 'confirmedBy'>) => (group.confirmedBy ? { clock: 'faketime' as const } : {});

/** The results before any fix, with the libfaketime runs' results over the Node-offset ones at their dates. */
function withFaketime(before: Record<string, TestResults>, faketime: Record<string, TestResults> = {}): Record<string, TestResults> {
  return Object.fromEntries(Object.entries(before).map(([at, results]) => [at, { ...results, ...faketime[at] }]));
}

const alreadyFailingOf = (checked: Checked) => (checked.alreadyFailing?.length ? { alreadyFailing: checked.alreadyFailing } : {});

/** The baseline of only these files' tests (all of it when `files` is unset). */
function onlyFiles(before: Record<string, TestResults>, files?: string[]): Record<string, TestResults> {
  if (!files) return before;
  const keep = (results: TestResults) => Object.fromEntries(Object.entries(results).filter(([id]) => inFiles(id, files)));
  return Object.fromEntries(Object.entries(before).map(([date, results]) => [date, keep(results)]));
}

/** The traveller's report for a repo whose suite does not run here: nothing to compare, the reason kept. */
function cannotRun(reason: string): TravelReport {
  return { bombs: [], flaky: [], brokenDates: [], before: {}, summary: `the suite does not run here: ${reason}`, cannotRun: reason };
}

export function realTools(options: RealToolsOptions): CrewTools {
  const run = options.run ?? runProcess;
  const heavy = options.heavy ?? heavyLane;
  /** Other people's code: installs and suites, one at a time with the scanner and Tirion, each after a free-space check. */
  const runOthers: ProcessRunner = (request) =>
    heavy(() => {
      options.disk?.ensureSpace();
      return run(options.runner ? { ...request, runAs: options.runner } : request);
    });
  const env = options.env ?? process.env;
  const clock: ClockOptions = { run: runOthers, env };
  const once = unitsOnce(options.ledger, options.log, options.now);
  const workDir = resolve(options.workDir ?? 'work');
  const repoDir = (job: RepoJob) => join(workDir, safeName(job.repo));
  const venv = (job: RepoJob) => join(workDir, 'venvs', safeName(job.repo));
  const worktree = (job: RepoJob, group: BombGroup) => join(workDir, 'fixes', safeName(job.repo), testSlug(group.id));
  /** The group's test file as a path in the clone (a dotted Python module name becomes its file), for narrowed runs. */
  const filesOf = (job: RepoJob, group: BombGroup) => (group.file ? [testFilePath(group.file, repoDir(job)) ?? group.file] : undefined);
  const say = (role: string, job: RepoJob) => (message: string, data: Record<string, unknown>) =>
    options.log?.write(role, `${job.repo}: ${message}`, { repo: job.repo, ...data });

  /** The fleet entry's own suite, else the detected one; kept in the ledger so every step and resume uses the same. */
  function detection(job: RepoJob): Detection {
    if (job.test && job.format) {
      return { plan: { language: job.language ?? 'unknown', install: job.install ?? '', test: job.test, format: job.format, resultFile: job.resultFile } };
    }
    const key = `detect:${job.repo}`;
    if (!options.ledger.has(key)) options.ledger.mark(key, detectSuite(repoDir(job), { venv: venv(job), python: imagePython }));
    return options.ledger.get(key) as Detection;
  }

  /** The image's python3 version, asked once and only for a repo that declares requires-python. */
  let imagePython: string | undefined;
  async function knowPython(dir: string): Promise<void> {
    if (imagePython || !requiresPython(dir)) return;
    const result = await run({ command: 'python3', args: ['--version'] });
    imagePython = /Python (\d+(?:\.\d+)+)/.exec(`${result.stdout}${result.stderr}`)?.[1];
  }

  function plan(job: RepoJob): SuitePlan {
    const detected = detection(job);
    if (!detected.plan) throw new Error(`cannot tell how to test ${job.repo}: ${detected.reason}`);
    return detected.plan;
  }

  /** The whole suite, or only `files` (appended to the test command, as the confirmation run does). */
  const suite = (job: RepoJob, cwd: string, files?: string[], clock?: 'faketime'): SuiteSpec => {
    const { test, format, resultFile, language } = plan(job);
    const spec = { command: test, cwd, format, resultFile, clock: clock ?? clockMode(isNodeSuite({ format, language }), env) };
    return files ? narrowSuite(spec, files) : spec;
  };

  async function sh(command: string, args: string[], cwd?: string, keepSecrets = false): Promise<string> {
    const result = await run({ command, args, cwd, keepSecrets });
    if (result.exitCode !== 0) throw new Error(`${command} ${args[0]} failed: ${result.stderr.trim().slice(-500)}`);
    return result.stdout;
  }

  /** The commit checked out in `cwd` ("unknown" when git cannot tell), part of every unit's key. */
  async function commitOf(cwd: string): Promise<string> {
    const result = await run({ command: 'git', args: ['rev-parse', 'HEAD'], cwd });
    return (result.exitCode === 0 && result.stdout.trim()) || 'unknown';
  }

  /**
   * One install per folder and lockfile, again only when its node_modules or virtual environment is gone; then the
   * plan's build, when a missing file of the repo asked for one.
   */
  async function install(job: RepoJob, dir: string, role: string): Promise<void> {
    const { install: command, build: script } = plan(job);
    if (!command) return;
    const unit: Unit = { role, repo: job.repo, kind: 'install', commit: installHash(dir, command), at: dir, label: 'the install' };
    const present = () => ['node_modules', '.venv'].some((name) => existsSync(join(dir, name))) || existsSync(venv(job));
    await once(unit, () => runInstall(job, dir, role, command), { describe: () => 'same lockfile, dependencies present', stillValid: present });
    if (script) await build(job, dir, role, script);
  }

  /** The package's build script in `dir`, once per folder and commit (logged like an install, with the real clock). */
  async function build(job: RepoJob, dir: string, role: string, script: string): Promise<void> {
    const unit: Unit = { role, repo: job.repo, kind: 'build', commit: await commitOf(dir), at: dir, label: `the build (npm run ${script})` };
    await once(unit, () => runInstall(job, dir, role, `npm run ${script}`), { describe: () => 'built' });
  }

  /**
   * Install with the real clock and the scrubbed environment (other people's code never sees our secrets); a failure
   * with a known way around it (src/detect.ts installFallback) tries each such way once.
   */
  async function runInstall(job: RepoJob, dir: string, role: string, command: string): Promise<true> {
    const note = say(role, job);
    const tried: string[] = [];
    for (let current = command; ; ) {
      const failure = await installOnce(note, dir, current);
      if (!failure) return true;
      const fallback = installFallback(current, failure.output, venv(job), tried);
      if (!fallback && tried.length) throw new Error(`${failure.error.message} (${AFTER_FALLBACKS}: ${tried.join(', ')})`);
      if (!fallback) throw failure.error;
      tried.push(fallback.name);
      note(`install fallback: ${fallback.name}`, { event: 'install.fallback', fallback: fallback.name, error: failure.error.message.slice(-200) });
      current = fallback.command;
    }
  }

  /** One install command; when it failed, the error to throw and its whole output. */
  async function installOnce(note: ReturnType<typeof say>, dir: string, command: string): Promise<{ error: Error; output: string } | undefined> {
    note(`installing dependencies (${command.slice(0, 80)})`, { event: 'install.start' });
    const started = Date.now();
    const installed = await runOthers({ command, shell: true, cwd: dir, timeoutMs: installTimeoutMs(env) });
    const durationMs = Date.now() - started;
    const failed = installed.timedOut ? `install timed out after ${installTimeoutMs(env) / 1000}s` : `install failed (exit ${installed.exitCode})`;
    const done = installed.exitCode === 0 && !installed.timedOut ? 'installed' : failed;
    note(`${done} in ${duration(durationMs)}`, { event: 'install.finish', durationMs, exitCode: installed.exitCode });
    const output = `${installed.stdout}${installed.stderr}`.trim();
    return done === 'installed' ? undefined : { error: new Error(`${failed}: ${output.slice(-500)}`), output };
  }

  /** The Time Traveller's runs with the repo's current plan; a plan that came from a fallback keys its runs apart. */
  function travelOnce(job: RepoJob, dir: string, commit: string) {
    return timeTravel(suite(job, dir), { ...travelOptions(job, commit), dates: job.dates });
  }

  /** The traveller's suite runs as units keyed by the repo, its commit and its plan's fallback step. */
  function travelOptions(job: RepoJob, commit: string) {
    const step = plan(job).step;
    const fresh = options.ledger.get(freshRunKey(job.repo));
    const key = [commit, ...(typeof fresh === 'string' ? [`recheck ${fresh}`] : []), ...(step ? [step] : [])].join('~');
    const suiteOnce: SuiteOnce = (unit, work, describe) => once({ ...unit, role: 'traveller', repo: job.repo, commit: key }, work, { describe });
    return { ...clock, progress: say('traveller', job), once: suiteOnce };
  }

  /**
   * Switch the repo's plan (in the ledger) to the first fallback that fits how the run today failed; for a missing
   * Python module, install pytest and it first; for a file of the repo that its build makes, run the build first.
   * False when no fallback fits.
   */
  async function fellBack(job: RepoJob, travel: Awaited<ReturnType<typeof timeTravel>>): Promise<boolean> {
    const current = plan(job);
    const today = travel.runs[0];
    const output = [today.output, ...(today.failures ?? [])].join('\n');
    const next = nextFallback(current, { results: Boolean(today.results), exitCode: today.exitCode, output, dir: repoDir(job) });
    if (!next) return false;
    const { fallback, rest } = next;
    say('traveller', job)(`the suite does not run here (${travel.cannotRun}); trying again with ${fallback.name}`, { event: 'suite.fallback', fallback: fallback.name });
    let changed: Partial<SuitePlan>;
    let left = rest;
    if (fallback.when === 'missing-module') {
      const module = missingModule(output) ?? '';
      await installMissing(job, fallback, module, current);
      changed = { step: `${fallback.name} ${module}` };
      left = [...afterMissingModule(fallback, module), ...rest];
    } else if (fallback.when === 'missing-build') {
      await build(job, repoDir(job), 'traveller', fallback.script);
      changed = { step: fallback.name, build: fallback.script };
    } else {
      const { test, format, resultFile } = fallback;
      changed = { test, format, resultFile, step: fallback.name };
    }
    options.ledger.mark(`detect:${job.repo}`, { plan: { ...current, ...changed, fallbacks: left } });
    return true;
  }

  /**
   * One round of the missing-module fallback: pytest and the project's own test or dev dependencies that name the
   * module, when it lists them; else the module's package ("yaml" -> PyYAML).
   */
  async function installMissing(job: RepoJob, fallback: Extract<Fallback, { when: 'missing-module' }>, module: string, current: SuitePlan): Promise<void> {
    const declared = testDependencies(repoDir(job), module);
    const packages = declared.length ? declared : [pythonPackage(module)];
    const round = (fallback.installed?.length ?? 0) + 1;
    const message = `missing module ${module} (round ${round} of ${MISSING_MODULE_ROUNDS}): installing ${packages.join(' ')} into the venv`;
    say('traveller', job)(message, { event: 'suite.missing-module', module, round, packages });
    await runInstall(job, repoDir(job), 'traveller', pipInstall(fallback.venv, ['pytest', ...packages], current.python?.version));
  }

  /** Watch mode: the clone moves to the upstream default branch's new head (origin/HEAD follows it). */
  async function moveToUpstream(dir: string): Promise<void> {
    await sh('git', ['fetch', '--depth', '1', 'origin'], dir);
    await sh('git', ['reset', '--hard', 'origin/HEAD'], dir);
  }

  const clone = (job: RepoJob, dir: string) => sh('git', ['clone', '--depth', '1', job.cloneUrl ?? `https://github.com/${job.repo}.git`, dir]);

  /**
   * A finished repo's work folder is removed (src/disk.ts); a later step on it (a resume, a regate) clones it again at
   * the commit recorded for it (src/watch-mode.ts lastCommit), with origin's default branch there too, and installs.
   * A repo only watch mode saw (no suite run recorded) is cloned at the head it saw first. Nothing to do while the
   * clone is present or before any commit was recorded.
   */
  async function restoredClone(job: RepoJob, role: string): Promise<void> {
    const dir = repoDir(job);
    const commit = lastCommit(options.ledger, job.repo);
    if (typeof commit !== 'string') return;
    await droppedBroken(job, role, commit);
    if (existsSync(dir)) return;
    await clone(job, dir);
    if ((await commitOf(dir)) !== commit) {
      const branch = (await sh('git', ['rev-parse', '--abbrev-ref', 'origin/HEAD'], dir)).trim();
      await sh('git', ['fetch', '--depth', '1', 'origin', commit], dir);
      await sh('git', ['update-ref', `refs/remotes/${branch}`, commit], dir);
      await sh('git', ['reset', '--hard', commit], dir);
    }
    say(role, job)(`cloned again at ${commit.slice(0, 7)}: its work folder had been removed`, { event: 'clone.restored', commit });
    await install(job, dir, role);
  }

  /** True when `dir` is a clone of its own (not a folder inside another repository) that has `commit`. */
  async function cloneHas(dir: string, commit: string): Promise<boolean> {
    if (!existsSync(join(dir, '.git'))) return false;
    return (await run({ command: 'git', args: ['-C', dir, 'rev-parse', '--verify', '--quiet', `${commit}^{commit}`] })).exitCode === 0;
  }

  /**
   * A work folder that is no usable clone at `commit` (partly removed, say) goes, with the repo's fix worktrees that
   * hang off it (a saved fix is put back on a fresh one); the caller clones again and installs.
   */
  async function droppedBroken(job: RepoJob, role: string, commit: string): Promise<void> {
    const dir = repoDir(job);
    if (!existsSync(dir) || (await cloneHas(dir, commit))) return;
    for (const folder of [dir, join(workDir, 'fixes', safeName(job.repo))]) rmSync(folder, { recursive: true, force: true });
    const message = `work folder is not a git repository at ${commit.slice(0, 7)}: removed, to clone it again`;
    say(role, job)(message, { event: 'clone.broken', commit });
  }

  /** Shallow clone (skipped when present; moved to `job.commit`'s upstream head when watch mode asks); the detection's reason when the crew cannot tell how to test it. */
  async function checkout(job: RepoJob): Promise<string | { skipped: string }> {
    const dir = repoDir(job);
    await droppedBroken(job, 'traveller', 'HEAD');
    if (!existsSync(dir)) await clone(job, dir);
    else if (job.commit && (await commitOf(dir)) !== job.commit) await moveToUpstream(dir);
    await knowPython(dir);
    const detected = detection(job);
    if (!detected.plan) return { skipped: detected.reason };
    const { python } = detected.plan;
    if (python) say('traveller', job)(`Python ${python.version} from uv: ${python.reason}`, { event: 'python.version', version: python.version, reason: python.reason });
    await install(job, dir, 'traveller');
    return dir;
  }

  /** The suite's results at one date (only the unit's files when it has some) and how long the run took. */
  async function timedRun(job: RepoJob, unit: Unit, cwd: string): Promise<TimedResults> {
    const started = Date.now();
    const run = await runSuite(suite(job, cwd, unit.files, unit.clock), unit.at === TODAY ? undefined : new Date(unit.at), clock);
    if (run.clock) say(unit.role, job)(`${unit.label}: clock: ${run.clock}`, { event: 'suite.clock', at: run.at, clock: run.clock });
    return { results: run.results ?? null, ms: Date.now() - started };
  }

  /** One suite run, done once per unit (a probe or a gate run). */
  async function resultsOnce(job: RepoJob, unit: Unit, cwd: string, describe: (results: TestResults | null) => string): Promise<TestResults | null> {
    return once(unit, async () => (await timedRun(job, unit, cwd)).results, { describe });
  }

  /** One suite run that keeps its time too, done once per unit (the runs the speed check compares). */
  function timedOnce(job: RepoJob, unit: Unit, cwd: string): Promise<TimedResults> {
    return once(unit, () => timedRun(job, unit, cwd), { describe: (t) => `${failedCount(t.results)} in ${duration(t.ms)}` });
  }

  /**
   * A unit narrowed to files that gave no results runs once more on the whole suite (a probe or gate run with no
   * results says nothing); returns the value and the unit that gave it.
   */
  async function wholeSuiteOnce<T>(job: RepoJob, unit: Unit, attempt: (unit: Unit) => Promise<T>, results: (value: T) => TestResults | null): Promise<{ value: T; unit: Unit }> {
    const value = await attempt(unit);
    if (results(value) || !unit.files) return { value, unit };
    const whole: Unit = { ...unit, files: undefined, label: `${unit.label} on the whole suite` };
    say(unit.role, job)(`${unit.label}: no results from ${listed(unit.files)}; once more with the whole suite`, { event: 'suite.no-results', at: unit.at, files: unit.files });
    return { value: await attempt(whole), unit: whole };
  }

  /** A narrowed unit and its whole-suite fallback (both cleared by a regate). */
  const withWholeSuite = (unit: Unit): Unit[] => (unit.files ? [unit, { ...unit, files: undefined }] : [unit]);

  /** Stage c's run of the fix (keyed by the hash of its diff) at one date: the whole suite or the changed test files. */
  function gateUnit(job: RepoJob, group: DatedGroup, run: GateRun, date: string): Unit {
    const what = run.files ? `the gate run of ${run.files.length} changed test file(s)` : 'the gate run';
    return { role: 'gatekeeper', repo: job.repo, kind: 'gate', commit: run.fix, at: date, files: run.files, ...clockOf(group), label: `${what} at ${dayOf(date)}` };
  }

  /** Stage b's run of the group's own files on the fix at one date. */
  function groupUnit(job: RepoJob, group: DatedGroup, fix: string, date: string): Unit {
    return { role: 'gatekeeper', repo: job.repo, kind: 'gate-files', commit: fix, at: date, files: filesOf(job, group), ...clockOf(group), label: `the gate run of ${groupLabel(group)} at ${dayOf(date)}` };
  }

  /**
   * The gate's runs on the fix at these dates, each compared with the run before the fix at the same date; the first
   * date with a new failure ends them. Failures that were already there are collected, not blocking.
   */
  async function datesChecked(job: RepoJob, cwd: string, group: DatedGroup, run: GateRun, before: Record<string, TestResults>, runs: GateRunCount[]): Promise<Omit<SuiteCheck, 'broken'>> {
    const notes: string[] = [];
    for (const date of gateDates(group, before)) {
      const results = await resultsOnce(job, gateUnit(job, group, run, date), cwd, failedCount);
      runs.push(counted(run.files ? `Changed test files (${run.files.length})` : 'Whole suite', date, results));
      const check = suiteCheck(onlyFiles(before, run.files), results ? { [date]: results } : {}, fixedGroup(group, run), [date]);
      notes.push(...check.notes);
      const problems = await withoutFlaky(job, cwd, group, run, date, check);
      if (problems.length) return { problems, notes };
    }
    return { problems: [], notes };
  }

  /**
   * The flaky guard on one date's check: a new failure that is not one of the group's tests and not in a file the fix
   * changed runs once more with the fix and once without it at that date, on its own file. It blocks only when it fails
   * again with the fix and passes again without it; the others are logged and kept with the repo's flaky tests.
   */
  async function withoutFlaky(job: RepoJob, cwd: string, group: DatedGroup, run: GateRun, date: string, check: SuiteCheck): Promise<string[]> {
    const flaky: string[] = [];
    for (const id of flakyCandidates(check.broken, group.testIds, run.changed)) {
      if (!(await causedByTheFix(job, cwd, group, run.fix, id, date))) flaky.push(id);
    }
    if (!flaky.length) return check.problems;
    const message = `flaky or not caused by the fix of ${groupLabel(group)} at ${dayOf(date)}: ${flaky.join(', ')}`;
    say('gatekeeper', job)(message, { event: 'gate.flaky', groupId: group.id, at: date, testIds: flaky });
    const key = `flaky:${job.repo}`;
    const known = options.ledger.get(key);
    options.ledger.mark(key, [...new Set([...(Array.isArray(known) ? known : []), ...flaky])]);
    return failingAt(check.broken.filter((id) => !flaky.includes(id)), date);
  }

  /** One new failure run again at its date on its own file, with the fix (in `cwd`) and without it (in the clone). */
  async function causedByTheFix(job: RepoJob, cwd: string, group: DatedGroup, fix: string, id: string, date: string): Promise<boolean> {
    const file = fileOf(id);
    const files = file ? [testFilePath(file, cwd) ?? file] : undefined;
    const unit = (label: string): Unit => ({ role: 'gatekeeper', repo: job.repo, kind: 'flaky-check', commit: fix, at: date, files, ...clockOf(group), label: `${id} again ${label} at ${dayOf(date)}` });
    const withFix = await timedRun(job, unit('with the fix'), cwd);
    const withoutFix = await timedRun(job, unit('without the fix'), repoDir(job));
    return causedByFix(id, withFix.results, withoutFix.results);
  }

  /**
   * Stage b: the group's own files at its first failing date and at today, on the fix. Returns the problems and the
   * run at today, which the speed check compares.
   */
  async function groupChecked(job: RepoJob, cwd: string, group: DatedGroup, fix: string, counts: GateRunCount[]): Promise<{ problems: string[]; today?: TimedResults; files?: string[] }> {
    if (!filesOf(job, group)) return { problems: [] };
    let today: { value: TimedResults; unit: Unit } | undefined;
    for (const date of [group.firstFailingDate, TODAY]) {
      const ran = await wholeSuiteOnce(job, groupUnit(job, group, fix, date), (unit) => timedOnce(job, unit, cwd), (t) => t.results);
      counts.push(counted(ran.unit.files ? `The group's file ${group.file}` : 'Whole suite (no results from the group\'s file)', date, ran.value.results));
      const problems = groupProblems(ran.value.results, group.testIds, date);
      if (problems.length) return { problems };
      today = ran;
    }
    return { problems: [], today: today?.value, files: today?.unit.files };
  }

  /**
   * Stage d: the group's files at today before the fix (run once per commit) against the run with the fix. Too slow:
   * both are measured once more (warm) and the faster of each is compared, so a cold first run does not refuse a fix.
   */
  async function speedChecked(job: RepoJob, cwd: string, group: DatedGroup, withFix: TimedResults, testOnly: boolean, files?: string[]): Promise<{ problems: string[]; speed: SpeedCheck }> {
    const dir = repoDir(job);
    const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'speed', commit: await commitOf(dir), at: TODAY, files, ...clockOf(group), label: `the run of ${groupLabel(group)} at today before the fix` };
    const first = { beforeMs: (await timedOnce(job, unit, dir)).ms, afterMs: withFix.ms };
    if (!speedProblems(first.beforeMs, first.afterMs, testOnly).length) return { problems: [], speed: first };
    const again = { beforeMs: (await timedRun(job, unit, dir)).ms, afterMs: (await timedRun(job, { ...unit, label: `the run of ${groupLabel(group)} at today with the fix` }, cwd)).ms };
    const speed = { beforeMs: Math.min(first.beforeMs, again.beforeMs), afterMs: Math.min(first.afterMs, again.afterMs) };
    const both = (key: keyof SpeedCheck) => `${duration(first[key])} then ${duration(again[key])}`;
    say('gatekeeper', job)(`speed of ${groupLabel(group)} measured again: before the fix ${both('beforeMs')}, with it ${both('afterMs')}`, { event: 'gate.speed', groupId: group.id, first, again });
    return { problems: speedProblems(speed.beforeMs, speed.afterMs, testOnly), speed };
  }

  /**
   * Stages a to d, cheapest first, stopping at the first problem: (a) the fix policy; (b) the group's files at its first
   * failing date and today; (c) a fix of test files only: those files at every run date, else the whole suite at every
   * run date (and the first failing date when b did not run); (d) the group's files may not get much slower (speedProblems).
   */
  async function checks(job: RepoJob, cwd: string, group: DatedGroup, before: Record<string, TestResults>, diff: string): Promise<Checked> {
    const fix = shortHash(diff);
    const policy = policyProblems(checkPolicy(diff));
    if (policy.length) return { problems: policy, rule: refusalRule([], policy), gatePath: 'stopped at the fix policy', runs: [] };
    const run = gateRun(diff, group, fix);
    const note = say('gatekeeper', job);
    note(`gate path for ${groupLabel(group)}: ${run.gatePath}`, { event: 'gate.path', groupId: group.id, path: run.gatePath });
    const runs: GateRunCount[] = [];
    const grouped = await groupChecked(job, cwd, group, fix, runs);
    const { problems: suite, notes } = grouped.problems.length ? { problems: grouped.problems, notes: [] } : await datesChecked(job, cwd, group, run, before, runs);
    if (notes.length) note(`not caused by the fix of ${groupLabel(group)}: ${notes.join('; ')}`, { event: 'gate.already-failing', groupId: group.id, notes });
    const found = { gatePath: run.gatePath, runs, alreadyFailing: notes };
    if (suite.length) return { problems: suite, rule: refusalRule(suite, []), ...found };
    if (!grouped.today) return { problems: [], ...found };
    const { problems, speed } = await speedChecked(job, cwd, group, grouped.today, Boolean(run.files), grouped.files);
    return { problems, rule: problems.length ? 'slower-suite' : undefined, ...found, speed };
  }

  /** Stage everything, then the diff of the fix against the cloned upstream head. */
  async function fixDiff(cwd: string): Promise<string> {
    await sh('git', ['add', '-A'], cwd);
    return sh('git', ['diff', '--cached', 'origin/HEAD'], cwd);
  }

  function publishing(): { github: GitHub; sonar: SonarClient } {
    if (!options.github || !options.sonar) throw new Error('GITHUB_TOKEN, SONAR_TOKEN and SONAR_ORG are needed to publish a fix');
    return { github: options.github, sonar: options.sonar };
  }

  /**
   * One sonar-scanner run in `cwd` (with SONAR_TOKEN, alone in the heavy lane), then the wait for its background
   * task; a bridge that did not start gets one more try after a pause.
   */
  async function analyse(cwd: string, target: ScanTarget): Promise<CeTask> {
    const submittedAfter = new Date();
    let output = await scanOnce(cwd, target);
    if (output && isBridgeFailure(output)) {
      options.log?.write('gatekeeper', `sonar bridge did not start; one more try in ${BRIDGE_RETRY_MS / 1000}s`, { event: 'sonar.bridge.retry' });
      await (options.pause ?? pause)(BRIDGE_RETRY_MS);
      output = await scanOnce(cwd, target);
    }
    if (output) throw new Error(output);
    return publishing().sonar.waitForAnalysis(target.projectKey, { pullRequest: target.pullRequest?.key, submittedAfter });
  }

  /** The scanner once, its bridge heap sized from the memory free once the lane is ours; the failure, if any. */
  function scanOnce(cwd: string, target: ScanTarget): Promise<string | undefined> {
    return heavy(async () => {
      const scan = scannerCommand({ ...target, maxSpaceMb: scannerMaxSpace((options.freeMemory ?? freemem)()) });
      const result = await run({ command: scan.command, args: scan.args, env: scan.env, cwd, keepSecrets: true });
      return result.exitCode === 0 ? undefined : scannerFailure(result.exitCode, `${result.stdout}\n${result.stderr}`);
    });
  }

  /** Without GITHUB_TOKEN and SonarQube the gate ends after its local checks: no pull request, no quality gate. */
  function noTokens(job: RepoJob, checked: Checked, diff: string): GateVerdict {
    say('gatekeeper', job)(NO_TOKENS, { event: 'gate.no-tokens' });
    return { action: 'refuse', rule: 'no-tokens', reason: `the local checks passed; ${NO_TOKENS}`, files: diffStat(diff), gatePath: checked.gatePath, qualityGate: null, ...alreadyFailingOf(checked) };
  }

  const describeTask = (task: CeTask) => `analysis ${task.status}`;

  /** Our fork and its public SonarQube Cloud project, created when missing (both keyed in the ledger). */
  async function sonarFork(job: RepoJob): Promise<{ fork: string; projectKey: string }> {
    const { github, sonar } = publishing();
    const fork = await github.ensureFork(job.repo);
    const projectKey = sonarProjectKey(sonar.organization, fork);
    const created = `sonar-project:${projectKey}`;
    if (!options.ledger.has(created)) options.ledger.mark(created, await sonar.createProject(sonar.organization, projectKey, fork));
    return { fork, projectKey };
  }

  /**
   * The baseline analysis of the default branch over the same files as the pull request's (a durable unit per commit
   * and file set), so the comparison is fair and small; the gate still judges the pull request's new code.
   */
  async function sonarBaseline(job: RepoJob, projectKey: string, inclusions: string[], testFiles: string[]): Promise<void> {
    const dir = repoDir(job);
    const at = `${projectKey}@${shortHash(inclusions.join('\n'))}`;
    const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'sonar-baseline', commit: await commitOf(dir), at, label: 'the SonarQube baseline analysis' };
    await once(unit, () => analyse(dir, { projectKey, organization: publishing().sonar.organization, inclusions, testFiles }), { describe: describeTask });
  }

  /** The fork's project for Tirion's task; the fix goes on without SonarQube when it cannot be set up. */
  async function fixerProjectKey(job: RepoJob): Promise<string | undefined> {
    try {
      return (await sonarFork(job)).projectKey;
    } catch (error) {
      say('fixer', job)(`no SonarQube project for Tirion (${error instanceof Error ? error.message : String(error)})`, { event: 'sonar.unavailable' });
      return undefined;
    }
  }

  /** Commit what the worktree holds (if anything) and push it to the fix's branch on our fork; the pushed commit. */
  async function pushFix(cwd: string, fork: string, branch: string, message: string): Promise<string> {
    if ((await sh('git', ['status', '--porcelain'], cwd)).trim()) {
      await sh('git', ['-c', 'user.name=Time Bomb Night', '-c', 'user.email=night@localhost', 'commit', '-m', message], cwd);
    }
    return publishing().github.pushBranch(cwd, fork, branch);
  }

  /**
   * The analysis of one pushed commit of the pull request (a durable unit), with the coverage of the fix's source
   * changes when it could be collected; then its gate and new issues.
   */
  async function analysePullRequest(job: RepoJob, cwd: string, pub: Published, sha: string, diff: string): Promise<SonarFindings> {
    const { sonar } = publishing();
    const label = `the SonarQube analysis of pull request #${pub.pr.number}`;
    const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'sonar-pr', commit: sha, at: `${pub.projectKey}#${pub.pr.number}`, label };
    const target = { projectKey: pub.projectKey, organization: sonar.organization, pullRequest: pub.pullRequest, inclusions: pub.inclusions, testFiles: pub.testFiles };
    const reports = `${cwd}.coverage`;
    const work = async () => {
      try {
        const coverage = await coverageOf(job, cwd, diff, reports);
        return await analyse(cwd, { ...target, ...(coverage && { coverage }) });
      } finally {
        rmSync(reports, { recursive: true, force: true });
      }
    };
    await once(unit, work, { describe: describeTask });
    return readFindings(sonar, pub.projectKey, pub.pullRequest.key);
  }

  /**
   * A fix that changes source files: the suite once more at today in `cwd` under a coverage tool (src/coverage.ts), its
   * report in `dir` next to the worktree (never inside it: the gate diffs everything there). Undefined when the fix
   * changes only test files, or when no report came out (logged; the scan goes on without coverage).
   */
  async function coverageOf(job: RepoJob, cwd: string, diff: string, dir: string): Promise<CoverageReport | undefined> {
    if (!diffStat(diff).some((file) => !isTestPath(file.path))) return undefined;
    rmSync(dir, { recursive: true, force: true });
    const covered = coverageRun(suite(job, cwd), dir);
    const why = covered ? await coverageFailure(covered, cwd) : 'no coverage tool fits the suite';
    const note = say('gatekeeper', job);
    if (covered && !why) {
      note(`coverage for SonarQube collected: ${covered.report.path}`, { event: 'sonar.coverage', report: covered.report.path });
      return covered.report;
    }
    note(`no coverage for SonarQube, the scan goes on without it: ${why}`, { event: 'sonar.coverage.missing', reason: why });
    return undefined;
  }

  /** The suite under its coverage tool; why it left no report, or undefined when it did. */
  async function coverageFailure(covered: CoverageRun, cwd: string): Promise<string | undefined> {
    try {
      const result = await runOthers({ command: covered.command, shell: true, cwd, timeoutMs: suiteTimeoutMs(env) });
      if (existsSync(covered.report.path)) return undefined;
      const how = result.timedOut ? `timed out after ${suiteTimeoutMs(env) / 1000}s` : `exit ${result.exitCode}`;
      const tail = `${result.stdout}\n${result.stderr}`.trim().slice(-300);
      return `the coverage run left no ${covered.report.path} (${how})${tail ? `: ${tail}` : ''}`;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Push the fix, open its pull request on our fork, analyse it once per pushed commit and read its quality gate and new
   * issues, then put that status into the pull request's body (before any merge).
   */
  async function publish(job: RepoJob, cwd: string, group: DatedGroup, diff: string, checked: Checked, explanation: string): Promise<Published> {
    const { github, sonar } = publishing();
    const { fork, projectKey } = await sonarFork(job);
    const testFile = filesOf(job, group)?.[0] ?? '';
    const inclusions = scanFiles(diff, testFile);
    const testFiles = inclusions.filter((file) => file === testFile || isTestPath(file));
    await sonarBaseline(job, projectKey, inclusions, testFiles);
    const branch = fixBranch(job.repo, group.id);
    const name = groupLabel(group);
    const sha = await pushFix(cwd, fork, branch, `Fix time bomb in ${name}`);
    const base = (await sh('git', ['rev-parse', '--abbrev-ref', 'origin/HEAD'], cwd)).trim().replace(/^origin\//, '');
    const { gatePath, runs, speed } = checked;
    const text = (link?: QualityGateLink, sonarRounds: SonarRound[] = [], sonarSkipped?: string) =>
      prBody({ group, explanation, files: diffStat(sonarRounds.at(-1)?.diff ?? diff), gatePath, runs, speed, qualityGate: link, sonarRounds, sonarSkipped });
    // The pull request's first body has no quality gate yet: its SonarQube page needs the pull request's number.
    const pr = await github.ensurePullRequest(fork, branch, base, `Fix time bomb: ${name}`, text());
    const pullRequest = { key: String(pr.number), branch, base };
    const url = sonar.pullRequestUrl(projectKey, pullRequest.key);
    const body = (findings?: SonarFindings, sonarRounds?: SonarRound[], sonarSkipped?: string) =>
      text(findings && { status: findings.gate, url, conditions: findings.conditions }, sonarRounds, sonarSkipped);
    const pub: Published = { fork, pr, projectKey, pullRequest, inclusions, testFiles, body, sonarProject: sonar.projectUrl(projectKey), findings: { gate: 'NONE', conditions: [], issues: [] } };
    pub.findings = await analysePullRequest(job, cwd, pub, sha, diff);
    await github.updatePullRequestBody(fork, pr.number, body(pub.findings));
    return pub;
  }

  /**
   * One SonarQube round: the worktree holds the fix after the previous round, Tirion fixes what SonarQube flagged, then
   * stages a to d on the new diff, a push to the same pull request and a fresh analysis of that commit.
   */
  async function solveRound(job: RepoJob, cwd: string, group: DatedGroup, before: Record<string, TestResults>, pub: Published, start: string, found: SonarFindings, round: number): Promise<RoundResult> {
    if (!options.fixer && !tirionInstalled(env)) return { problems: [NO_TIRION], rule: 'no-change' };
    await reapply(job, group, start);
    const result = await heavy(() => runFixer(solveTask(job.repo, found, POLICY_TEXT), { worktree: cwd, runner: options.fixer, runAs: options.night }));
    const diff = await fixDiff(cwd);
    if (diff === start) return { problems: [`Tirion changed no file in SonarQube round ${round}: ${result.finalText.trim().slice(0, 200)}`], rule: 'no-change' };
    const checked = await checks(job, cwd, group, before, diff);
    if (checked.problems.length) return { problems: checked.problems, rule: checked.rule };
    const sha = await pushFix(cwd, pub.fork, pub.pullRequest.branch, `Fix SonarQube issues in ${groupLabel(group)} (round ${round})`);
    return { commit: sha, diff, after: await analysePullRequest(job, cwd, pub, sha, diff) };
  }

  /**
   * The SonarQube rounds after the first analysis (src/solve.ts). Rounds finished before a stop are read back; the
   * branch is then pushed again with the last round's diff, since publishing put the first fix back on it.
   */
  async function solve(job: RepoJob, cwd: string, group: DatedGroup, before: Record<string, TestResults>, diff: string, pub: Published): Promise<SolveResult> {
    const solved = await solveLoop({
      once,
      repo: job.repo,
      group: group.id,
      commit: shortHash(diff),
      findings: pub.findings,
      work: (round, found, previous) => solveRound(job, cwd, group, before, pub, previous?.diff ?? diff, found, round),
      log: say('gatekeeper', job),
    });
    const last = solved.rounds.at(-1)?.diff;
    if (last && (await fixDiff(cwd)) !== last) {
      await reapply(job, group, last);
      await pushFix(cwd, pub.fork, pub.pullRequest.branch, `Fix SonarQube issues in ${groupLabel(group)}`);
    }
    if (solved.rounds.length || solved.skipped) {
      await publishing().github.updatePullRequestBody(pub.fork, pub.pr.number, pub.body(solved.findings, solved.rounds, solved.skipped));
    }
    return solved;
  }


  const tools: CrewTools = {
    async traveller(job) {
      const dir = await checkout(job);
      if (typeof dir !== 'string') return cannotRun(dir.skipped);
      const commit = await commitOf(dir);
      options.ledger.mark(testedKey(job.repo), commit);
      let travel = await travelOnce(job, dir, commit);
      while (travel.cannotRun && (await fellBack(job, travel))) travel = await travelOnce(job, dir, commit);
      if (travel.cannotRun) return cannotRun(travel.cannotRun);
      const first: Record<string, TestResults> = {};
      for (const r of travel.runs) if (r.results && !first[r.at]) first[r.at] = r.results;
      const before = withFaketime(first, travel.faketime);
      const summary = travelSummary(groupBombs(travel.bombs, before));
      const dismissed = travel.dismissed ?? [];
      return { bombs: travel.bombs, flaky: travel.flaky, brokenDates: travel.brokenDates, before, summary, ...(dismissed.length && { dismissed }) };
    },

    /** Day-precise binary search between the group's last passing run date and its first failing one, on its files only. */
    async bisect(job, group) {
      await restoredClone(job, 'bisector');
      const now = (options.now ?? (() => new Date()))();
      const start = group.passesAt === TODAY ? now : new Date(group.passesAt);
      const fails = await prober(job, group);
      try {
        const first = await firstFailingDay(start, new Date(group.failsAt), (at) => fails(at, 'probe'));
        return await accepted(job, group, first, now, fails);
      } catch (error) {
        if (!(error instanceof NoProbeResults)) throw error;
        const kept = notNarrowed(group.failsAt, error.message);
        say('bisector', job)(`${groupLabel(group)}: ${kept.notNarrowed}; keeping the traveller's date ${dayOf(group.failsAt)}`, { event: 'bisect.not-narrowed', groupId: group.id, reason: error.message });
        return kept;
      }
    },

    /**
     * True when the group's stored first failing date came from a probe that gave no results and no whole-suite run
     * of that probe gave any: an older bisect counted it as failing.
     */
    async probedWithoutResults(job, group) {
      if (group.notNarrowed) return false;
      await restoredClone(job, 'bisector');
      const commit = await commitOf(repoDir(job));
      const saved = (files: string[] | undefined) => {
        const unit: Unit = { role: 'bisector', repo: job.repo, kind: 'probe', commit, at: group.firstFailingDate, files, label: '' };
        const record = options.ledger.record<{ value?: TestResults | null; cleared?: string }>(unitKey(unit));
        return record && !record.cleared ? record.value : undefined;
      };
      const narrowed = [group.file ? [group.file] : undefined, filesOf(job, group)].filter((files) => files);
      return narrowed.some((files) => saved(files) === null) && !saved(undefined);
    },

    /** `fresh`: Tirion starts from a fresh worktree on the base, not on an earlier attempt's changes. */
    async fix(job, group, diagnosis, handBack, attempt, fresh) {
      await restoredClone(job, 'fixer');
      const work = async () => {
        if (fresh) await reapply(job, group, '');
        return tirion(job, group, diagnosis, handBack);
      };
      return (await fixOnce(job, group, attempt, work)).summary;
    },

    /** Stages a to d on the fix (put back first if it was made before a stop), then (e) the pull request and its quality gate. */
    async gate(job, group, before, attempt): Promise<GateVerdict> {
      await restoredClone(job, 'gatekeeper');
      const dir = worktree(job, group);
      const { diff, explanation = '' } = await fixOnce(job, group, attempt, async () => ({ summary: 'the worktree as the gate found it', explanation: '' }));
      if (!diff.trim()) return noChange(explanation);
      const checked = await checks(job, dir, group, before, diff);
      if (!checked.problems.length && !(options.github && options.sonar)) return noTokens(job, checked, diff);
      const published = checked.problems.length ? undefined : await publish(job, dir, group, diff, checked, explanation);
      const solved = published && (await solve(job, dir, group, before, diff, published));
      const qualityGate = solved?.findings.gate ?? null;
      const verdict = solved && (solved.rounds.length || solved.skipped) ? solvedVerdict(solved) : undefined;
      const decision = verdict ?? decide({ problems: checked.problems, qualityGate, attempt });
      if (decision.action === 'merge' && published) await options.github?.mergePullRequest(published.fork, published.pr.number);
      const solvedRule = verdict?.action === 'refuse' ? verdict.rule : undefined;
      const rule = decision.action === 'merge' ? undefined : (solvedRule ?? checked.rule ?? refusalRule([], []));
      const sonarFixed = solved ? solvedIssues(solved.rounds) : [];
      const sonar = solved?.rounds.length ? { sonarRounds: solved.rounds.length, sonarFixed } : {};
      const { gatePath } = checked;
      return { ...decision, rule, files: diffStat(diff), gatePath, pr: published?.pr, qualityGate, sonarProject: published?.sonarProject, ...sonar, ...alreadyFailingOf(checked) };
    },

    /** Clears the gate runs of the saved fix of this attempt, then gates that diff again; undefined when there is none. */
    async regate(job, group, before, attempt) {
      await restoredClone(job, 'gatekeeper');
      const saved = options.ledger.record<{ value?: SavedFix }>(unitKey(await fixUnit(job, group, attempt)))?.value;
      if (!saved) return undefined;
      const fix = shortHash(saved.diff);
      const run = gateRun(saved.diff, group, fix);
      const fileRuns = filesOf(job, group) ? [group.firstFailingDate, TODAY].flatMap((date) => withWholeSuite(groupUnit(job, group, fix, date))) : [];
      const units = [...fileRuns, ...gateDates(group, before).map((date) => gateUnit(job, group, run, date))];
      const cleared = units.filter((unit) => clearUnit(options.ledger, unit, REOPENED)).length;
      const message = `re-opened the gate of ${groupLabel(group)}: ${cleared} gate run(s) cleared, Tirion's saved diff gated again`;
      say('gatekeeper', job)(message, { event: 'regate.cleared', groupId: group.id, cleared });
      return tools.gate(job, group, before, attempt);
    },

    /**
     * A group found under the Node offset by an earlier run: its tests at its first failing date under libfaketime, then
     * at each later run date until one fails there (confirmed from that date); none fails: dismissed.
     */
    async confirm(job, group) {
      if (suite(job, repoDir(job)).clock !== 'node') return undefined;
      const unconfirmed = faketimeMissing(env);
      if (unconfirmed) return { unconfirmed };
      await restoredClone(job, 'traveller');
      const dir = repoDir(job);
      const options = travelOptions(job, await commitOf(dir));
      const later = job.dates.filter((d) => Date.parse(d) > Date.parse(group.firstFailingDate));
      let first: FaketimeCheck | undefined;
      for (const date of [group.firstFailingDate, ...later]) {
        const check = await faketimeCheck(suite(job, dir), date, group.testIds, options);
        first ??= check;
        if (group.testIds.some((id) => failsUnderFaketime(check, id))) {
          return { confirmedBy: 'libfaketime' as const, reproduce: check.faketimeCommand, firstFailingDate: date };
        }
      }
      return { dismissed: dismissal(first as FaketimeCheck, group.file, group.firstFailingDate, group.testIds) };
    },
  };
  return tools;

  /**
   * The Bisector's probe of the group's files at a date: true when one of its tests fails. A probe without results
   * runs once more on the whole suite; still none: NoProbeResults (never counted as failing).
   */
  async function prober(job: RepoJob, group: BombGroup) {
    const commit = await commitOf(repoDir(job));
    const files = filesOf(job, group);
    const failsIn = (results: TestResults | null) => group.testIds.filter((id) => results?.[id] !== 'pass');
    const describe = (results: TestResults | null) => (results ? `${failsIn(results).length} of ${group.testIds.length} test(s) of ${groupLabel(group)} fail` : 'no results');
    const how = { probe: '', 'probe-again': ' again', faketime: ' under libfaketime' };
    return async (at: Date, kind: keyof typeof how): Promise<boolean> => {
      const day = dayOf(at.toISOString());
      const clock = kind === 'faketime' ? { clock: 'faketime' as const } : {};
      const unit: Unit = { role: 'bisector', repo: job.repo, kind: kind === 'faketime' ? 'probe' : kind, commit, at: at.toISOString(), files, ...clock, label: `the probe of ${groupLabel(group)} at ${day}${how[kind]}` };
      const { value } = await wholeSuiteOnce(job, unit, (u) => resultsOnce(job, u, repoDir(job), describe), (r) => r);
      if (!value) throw new NoProbeResults(`no results at ${day} from ${groupLabel(group)} nor from the whole suite`);
      return failsIn(value).length > 0;
    };
  }

  /**
   * The bisect's first failing day, checked: within NEAR_MS of now it is probed once more (a bomb failing at every
   * future date is suspicious), and a confirmed group's first day must also fail under libfaketime.
   */
  async function accepted(job: RepoJob, group: BombGroup, first: Date, now: Date, fails: Awaited<ReturnType<typeof prober>>): Promise<Bisected> {
    if (first.getTime() === Date.parse(group.failsAt)) return { firstFailingDate: group.failsAt };
    const day = dayOf(first.toISOString());
    if (first.getTime() - now.getTime() <= NEAR_MS) {
      const again = await fails(first, 'probe-again');
      const what = again ? `it failed again: ${CLOCK_SENSITIVE}` : 'it passed this time';
      say('bisector', job)(`${groupLabel(group)}: first failing date ${day} is within 2 days of now; probed it once more: ${what}`, { event: 'bisect.near', groupId: group.id, again });
      if (!again) return notNarrowed(group.failsAt, `the probe at ${day} failed, then passed when run again`);
      return { firstFailingDate: first.toISOString(), clockSensitive: clockSensitive(job, group, first) };
    }
    // The Node offset finds the day fast; a confirmed group's first day must also fail under libfaketime.
    if (!group.confirmedBy || (await fails(first, 'faketime'))) return { firstFailingDate: first.toISOString() };
    return { firstFailingDate: group.failsAt };
  }

  /** The dismissal of a group that fails at any date after today, with its probe's commands at its first failing day. */
  function clockSensitive(job: RepoJob, group: BombGroup, first: Date): Dismissal {
    const { command } = suite(job, repoDir(job), filesOf(job, group));
    const [nodeCommand, faketimeCommand] = (['node', 'faketime'] as const).map((mode) => clockCommandLine(command, first, mode, env));
    return { file: group.file, date: first.toISOString(), testIds: group.testIds, nodeCommand, faketimeCommand, reason: CLOCK_SENSITIVE };
  }

  /** Tirion's run on one group in its worktree; returns a short summary and Tirion's own words about the fix. */
  async function tirion(job: RepoJob, group: DatedGroup, diagnosis: string, handBack?: string): Promise<TirionNote> {
      const dir = worktree(job, group);
      await prepareWorktree(repoDir(job), dir, fixBranch(job.repo, group.id), run);
      if (!options.fixer && !tirionInstalled(env)) {
        say('fixer', job)(NO_TIRION, { event: 'tirion.missing' });
        return { summary: NO_TIRION, explanation: NO_TIRION };
      }
      await install(job, dir, 'fixer');
      const files = filesOf(job, group);
      const failing = suite(job, dir, files, clockOf(group).clock);
      const task = fixerTask({
        repo: job.repo,
        testIds: group.testIds,
        files: files ?? [],
        firstFailingDate: group.firstFailingDate,
        failingCommand: clockCommandLine(failing.command, new Date(group.firstFailingDate), failing.clock ?? 'faketime', env),
        diagnosis,
        failureOutput: group.output,
        sonarProjectKey: await fixerProjectKey(job),
        handBack,
      });
      const result = await heavy(() => runFixer(task, { worktree: dir, runner: options.fixer, runAs: options.night }));
      const explanation = result.finalText.trim().slice(0, EXPLANATION_CHARS);
      return { summary: `${result.status} (${result.outcome}): ${result.finalText.slice(0, 200)}`, explanation };
  }

  /**
   * The fix of one group and attempt as a durable unit: its diff against the base and Tirion's summary, keyed by repo,
   * commit, group and attempt. Done before a stop, its diff is put back into a fresh worktree and Tirion is not run again.
   */
  async function fixUnit(job: RepoJob, group: DatedGroup, attempt: number): Promise<Unit> {
    return { role: 'fixer', repo: job.repo, kind: 'fix', commit: await commitOf(repoDir(job)), at: `${group.id}#${attempt}`, label: `the fix of ${group.id}` };
  }

  async function fixOnce(job: RepoJob, group: DatedGroup, attempt: number, work: () => Promise<TirionNote>): Promise<SavedFix> {
    const unit = await fixUnit(job, group, attempt);
    let ran = false;
    const made = async () => {
      ran = true;
      const note = await work();
      return { diff: await fixDiff(worktree(job, group)), ...note };
    };
    const reused = () => `${group.id} fixed before the stop, diff re-applied, Tirion not run again`;
    const fix = await once(unit, made, { describe: (f) => f.summary, reused });
    if (!ran) await reapply(job, group, fix.diff);
    return fix;
  }

  /** A fresh worktree on the base with the saved diff applied, unless the worktree already holds exactly that diff. */
  async function reapply(job: RepoJob, group: DatedGroup, diff: string): Promise<void> {
    const dir = worktree(job, group);
    const repo = repoDir(job);
    await dropStaleWorktree(repo, dir, run);
    if (existsSync(dir) && (await fixDiff(dir)) === diff) return;
    await run({ command: 'git', args: ['worktree', 'remove', '--force', dir], cwd: repo });
    rmSync(dir, { recursive: true, force: true });
    await sh('git', ['worktree', 'prune'], repo);
    await sh('git', ['worktree', 'add', '-B', fixBranch(job.repo, group.id), dir, 'origin/HEAD'], repo);
    if (diff.trim()) {
      const patch = `${dir}.patch`;
      writeFileSync(patch, diff);
      await sh('git', ['apply', '--index', patch], dir);
      rmSync(patch, { force: true });
    }
    await install(job, dir, 'fixer');
  }
}

interface TirionNote {
  summary: string;
  /** Tirion's final words: what it changed, or why it changed nothing. */
  explanation: string;
}

interface SavedFix {
  diff: string;
  summary: string;
  /** Unset in a fix recorded by an older version. */
  explanation?: string;
}
