// The real code behind the crew's tool steps: clock.ts, bisect.ts, tirion.ts, gatekeeper.ts, github.ts, sonar.ts.
// Every side effect is either repeatable (clone/worktree reuse) or keyed in the ledger (github.ts, units.ts).
// Installs and suites run as the "runner" account and Tirion as "night" when those are given; git runs as us.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { firstFailingDay } from './bisect.ts';
import { TODAY, faketimeCommandLine, runSuite, suiteTimeoutMs, timeTravel, type Bomb, type ClockOptions, type SuiteOnce, type SuiteSpec, type TestResults } from './clock.ts';
import type { CrewTools, DatedBomb, GateVerdict, RepoJob, TravelReport } from './crew.ts';
import { detectSuite, type Detection, type SuitePlan } from './detect.ts';
import { decide, policyProblems, suiteProblems } from './gatekeeper.ts';
import { GitHub } from './github.ts';
import { safeName, type Ledger } from './ledger.ts';
import { duration, type RunLog } from './log.ts';
import { checkPolicy } from './policy.ts';
import { runProcess, type Account, type ProcessRunner } from './process.ts';
import { DATE_RISK_RULES, SonarClient, scannerCommand, sonarProjectKey, type CeTask, type ScanTarget } from './sonar.ts';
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
}

