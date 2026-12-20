import { spawn } from 'node:child_process';

/**
 * The only variables of ours a child sees unless the request keeps the full environment: installs and test
 * suites run other people's code, so they get a scrubbed environment (plus CI=1 and the request's own variables).
 */
export const PASSED_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'npm_config_cache', 'NPM_CONFIG_CACHE', 'PIP_CACHE_DIR', 'UV_CACHE_DIR'];

/** An unprivileged Unix account a child runs as: "runner" for installs and suites, "night" for Tirion. */
export interface Account {
  uid: number;
  gid: number;
  /** The account's HOME (the crew's own HOME is not theirs to write). */
  home: string;
}

/** "uid:gid:home" (RUNNER_ACCOUNT, NIGHT_ACCOUNT, set by scripts/start.sh); undefined when unset. */
export function accountFromEnv(value: string | undefined): Account | undefined {
  if (!value) return undefined;
  const match = /^(\d+):(\d+):(\/.*)$/.exec(value);
  if (!match) throw new Error(`expected "uid:gid:home", got "${value}"`);
  return { uid: Number(match[1]), gid: Number(match[2]), home: match[3] };
}

export interface ProcessRequest {
  command: string;
  args?: string[];
  /** Run `command` through the shell (for test commands from fleet.json). */
  shell?: boolean;
  cwd?: string;
  /** Added on top of the child's environment (e.g. the faketime variables). */
  env?: Record<string, string>;
  /** Pass this process's whole environment, secrets included (gh, git push, sonar-scanner). */
  keepSecrets?: boolean;
  /** Start the child as this account (needs root); it can then not read our /proc/<pid>/environ either. */
  runAs?: Account;
  /** Kill the whole process group after this many milliseconds. */
  timeoutMs?: number;
}

export interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type ProcessRunner = (request: ProcessRequest) => Promise<ProcessResult>;

export function childEnv(request: Pick<ProcessRequest, 'env' | 'keepSecrets' | 'runAs'>, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (request.keepSecrets) return { ...parent, ...request.env };
  const passed = PASSED_ENV.filter((name) => parent[name] !== undefined).map((name) => [name, parent[name]]);
  const home = request.runAs ? { HOME: request.runAs.home } : {};
  return { ...Object.fromEntries(passed), ...home, CI: '1', ...request.env };
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

export type Lane = <T>(work: () => Promise<T>) => Promise<T>;

/** A lane that starts each piece of work only after the one before it ended (failed or not). */
export function oneAtATime(): Lane {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>) => {
    const next = last.then(work);
    last = next.catch(() => undefined);
    return next;
  };
}

/**
 * The process-wide lane for heavy work (installs, suites, the scanner, Tirion): on a machine with 1 GB of memory two
 * at once run out of it. A step abandoned at its timeout keeps its place until its process ends.
 */
export const heavyLane = oneAtATime();

/** The real runner: spawns the command in its own process group and collects its output. */
export const runProcess: ProcessRunner = (request) =>
  new Promise((resolve) => {
    const child = spawn(request.command, request.args ?? [], {
      cwd: request.cwd,
      env: childEnv(request),
      shell: request.shell ?? false,
      detached: true,
      ...(request.runAs ? { uid: request.runAs.uid, gid: request.runAs.gid } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const timer = request.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killGroup(child.pid);
        }, request.timeoutMs)
      : undefined;
    const finish = (exitCode: number, extra = '') => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr: stderr + extra, timedOut });
    };
    child.on('error', (error) => finish(127, error.message));
    child.on('close', (code) => finish(code ?? 1));
  });
