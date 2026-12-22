// The Fixer: Tirion run as a command-line worker through Omega's CommandSubagentRunner (cookbook 52).
// The export exists in @future-agi/omega-core 1.8, so no child_process fallback is needed.
import { accessSync, constants, existsSync, rmSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import {
  CommandSubagentRunner,
  LocalSandbox,
  createShellSubagentProfile,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand,
  type SubagentProfile,
  type SubagentRunInput,
  type SubagentRunResult,
} from '@future-agi/omega-core';
import { safeName } from './ledger.ts';
import { runProcess, type Account, type ProcessRunner } from './process.ts';

export const FIXER_TIMEOUT_S = 900;
export const NO_DIAGNOSIS = 'No diagnosis: work from the failing output below.';

export const POLICY_TEXT = [
  'The fix is refused if it:',
  '1. freezes or mocks the clock (libfaketime, fake timers, setSystemTime, MockDate, timekeeper, freezegun, time_machine, travel_to);',
  '2. only moves a hardcoded date or year further into the future;',
  '3. skips, deletes or weakens tests (skip markers, removed assertions, deleted test files);',
  "4. touches files outside the repo's source and test folders (CI config, lockfiles), except fixture certificates regenerated relative to now;",
  '5. silences SonarQube (NOSONAR, sonar exclusions or ignore settings, edits to sonar-project.properties).',
].join('\n');

/** The start of the first line of Tirion's reply, which the pull request body shows under "What changed". */
export const FIX_KIND_PREFIX = 'Kind of fix:';

export const FIX_KIND_TEXT = [
  'Decide the kind of fix before editing:',
  '- First decide whether the code is wrong for some date, or the test bakes in an assumption about "now" (a hard-coded year or date that only holds today, a certificate or token that expires, a fixture with a fixed validity window).',
  '- If the library\'s date-dependent behaviour is intended or documented (two-digit-year windows, "relative to today" defaults, expiry checks), fix the test: compute the expectation from the same rule, or pin the reference date explicitly in that test (passing a default or reference date to the API is fine; freezing the global clock is not allowed by the policy below).',
  '- Change source code only when it is wrong for every date (overflow, wrong leap-year logic, wrong DST handling), and say why in your reply.',
  `- The first line of your reply names the kind of fix with one sentence of reason: "${FIX_KIND_PREFIX} test assumption - <reason>" or "${FIX_KIND_PREFIX} code bug - <reason>". The pull request shows that line under "What changed".`,
].join('\n');

export function testSlug(testId: string): string {
  // Each run of other characters became one '-', so at most one '-' sits at either end.
  const slug = testId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60).replace(/-$/, '');
  return slug || 'test';
}

export function fixBranch(repo: string, testId: string): string {
  return `timebomb/${safeName(repo)}/${testSlug(testId)}`;
}

export interface FixerTaskInput {
  repo: string;
  /** The tests of the bomb group. */
  testIds: string[];
  /** The group's test file(s); empty when the test ids name none. */
  files: string[];
  firstFailingDate: string;
  /** The suite command with the clock variables (Node date offset or libfaketime) that reproduce the failure. */
  failingCommand: string;
  diagnosis?: string;
  failureOutput?: string;
  /** Our fork's SonarQube project, which Tirion reads through the "sonarqube" MCP server; unset when there is none. */
  sonarProjectKey?: string;
  /** Why the Gatekeeper handed the previous attempt back. */
  handBack?: string;
}

export function fixerTask(input: FixerTaskInput): string {
  return [
    `Fix a date time bomb in ${input.repo}: these tests pass today and fail from ${input.firstFailingDate} (the first failing day):`,
    input.testIds.map((id) => `- ${id}`).join('\n'),
    `Test file(s): ${input.files.join(', ') || 'not known (the test ids name none)'}`,
    `Diagnosis: ${input.diagnosis?.trim() || NO_DIAGNOSIS}`,
    `Reproduce it with:\n${input.failingCommand}`,
    ...(input.failureOutput ? [`Failure message and stack of one of these tests:\n${input.failureOutput}`] : []),
    input.sonarProjectKey
      ? `Before editing, check the open SonarQube issues of project ${input.sonarProjectKey} with your SonarQube tools (the "sonarqube" MCP server). After editing, check the files you changed with those tools (when the sonarqube server is available) and fix what they report.`
      : 'SonarQube is not available for this repository: skip that check.',
    'Fix the test, the fixture or the code so the suite passes today and at every future date. Commit nothing.',
    FIX_KIND_TEXT,
    POLICY_TEXT,
    ...(input.handBack ? [`Your previous attempt was handed back: ${input.handBack}`] : []),
  ].join('\n\n');
}

export interface FixerRunner {
  run(input: SubagentRunInput): Promise<SubagentRunResult>;
}

export interface FixerOptions {
  worktree: string;
  runner?: FixerRunner;
  /** The tirion executable; TIRION_BIN or "tirion" on PATH by default. */
  bin?: string;
  timeoutS?: number;
  /** Run Tirion as this account ("night", NIGHT_ACCOUNT), which cannot read the crew's environment. */
  runAs?: Account;
}

