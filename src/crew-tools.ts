// The real code behind the crew's tool steps: clock.ts, bisect.ts, tirion.ts, gatekeeper.ts, github.ts, sonar.ts.
// Every side effect is either repeatable (clone/worktree reuse) or keyed in the ledger (github.ts, units.ts).
// Installs and suites run as the "runner" account and Tirion as "night" when those are given; git runs as us.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { firstFailingDay } from './bisect.ts';
import { TODAY, clockCommandLine, clockMode, narrowSuite, runSuite, suiteTimeoutMs, timeTravel, type ClockOptions, type SuiteOnce, type SuiteSpec, type TestResults } from './clock.ts';
import type { CrewTools, DatedGroup, GateVerdict, RepoJob, TravelReport } from './crew.ts';
import { detectSuite, isNodeSuite, type Detection, type SuitePlan } from './detect.ts';
import { decide, gateDates, groupProblems, policyProblems, suiteProblems } from './gatekeeper.ts';
import { groupBombs, groupLabel, travelSummary, type BombGroup } from './groups.ts';
import { GitHub } from './github.ts';
import { safeName, type Ledger } from './ledger.ts';
import { duration, type RunLog } from './log.ts';
import { checkPolicy, parseDiff } from './policy.ts';
import { heavyLane, runProcess, type Account, type Lane, type ProcessRunner } from './process.ts';
import { DATE_RISK_RULES, SonarClient, scannerCommand, scannerFailure, sonarProjectKey, type CeTask, type ScanTarget } from './sonar.ts';
import { fixBranch, fixerTask, prepareWorktree, runFixer, testSlug, type FixerRunner } from './tirion.ts';
import { shortHash, unitsOnce, type Unit } from './units.ts';

/** The files an install depends on: the same ones (and command) in the same folder need no second install. */
const INSTALL_INPUTS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'pyproject.toml', 'poetry.lock', 'uv.lock', 'requirements.txt', 'setup.py', 'setup.cfg'];

function installHash(dir: string, command: string): string {
  const inputs = INSTALL_INPUTS.filter((name) => existsSync(join(dir, name))).map((name) => `${name}\n${readFileSync(join(dir, name), 'utf8')}`);
  return shortHash([command, ...inputs].join('\n'));
}

const dayOf = (date: string) => (date === TODAY ? 'today' : date.slice(0, 10));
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
}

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

/** The traveller's report for a repo whose suite does not run here: nothing to compare, the reason kept. */
function cannotRun(reason: string): TravelReport {
  return { bombs: [], flaky: [], brokenDates: [], before: {}, summary: `the suite does not run here: ${reason}`, cannotRun: reason };
}

