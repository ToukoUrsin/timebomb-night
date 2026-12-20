import { spawn } from 'node:child_process';

/**
 * The only variables of ours a child sees unless the request keeps the full environment: installs and test
 * suites run other people's code, so they get a scrubbed environment (plus CI=1 and the request's own variables).
 */
export const PASSED_ENV = ['PATH', 'HOME', 'LANG', 'TZ', 'npm_config_cache', 'NPM_CONFIG_CACHE', 'PIP_CACHE_DIR', 'UV_CACHE_DIR'];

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

export function childEnv(request: Pick<ProcessRequest, 'env' | 'keepSecrets'>, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (request.keepSecrets) return { ...parent, ...request.env };
  const passed = PASSED_ENV.filter((name) => parent[name] !== undefined).map((name) => [name, parent[name]]);
  return { ...Object.fromEntries(passed), CI: '1', ...request.env };
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

/** The real runner: spawns the command in its own process group and collects its output. */
export const runProcess: ProcessRunner = (request) =>
  new Promise((resolve) => {
    const child = spawn(request.command, request.args ?? [], {
      cwd: request.cwd,
      env: childEnv(request),
      shell: request.shell ?? false,
      detached: true,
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