/** The Scout's code part: open SonarQube date/time issues of a project, one line each. */
export async function dateRiskSignals(sonar: SonarClient, projectKey: string): Promise<string[]> {
  const issues = await sonar.searchIssues(projectKey, { rules: DATE_RISK_RULES });
  return issues.map((i) => `${i.rule} ${i.component}${i.line ? `:${i.line}` : ''} ${i.message}`);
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
  /** Other people's code: installs and suites. */
  const runOthers: ProcessRunner = (request) => run(options.runner ? { ...request, runAs: options.runner } : request);
  const env = options.env ?? process.env;
  const clock: ClockOptions = { run: runOthers, env };
  const once = unitsOnce(options.ledger, options.log, options.now);
  const workDir = resolve(options.workDir ?? 'work');
  const repoDir = (job: RepoJob) => join(workDir, safeName(job.repo));
  const venv = (job: RepoJob) => join(workDir, 'venvs', safeName(job.repo));
  const worktree = (job: RepoJob, testId: string) => join(workDir, 'fixes', safeName(job.repo), testSlug(testId));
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

  const suite = (job: RepoJob, cwd: string): SuiteSpec => {
    const { test, format, resultFile } = plan(job);
    return { command: test, cwd, format, resultFile };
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

  /** The suite's results at one date, run once per unit (a bisect probe or a gate run). */
  function resultsOnce(job: RepoJob, unit: Unit, cwd: string, describe: (results: TestResults | null) => string): Promise<TestResults | null> {
    const at = unit.at === TODAY ? undefined : new Date(unit.at);
    return once(unit, async () => (await runSuite(suite(job, cwd), at, clock)).results ?? null, { describe });
  }

  /** The gate's suite runs on the fix (keyed by the hash of its diff), at every date of `before`. */
  async function suiteAt(job: RepoJob, cwd: string, dates: string[], fix: string): Promise<Record<string, TestResults>> {
    const after: Record<string, TestResults> = {};
    for (const date of dates) {
      const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'gate', commit: fix, at: date, label: `the gate run at ${dayOf(date)}` };
      const results = await resultsOnce(job, unit, cwd, failedCount);
      if (results) after[date] = results;
    }
    return after;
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

  /** One sonar-scanner run in `cwd` (with SONAR_TOKEN), then the wait for its background task. */
  async function analyse(cwd: string, target: ScanTarget): Promise<CeTask> {
    const submittedAfter = new Date();
    const scan = scannerCommand(target);
    await sh(scan.command, scan.args, cwd, true);
    return publishing().sonar.waitForAnalysis(target.projectKey, { pullRequest: target.pullRequest?.key, submittedAfter });
  }

  const describeTask = (task: CeTask) => `analysis ${task.status}`;

  /**
   * Our fork and its public SonarQube Cloud project, created when missing (both keyed in the ledger), with one
   * baseline analysis of the default branch per repo (a durable unit), so pull requests have something to compare to.
   */
  async function sonarFork(job: RepoJob): Promise<{ fork: string; projectKey: string }> {
    const { github, sonar } = publishing();
    const fork = await github.ensureFork(job.repo);
    const projectKey = sonarProjectKey(sonar.organization, fork);
    const created = `sonar-project:${projectKey}`;
    if (!options.ledger.has(created)) options.ledger.mark(created, await sonar.createProject(sonar.organization, projectKey, fork));
    const dir = repoDir(job);
    const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'sonar-baseline', commit: await commitOf(dir), at: projectKey, label: 'the SonarQube baseline analysis' };
    await once(unit, () => analyse(dir, { projectKey, organization: sonar.organization }), { describe: describeTask });
    return { fork, projectKey };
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
  async function publish(job: RepoJob, cwd: string, bomb: DatedBomb) {
    const { github, sonar } = publishing();
    const { fork, projectKey } = await sonarFork(job);
    const branch = fixBranch(job.repo, bomb.testId);
    if ((await sh('git', ['status', '--porcelain'], cwd)).trim()) {
      await sh('git', ['-c', 'user.name=Time Bomb Night', '-c', 'user.email=night@localhost', 'commit', '-m', `Fix time bomb in ${bomb.testId}`], cwd);
    }
    const base = (await sh('git', ['rev-parse', '--abbrev-ref', 'origin/HEAD'], cwd)).trim().replace(/^origin\//, '');
    const sha = await github.pushBranch(cwd, fork, branch);
    const body = `The test \`${bomb.testId}\` fails from ${bomb.firstFailingDate}. Fixed by Tirion, checked by the Gatekeeper.`;
    const pr = await github.ensurePullRequest(fork, branch, base, `Fix time bomb: ${bomb.testId}`, body);
    const pullRequest = { key: String(pr.number), branch, base };
    const label = `the SonarQube analysis of pull request #${pr.number}`;
    const unit: Unit = { role: 'gatekeeper', repo: job.repo, kind: 'sonar-pr', commit: sha, at: `${projectKey}#${pr.number}`, label };
    await once(unit, () => analyse(cwd, { projectKey, organization: sonar.organization, pullRequest }), { describe: describeTask });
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
      const failing = travel.bombs.length;
      const summary = failing ? `${failing} test(s) pass today and fail at ${travel.bombs[0].dates[0].slice(0, 10)}` : 'no time bombs';
      return { bombs: travel.bombs, flaky: travel.flaky, brokenDates: travel.brokenDates, before, summary };
    },

    async bisect(job, bomb: Bomb) {
      const now = (options.now ?? (() => new Date()))();
      const commit = await commitOf(repoDir(job));
      const describe = (results: TestResults | null) => `${bomb.testId}: ${results?.[bomb.testId] ?? 'no result'}`;
      const fails = async (at: Date) => {
        const unit: Unit = { role: 'bisector', repo: job.repo, kind: 'probe', commit, at: at.toISOString(), label: `the probe at ${dayOf(at.toISOString())}` };
        return (await resultsOnce(job, unit, repoDir(job), describe))?.[bomb.testId] !== 'pass';
      };
      return (await firstFailingDay(now, new Date(bomb.dates[0]), fails)).toISOString();
    },

    async fix(job, bomb, diagnosis, handBack) {
      const dir = worktree(job, bomb.testId);
      await prepareWorktree(repoDir(job), dir, fixBranch(job.repo, bomb.testId), run);
      await install(job, dir, 'fixer');
      const task = fixerTask({
        repo: job.repo,
        testId: bomb.testId,
        firstFailingDate: bomb.firstFailingDate,
        failingCommand: faketimeCommandLine(plan(job).test, new Date(bomb.firstFailingDate), env),
        diagnosis,
        failureOutput: bomb.output,
        sonarProjectKey: await fixerProjectKey(job),
        handBack,
      });
      const result = await runFixer(task, { worktree: dir, runner: options.fixer, runAs: options.night });
      return `${result.status} (${result.outcome}): ${result.finalText.slice(0, 200)}`;
    },

    async gate(job, bomb, before, attempt): Promise<GateVerdict> {
      const dir = worktree(job, bomb.testId);
      const diff = await fixDiff(dir);
      const after = await suiteAt(job, dir, Object.keys(before), shortHash(diff));
      const policy = checkPolicy(diff);
      const suiteIssues = suiteProblems(before, after);
      const policyIssues = policyProblems(policy);
      const published = suiteIssues.length || policyIssues.length ? undefined : await publish(job, dir, bomb);
      const decision = decide({ before, after, policy, qualityGate: published?.qualityGate ?? null, attempt });
      if (decision.action === 'merge' && published) await options.github?.mergePullRequest(published.fork, published.pr.number);
      const rule = decision.action === 'merge' ? undefined : refusalRule(suiteIssues, policyIssues);
      return { ...decision, rule, pr: published?.pr, qualityGate: published?.qualityGate ?? null, sonarProject: published?.sonarProject };
    },
  };
}