export function realTools(options: RealToolsOptions): CrewTools {
  const run = options.run ?? runProcess;
  const heavy = options.heavy ?? heavyLane;
  /** Other people's code: installs and suites, one at a time with the scanner and Tirion. */
  const runOthers: ProcessRunner = (request) => heavy(() => run(options.runner ? { ...request, runAs: options.runner } : request));
  const env = options.env ?? process.env;
  const clock: ClockOptions = { run: runOthers, env };
  const once = unitsOnce(options.ledger, options.log, options.now);
  const workDir = resolve(options.workDir ?? 'work');
  const repoDir = (job: RepoJob) => join(workDir, safeName(job.repo));
  const venv = (job: RepoJob) => join(workDir, 'venvs', safeName(job.repo));
  const worktree = (job: RepoJob, group: BombGroup) => join(workDir, 'fixes', safeName(job.repo), testSlug(group.id));
  const filesOf = (group: BombGroup) => (group.file ? [group.file] : undefined);
  const say = (role: string, job: RepoJob) => (message: string, data: Record<string, unknown>) =>
    options.log?.write(role, `${job.repo}: ${message}`, { repo: job.repo, ...data });

  /** The fleet entry's own suite, else the detected one; kept in the ledger so every step and resume uses the same. */
  function detection(job: RepoJob): Detection {
    if (job.test && job.format) {
      return { plan: { language: job.language ?? 'unknown', install: job.install ?? '', test: job.test, format: job.format, resultFile: job.resultFile } };
    }
    const key = `detect:${job.repo}`;
    if (!options.ledger.has(key)) options.ledger.mark(key, detectSuite(repoDir(job), { venv: venv(job) }));
    return options.ledger.get(key) as Detection;
  }

  function plan(job: RepoJob): SuitePlan {
    const detected = detection(job);
    if (!detected.plan) throw new Error(`cannot tell how to test ${job.repo}: ${detected.reason}`);
    return detected.plan;
  }

  /** The whole suite, or only `files` (appended to the test command, as the confirmation run does). */
  const suite = (job: RepoJob, cwd: string, files?: string[]): SuiteSpec => {
    const { test, format, resultFile } = plan(job);
    const spec = { command: test, cwd, format, resultFile, clock: clockMode(isNodeSuite({ format }), env) };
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

  /** One install per folder and lockfile, again only when its node_modules or virtual environment is gone. */
  async function install(job: RepoJob, dir: string, role: string): Promise<void> {
    const command = plan(job).install;
    if (!command) return;
    const unit: Unit = { role, repo: job.repo, kind: 'install', commit: installHash(dir, command), at: dir, label: 'the install' };
    const present = () => ['node_modules', '.venv'].some((name) => existsSync(join(dir, name))) || existsSync(venv(job));
    await once(unit, () => runInstall(job, dir, role, command), { describe: () => 'same lockfile, dependencies present', stillValid: present });
  }

  /** Install with the real clock and the scrubbed environment (other people's code never sees our secrets). */
  async function runInstall(job: RepoJob, dir: string, role: string, command: string): Promise<true> {
    const note = say(role, job);
    note(`installing dependencies (${command.slice(0, 80)})`, { event: 'install.start' });
    const started = Date.now();
    const installed = await runOthers({ command, shell: true, cwd: dir, timeoutMs: suiteTimeoutMs(env) });
    const durationMs = Date.now() - started;
    const done = installed.exitCode === 0 ? 'installed' : `install failed (exit ${installed.exitCode})`;
    note(`${done} in ${duration(durationMs)}`, { event: 'install.finish', durationMs, exitCode: installed.exitCode });
    if (installed.exitCode !== 0) throw new Error(`install failed: ${`${installed.stdout}${installed.stderr}`.trim().slice(-500)}`);
    return true;
  }

  /** Shallow clone (skipped when present); the detection's reason when the crew cannot tell how to test it. */
  async function checkout(job: RepoJob): Promise<string | { skipped: string }> {
    const dir = repoDir(job);
    if (!existsSync(dir)) await sh('git', ['clone', '--depth', '1', job.cloneUrl ?? `https://github.com/${job.repo}.git`, dir]);
    const detected = detection(job);
    if (!detected.plan) return { skipped: detected.reason };
    await install(job, dir, 'traveller');
    return dir;
  }

  /** The suite's results at one date (only the unit's files when it has some), run once per unit (a probe or a gate run). */
  function resultsOnce(job: RepoJob, unit: Unit, cwd: string, describe: (results: TestResults | null) => string): Promise<TestResults | null> {
    const at = unit.at === TODAY ? undefined : new Date(unit.at);
    const work = async () => {
      const run = await runSuite(suite(job, cwd, unit.files), at, clock);
      if (run.clock) say(unit.role, job)(`${unit.label}: clock: ${run.clock}`, { event: 'suite.clock', at: run.at, clock: run.clock });
      return run.results ?? null;
    };
    return once(unit, work, { describe });
  }

  /** The gate's full-suite runs on the fix (keyed by the hash of its diff) at these dates; a run without results is left out. */
  async function suiteAt(job: RepoJob, cwd: string, dates: string[], fix: string, after: Record<string, TestResults>): Promise<void> {
    for (const date of dates) {
      const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'gate', commit: fix, at: date, label: `the gate run at ${dayOf(date)}` };
      const results = await resultsOnce(job, unit, cwd, failedCount);
      if (results) after[date] = results;
    }
  }

  /**
   * Rule a, cheapest check first: the group's own files at its first failing date, then the full suite at today, that
   * date and the run dates that had failures, then the full suite at the other run dates. The first stage with a
   * problem ends the checks.
   */
  async function suiteChecks(job: RepoJob, cwd: string, group: DatedGroup, before: Record<string, TestResults>, fix: string): Promise<string[]> {
    const date = group.firstFailingDate;
    const files = filesOf(group);
    if (files) {
      const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'gate-group', commit: fix, at: date, files, label: `the gate run of ${groupLabel(group)} at ${dayOf(date)}` };
      const problems = groupProblems(await resultsOnce(job, unit, cwd, failedCount), group.testIds, date);
      if (problems.length) return problems;
    }
    const after: Record<string, TestResults> = {};
    for (const dates of Object.values(gateDates(before, date))) {
      await suiteAt(job, cwd, dates, fix, after);
      const problems = suiteProblems(before, after, group.testIds, dates);
      if (problems.length) return problems;
    }
    return [];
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

  /** One sonar-scanner run in `cwd` (with SONAR_TOKEN, never beside a suite), then the wait for its background task. */
  async function analyse(cwd: string, target: ScanTarget): Promise<CeTask> {
    const submittedAfter = new Date();
    const scan = scannerCommand(target);
    const result = await heavy(() => run({ command: scan.command, args: scan.args, env: scan.env, cwd, keepSecrets: true }));
    if (result.exitCode !== 0) throw new Error(scannerFailure(result.exitCode, `${result.stdout}\n${result.stderr}`));
    return publishing().sonar.waitForAnalysis(target.projectKey, { pullRequest: target.pullRequest?.key, submittedAfter });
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
  async function sonarBaseline(job: RepoJob, projectKey: string, inclusions: string[]): Promise<void> {
    const dir = repoDir(job);
    const at = `${projectKey}@${shortHash(inclusions.join('\n'))}`;
    const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'sonar-baseline', commit: await commitOf(dir), at, label: 'the SonarQube baseline analysis' };
    await once(unit, () => analyse(dir, { projectKey, organization: publishing().sonar.organization, inclusions }), { describe: describeTask });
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

  /** Push the fix, open its pull request on our fork, analyse it once per pushed commit and read its quality gate. */
  async function publish(job: RepoJob, cwd: string, group: DatedGroup, diff: string) {
    const { github, sonar } = publishing();
    const { fork, projectKey } = await sonarFork(job);
    const inclusions = scanFiles(diff, group.file);
    await sonarBaseline(job, projectKey, inclusions);
    const branch = fixBranch(job.repo, group.id);
    const name = groupLabel(group);
    if ((await sh('git', ['status', '--porcelain'], cwd)).trim()) {
      await sh('git', ['-c', 'user.name=Time Bomb Night', '-c', 'user.email=night@localhost', 'commit', '-m', `Fix time bomb in ${name}`], cwd);
    }
    const base = (await sh('git', ['rev-parse', '--abbrev-ref', 'origin/HEAD'], cwd)).trim().replace(/^origin\//, '');
    const sha = await github.pushBranch(cwd, fork, branch);
    const tests = group.testIds.map((id) => `- \`${id}\``).join('\n');
    const body = `These tests of ${name} fail from ${group.firstFailingDate}:\n${tests}\n\nFixed by Tirion, checked by the Gatekeeper.`;
    const pr = await github.ensurePullRequest(fork, branch, base, `Fix time bomb: ${name}`, body);
    const pullRequest = { key: String(pr.number), branch, base };
    const label = `the SonarQube analysis of pull request #${pr.number}`;
    const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'sonar-pr', commit: sha, at: `${projectKey}#${pr.number}`, label };
    await once(unit, () => analyse(cwd, { projectKey, organization: sonar.organization, pullRequest, inclusions }), { describe: describeTask });
    const gate = await sonar.qualityGateStatus(projectKey, { pullRequest: pullRequest.key });
    return { fork, pr, qualityGate: gate.status, sonarProject: sonar.projectUrl(projectKey) };
  }

  return {
    async traveller(job) {
      const dir = await checkout(job);
      if (typeof dir !== 'string') return cannotRun(dir.skipped);
      const commit = await commitOf(dir);
      const suiteOnce: SuiteOnce = (unit, work, describe) => once({ ...unit, role: 'traveller', repo: job.repo, commit }, work, { describe });
      const travel = await timeTravel(suite(job, dir), { ...clock, dates: job.dates, progress: say('traveller', job), once: suiteOnce });
      if (travel.cannotRun) return cannotRun(travel.cannotRun);
      const before: Record<string, TestResults> = {};
      for (const r of travel.runs) if (r.results && !before[r.at]) before[r.at] = r.results;
      const summary = travelSummary(groupBombs(travel.bombs, before));
      return { bombs: travel.bombs, flaky: travel.flaky, brokenDates: travel.brokenDates, before, summary };
    },

    /** Day-precise binary search between the group's last passing run date and its first failing one, on its files only. */
    async bisect(job, group) {
      const start = group.passesAt === TODAY ? (options.now ?? (() => new Date()))() : new Date(group.passesAt);
      const commit = await commitOf(repoDir(job));
      const files = filesOf(group);
      const failsIn = (results: TestResults | null) => group.testIds.filter((id) => results?.[id] !== 'pass');
      const describe = (results: TestResults | null) => `${failsIn(results).length} of ${group.testIds.length} test(s) of ${groupLabel(group)} fail`;
      const fails = async (at: Date) => {
        const day = dayOf(at.toISOString());
        const unit: Unit = { role: 'bisector', repo: job.repo, kind: 'probe', commit, at: at.toISOString(), files, label: `the probe of ${groupLabel(group)} at ${day}` };
        return failsIn(await resultsOnce(job, unit, repoDir(job), describe)).length > 0;
      };
      return (await firstFailingDay(start, new Date(group.failsAt), fails)).toISOString();
    },

    async fix(job, group, diagnosis, handBack) {
      const dir = worktree(job, group);
      await prepareWorktree(repoDir(job), dir, fixBranch(job.repo, group.id), run);
      await install(job, dir, 'fixer');
      const failing = suite(job, dir, filesOf(group));
      const task = fixerTask({
        repo: job.repo,
        testIds: group.testIds,
        files: filesOf(group) ?? [],
        firstFailingDate: group.firstFailingDate,
        failingCommand: clockCommandLine(failing.command, new Date(group.firstFailingDate), failing.clock ?? 'faketime', env),
        diagnosis,
        failureOutput: group.output,
        sonarProjectKey: await fixerProjectKey(job),
        handBack,
      });
      const result = await heavy(() => runFixer(task, { worktree: dir, runner: options.fixer, runAs: options.night }));
      return `${result.status} (${result.outcome}): ${result.finalText.slice(0, 200)}`;
    },

    /** Policy first (no suite run), then the suite checks cheapest first, then the pull request and its quality gate. */
    async gate(job, group, before, attempt): Promise<GateVerdict> {
      const dir = worktree(job, group);
      const diff = await fixDiff(dir);
      const policyIssues = policyProblems(checkPolicy(diff));
      const suiteIssues = policyIssues.length ? [] : await suiteChecks(job, dir, group, before, shortHash(diff));
      const problems = [...suiteIssues, ...policyIssues];
      const published = problems.length ? undefined : await publish(job, dir, group, diff);
      const decision = decide({ problems, qualityGate: published?.qualityGate ?? null, attempt });
      if (decision.action === 'merge' && published) await options.github?.mergePullRequest(published.fork, published.pr.number);
      const rule = decision.action === 'merge' ? undefined : refusalRule(suiteIssues, policyIssues);
      return { ...decision, rule, pr: published?.pr, qualityGate: published?.qualityGate ?? null, sonarProject: published?.sonarProject };
    },
  };
}
