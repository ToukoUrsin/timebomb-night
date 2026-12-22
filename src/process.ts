import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

/** Bytes of each child stream (stdout, stderr) kept: the last ones; a chatty suite never fills the crew's memory. */
export const OUTPUT_LIMIT_BYTES = 256 * 1024;

/**
 * The only variables of ours a child sees unless the request keeps the full environment: installs and test
 * suites run other people's code, so they get a scrubbed environment (plus CI=1 and the request's own variables).
 */
export const PASSED_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'npm_config_cache', 'NPM_CONFIG_CACHE', 'PIP_CACHE_DIR', 'UV_CACHE_DIR', 'UV_PYTHON_INSTALL_DIR'];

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
  /** Bytes cut from the start of stdout, set only when it went past OUTPUT_LIMIT_BYTES. */
  stdoutCut?: number;
}

export type ProcessRunner = (request: ProcessRequest) => Promise<ProcessResult>;

/**
 * The child's environment. Our NODE_OPTIONS (the crew's heap limit from scripts/start.sh) is never passed on: a child
 * that needs one sets its own in the request.
 */
export function childEnv(request: Pick<ProcessRequest, 'env' | 'keepSecrets' | 'runAs'>, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (request.keepSecrets) return { ...Object.fromEntries(Object.entries(parent).filter(([name]) => name !== 'NODE_OPTIONS')), ...request.env };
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

/** Keeps the last `limit` bytes a stream gives; read() says what was kept and how many bytes before it were dropped. */
export function streamTail(stream: Readable, limit = OUTPUT_LIMIT_BYTES): () => { text: string; dropped: number } {
  let kept = Buffer.alloc(0);
  let dropped = 0;
  stream.on('data', (chunk: Buffer) => {
    kept = Buffer.concat([kept, chunk]);
    if (kept.length <= limit) return;
    dropped += kept.length - limit;
    kept = Buffer.from(kept.subarray(kept.length - limit));
  });
  return () => ({ text: kept.toString('utf8'), dropped });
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

/** The real runner: spawns the command in its own process group and keeps the last OUTPUT_LIMIT_BYTES of each stream. */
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
    const stdout = streamTail(child.stdout);
    const stderr = streamTail(child.stderr);
    let timedOut = false;
    const timer = request.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killGroup(child.pid);
        }, request.timeoutMs)
      : undefined;
    const finish = (exitCode: number, extra = '') => {
      clearTimeout(timer);
      const out = stdout();
      resolve({ exitCode, stdout: out.text, stderr: stderr().text + extra, timedOut, ...(out.dropped ? { stdoutCut: out.dropped } : {}) });
    };
    child.on('error', (error) => finish(127, error.message));
    child.on('close', (code) => finish(code ?? 1));
  });
