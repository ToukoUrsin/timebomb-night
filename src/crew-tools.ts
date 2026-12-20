// The real code behind the crew's tool steps: clock.ts, bisect.ts, tirion.ts, gatekeeper.ts, github.ts, sonar.ts.
// Every side effect is either repeatable (clone/worktree reuse, suite runs) or keyed in the ledger (github.ts).
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { firstFailingDay } from './bisect.ts';
import { TODAY, faketimeCommandLine, runSuite, timeTravel, type Bomb, type ClockOptions, type SuiteSpec, type TestResults } from './clock.ts';
import type { CrewTools, DatedBomb, GateVerdict, RepoJob } from './crew.ts';
import { decide, policyProblems, suiteProblems } from './gatekeeper.ts';
import { GitHub } from './github.ts';
import { safeName, type Ledger } from './ledger.ts';
import { checkPolicy } from './policy.ts';
import { runProcess, type ProcessRunner } from './process.ts';
import { DATE_RISK_RULES, SonarClient, scannerCommand } from './sonar.ts';
import { fixBranch, fixerTask, prepareWorktree, runFixer, testSlug, type FixerRunner } from './tirion.ts';

export interface RealToolsOptions {
  ledger: Ledger;
  /** Clones and worktrees live here ("work" by default). */
  workDir?: string;
  run?: ProcessRunner;
  env?: NodeJS.ProcessEnv;
  github?: GitHub;
  sonar?: SonarClient;
  fixer?: FixerRunner;
  now?: () => Date;
}