export interface FixerResult {
  status: SubagentRunResult['status'];
  exitCode: number;
  finalText: string;
  outcome: string;
  usage: Record<string, unknown>;
}

/** The tirion executable: TIRION_BIN, else "tirion" on PATH. */
export const tirionBin = (env: NodeJS.ProcessEnv = process.env) => env.TIRION_BIN || 'tirion';

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** True when the tirion executable exists: TIRION_BIN as a path, or a name found on PATH. */
export function tirionInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  const bin = tirionBin(env);
  if (isAbsolute(bin) || bin.includes('/')) return isExecutable(bin);
  return (env.PATH ?? '').split(delimiter).some((dir) => dir !== '' && isExecutable(join(dir, bin)));
}

export function fixerProfile(task: string, options: FixerOptions): SubagentProfile {
  const timeoutS = options.timeoutS ?? FIXER_TIMEOUT_S;
  return createShellSubagentProfile({
    id: 'tirion-fixer',
    name: 'Tirion fixer',
    command: options.bin ?? tirionBin(),
    args: ['--prompt', task, '--format', 'result-json', '--timeout', String(timeoutS)],
    timeoutMs: (timeoutS + 60) * 1000,
  });
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function lastJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  for (const candidate of [trimmed, ...trimmed.split('\n').reverse()]) {
    try {
      const value: unknown = JSON.parse(candidate);
      if (isObject(value)) return value;
    } catch {
      // not JSON: try the previous line
    }
  }
  return undefined;
}

/** Read Tirion's result JSON (final_text, outcome, usage) from its stdout. */
export function parseResultJson(stdout: string): Pick<FixerResult, 'finalText' | 'outcome' | 'usage'> {
  const json = lastJsonObject(stdout);
  if (!json) return { finalText: stdout.slice(-2000), outcome: 'unparsed', usage: {} };
  return {
    finalText: typeof json.final_text === 'string' ? json.final_text : '',
    outcome: typeof json.outcome === 'string' ? json.outcome : 'unknown',
    usage: isObject(json.usage) ? json.usage : {},
  };
}

/**
 * A sandbox that starts Tirion as another account through runProcess (scrubbed environment: no token of ours).
 * CommandSubagentRunner only uses a sandbox's mode and run, so this is all of it that the runner sees.
 */
function accountSandbox(root: string, account: Account): Sandbox {
  const run = async (command: SandboxRunCommand): Promise<SandboxCommandResult> => {
    const cwd = resolve(root, command.cwd ?? '.');
    const { exitCode, stdout, stderr, timedOut } = await runProcess({ command: command.command, args: command.args, cwd, env: command.env, runAs: account, timeoutMs: command.timeoutMs });
    return { exitCode, stdout, stderr, timedOut };
  };
  return { mode: 'local', run } as unknown as Sandbox;
}

/** Run Tirion in the worktree, in a sandbox that passes none of our environment (as options.runAs if set). */
export async function runFixer(task: string, options: FixerOptions): Promise<FixerResult> {
  if (options.runAs) return runIn(accountSandbox(options.worktree, options.runAs), task, options);
  const sandbox = new LocalSandbox({ mode: 'local', root: options.worktree, inheritEnv: false });
  try {
    return await runIn(sandbox, task, options);
  } finally {
    await sandbox.dispose();
  }
}

async function runIn(sandbox: Sandbox, task: string, options: FixerOptions): Promise<FixerResult> {
  const runner = options.runner ?? new CommandSubagentRunner();
  const result = await runner.run({ task, profile: fixerProfile(task, options), sandbox, stdin: '' });
  return { status: result.status, exitCode: result.exitCode, ...parseResultJson(result.stdout) };
}

/**
 * A folder left where a fix worktree goes that is no worktree of `repoDir` (a killed run can leave a .git file that
 * points nowhere) is removed, after a `git worktree prune` in the clone; a valid worktree is kept.
 */
export async function dropStaleWorktree(repoDir: string, worktree: string, run: ProcessRunner = runProcess): Promise<void> {
  if (!existsSync(worktree)) return;
  await run({ command: 'git', args: ['worktree', 'prune'], cwd: repoDir });
  const commonDir = (cwd: string) => run({ command: 'git', args: ['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd });
  const [own, clone] = await Promise.all([commonDir(worktree), commonDir(repoDir)]);
  if (own.exitCode === 0 && clone.exitCode === 0 && own.stdout.trim() === clone.stdout.trim()) return;
  rmSync(worktree, { recursive: true, force: true });
}

/** A git worktree for the fix on its branch; an existing worktree or branch is reused, never reset. */
export async function prepareWorktree(repoDir: string, worktree: string, branch: string, run: ProcessRunner = runProcess): Promise<void> {
  await dropStaleWorktree(repoDir, worktree, run);
  if (existsSync(worktree)) return;
  const git = (args: string[]) => run({ command: 'git', args, cwd: repoDir });
  const exists = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).exitCode === 0;
  const added = await git(['worktree', 'add', ...(exists ? [worktree, branch] : ['-b', branch, worktree])]);
  if (added.exitCode !== 0) throw new Error(`git worktree add failed: ${added.stderr.trim()}`);
}
