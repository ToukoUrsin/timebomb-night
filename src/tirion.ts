// The Fixer: Tirion run as a command-line worker through Omega's CommandSubagentRunner (cookbook 52).
// The export exists in @future-agi/omega-core 1.8, so no child_process fallback is needed.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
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
/** Host variables Tirion gets for its SonarQube tools; nothing else of ours reaches it. */
export const FIXER_ENV = ['SONAR_TOKEN', 'SONAR_ORG'];
export const NO_DIAGNOSIS = 'No diagnosis: work from the failing output below.';

const POLICY_TEXT = [
  'The fix is refused if it:',
  '1. freezes or mocks the clock (libfaketime, fake timers, setSystemTime, MockDate, timekeeper, freezegun, time_machine, travel_to);',
  '2. only moves a hardcoded date or year further into the future;',
  '3. skips, deletes or weakens tests (skip markers, removed assertions, deleted test files);',
  "4. touches files outside the repo's source and test folders (CI config, lockfiles), except fixture certificates regenerated relative to now.",
].join('\n');

export function testSlug(testId: string): string {
  const slug = testId.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return slug || 'test';
}

export function fixBranch(repo: string, testId: string): string {
  return `timebomb/${safeName(repo)}/${testSlug(testId)}`;
}

export interface FixerTaskInput {
  repo: string;
  testId: string;
  firstFailingDate: string;
  /** The suite command with the libfaketime variables that reproduce the failure. */
  failingCommand: string;
  diagnosis?: string;
  failureOutput?: string;
  sonarProjectKey: string;
  /** Why the Gatekeeper handed the previous attempt back. */
  handBack?: string;
}

export function fixerTask(input: FixerTaskInput): string {
  return [
    `Fix a date time bomb in ${input.repo}: the test "${input.testId}" passes today and fails from ${input.firstFailingDate}.`,
    `Diagnosis: ${input.diagnosis?.trim() || NO_DIAGNOSIS}`,
    `Reproduce it with:\n${input.failingCommand}`,
    ...(input.failureOutput ? [`Failing output (tail):\n${input.failureOutput}`] : []),
    `Before editing, check the open SonarQube issues of project ${input.sonarProjectKey} with your SonarQube tools.`,
    'Fix the code (or the fixture) so the suite passes today and at every future date. Commit nothing.',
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

export function fixerProfile(task: string, options: FixerOptions): SubagentProfile {
  const timeoutS = options.timeoutS ?? FIXER_TIMEOUT_S;
  return createShellSubagentProfile({
    id: 'tirion-fixer',
    name: 'Tirion fixer',
    command: options.bin ?? process.env.TIRION_BIN ?? 'tirion',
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

function fixerEnv(parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(FIXER_ENV.flatMap((name) => (parent[name] === undefined ? [] : [[name, parent[name]]])));
}

/**
 * A sandbox that starts Tirion as another account through runProcess (scrubbed environment plus FIXER_ENV).
 * CommandSubagentRunner only uses a sandbox's mode and run, so this is all of it that the runner sees.
 */
function accountSandbox(root: string, account: Account): Sandbox {
  const run = async (command: SandboxRunCommand): Promise<SandboxCommandResult> => {
    const cwd = resolve(root, command.cwd ?? '.');
    const env = { ...fixerEnv(), ...command.env };
    const { exitCode, stdout, stderr, timedOut } = await runProcess({ command: command.command, args: command.args, cwd, env, runAs: account, timeoutMs: command.timeoutMs });
    return { exitCode, stdout, stderr, timedOut };
  };
  return { mode: 'local', run } as unknown as Sandbox;
}

/** Run Tirion in the worktree, in a sandbox that passes only FIXER_ENV of our environment (as options.runAs if set). */
export async function runFixer(task: string, options: FixerOptions): Promise<FixerResult> {
  if (options.runAs) return runIn(accountSandbox(options.worktree, options.runAs), task, options);
  const sandbox = new LocalSandbox({ mode: 'local', root: options.worktree, inheritEnv: false, secretEnv: FIXER_ENV });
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

/** A git worktree for the fix on its branch; an existing worktree or branch is reused, never reset. */
export async function prepareWorktree(repoDir: string, worktree: string, branch: string, run: ProcessRunner = runProcess): Promise<void> {
  if (existsSync(worktree)) return;
  const git = (args: string[]) => run({ command: 'git', args, cwd: repoDir });
  const exists = (await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).exitCode === 0;
  const added = await git(['worktree', 'add', ...(exists ? [worktree, branch] : ['-b', branch, worktree])]);
  if (added.exitCode !== 0) throw new Error(`git worktree add failed: ${added.stderr.trim()}`);
}