/** SonarQube Cloud's usual key for a GitHub repository: owner_name. */
export function sonarProjectKey(repo: string): string {
  return repo.replace('/', '_');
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

export function realTools(options: RealToolsOptions): CrewTools {
  const run = options.run ?? runProcess;
  const env = options.env ?? process.env;
  const clock: ClockOptions = { run, env };
  const workDir = resolve(options.workDir ?? 'work');
  const repoDir = (job: RepoJob) => join(workDir, safeName(job.repo));
  const worktree = (job: RepoJob, testId: string) => join(workDir, 'fixes', safeName(job.repo), testSlug(testId));
  const suite = (job: RepoJob, cwd: string): SuiteSpec => ({ command: job.test, cwd, format: job.format, resultFile: job.resultFile });

  async function sh(command: string, args: string[], cwd?: string, keepSecrets = false): Promise<string> {
    const result = await run({ command, args, cwd, keepSecrets });
    if (result.exitCode !== 0) throw new Error(`${command} ${args[0]} failed: ${result.stderr.trim().slice(-500)}`);
    return result.stdout;
  }

  /** Shallow clone (skipped when present) and install with the real clock. */
  async function checkout(job: RepoJob): Promise<string> {
    const dir = repoDir(job);
    if (!existsSync(dir)) await sh('git', ['clone', '--depth', '1', job.cloneUrl, dir]);
    if (job.install) {
      const installed = await run({ command: job.install, shell: true, cwd: dir });
      if (installed.exitCode !== 0) throw new Error(`install failed: ${installed.stderr.trim().slice(-500)}`);
    }
    return dir;
  }

  async function suiteAt(job: RepoJob, cwd: string, dates: string[]): Promise<Record<string, TestResults>> {
    const after: Record<string, TestResults> = {};
    for (const date of dates) {
      const result = await runSuite(suite(job, cwd), date === TODAY ? undefined : new Date(date), clock);
      if (result.results) after[date] = result.results;
    }
    return after;
  }

  /** Stage everything, then the diff of the fix against the cloned upstream head. */
  async function fixDiff(cwd: string): Promise<string> {
    await sh('git', ['add', '-A'], cwd);
    return sh('git', ['diff', '--cached', 'origin/HEAD'], cwd);
  }

  async function publish(job: RepoJob, cwd: string, bomb: DatedBomb) {
    if (!options.github || !options.sonar) throw new Error('GITHUB_TOKEN, SONAR_TOKEN and SONAR_ORG are needed to publish a fix');
    const branch = fixBranch(job.repo, bomb.testId);
    if ((await sh('git', ['status', '--porcelain'], cwd)).trim()) {
      await sh('git', ['-c', 'user.name=Time Bomb Night', '-c', 'user.email=night@localhost', 'commit', '-m', `Fix time bomb in ${bomb.testId}`], cwd);
    }
    const base = (await sh('git', ['rev-parse', '--abbrev-ref', 'origin/HEAD'], cwd)).trim().replace(/^origin\//, '');
    const fork = await options.github.ensureFork(job.repo);
    await options.github.pushBranch(cwd, fork, branch);
    const body = `The test \`${bomb.testId}\` fails from ${bomb.firstFailingDate}. Fixed by Tirion, checked by the Gatekeeper.`;
    const pr = await options.github.ensurePullRequest(fork, branch, base, `Fix time bomb: ${bomb.testId}`, body);
    const projectKey = sonarProjectKey(fork);
    await options.sonar.createProject(options.sonar.organization, projectKey, fork);
    const submittedAfter = new Date();
    const scan = scannerCommand({ projectKey, organization: options.sonar.organization, pullRequest: { key: String(pr.number), branch, base } });
    await sh(scan.command, scan.args, cwd, true);
    await options.sonar.waitForAnalysis(projectKey, { pullRequest: String(pr.number), submittedAfter });
    const gate = await options.sonar.qualityGateStatus(projectKey, { pullRequest: String(pr.number) });
    return { fork, pr, qualityGate: gate.status };
  }

  return {
    async traveller(job) {
      const travel = await timeTravel(suite(job, await checkout(job)), { ...clock, dates: job.dates });
      const before: Record<string, TestResults> = {};
      for (const r of travel.runs) if (r.results && !before[r.at]) before[r.at] = r.results;
      const failing = travel.bombs.length;
      const summary = failing ? `${failing} test(s) pass today and fail at ${travel.bombs[0].dates[0].slice(0, 10)}` : 'no time bombs';
      return { bombs: travel.bombs, flaky: travel.flaky, brokenDates: travel.brokenDates, before, summary };
    },

    async bisect(job, bomb: Bomb) {
      const now = (options.now ?? (() => new Date()))();
      const fails = async (at: Date) => (await runSuite(suite(job, repoDir(job)), at, clock)).results?.[bomb.testId] !== 'pass';
      return (await firstFailingDay(now, new Date(bomb.dates[0]), fails)).toISOString();
    },

    async fix(job, bomb, diagnosis, handBack) {
      const dir = worktree(job, bomb.testId);
      await prepareWorktree(repoDir(job), dir, fixBranch(job.repo, bomb.testId), run);
      const task = fixerTask({
        repo: job.repo,
        testId: bomb.testId,
        firstFailingDate: bomb.firstFailingDate,
        failingCommand: faketimeCommandLine(job.test, new Date(bomb.firstFailingDate), env),
        diagnosis,
        failureOutput: bomb.output,
        sonarProjectKey: sonarProjectKey(job.repo),
        handBack,
      });
      const result = await runFixer(task, { worktree: dir, runner: options.fixer });
      return `${result.status} (${result.outcome}): ${result.finalText.slice(0, 200)}`;
    },

    async gate(job, bomb, before, attempt): Promise<GateVerdict> {
      const dir = worktree(job, bomb.testId);
      const after = await suiteAt(job, dir, Object.keys(before));
      const policy = checkPolicy(await fixDiff(dir));
      const suiteIssues = suiteProblems(before, after);
      const policyIssues = policyProblems(policy);
      const published = suiteIssues.length || policyIssues.length ? undefined : await publish(job, dir, bomb);
      const decision = decide({ before, after, policy, qualityGate: published?.qualityGate ?? null, attempt });
      if (decision.action === 'merge' && published) await options.github?.mergePullRequest(published.fork, published.pr.number);
      const rule = decision.action === 'merge' ? undefined : refusalRule(suiteIssues, policyIssues);
      return { ...decision, rule, pr: published?.pr, qualityGate: published?.qualityGate ?? null };
    },
  };
}
