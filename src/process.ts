import { spawn } from 'node:child_process';

/** Variables that never reach a child unless the request asks for them (test suites run untrusted code). */
export const SECRET_ENV = ['GITHUB_TOKEN', 'GH_TOKEN', 'SONAR_TOKEN', 'OMEGA_API_KEY'];

export interface ProcessRequest {
  command: string;
  args?: string[];
  /** Run `command` through the shell (for test commands from fleet.json). */
  shell?: boolean;
  cwd?: string;
  /** Added on top of this process's environment. */
  env?: Record<string, string>;
  /** Keep SECRET_ENV in the child's environment (gh, git push, sonar-scanner). */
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

function childEnv(request: ProcessRequest): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...request.env };
  if (!request.keepSecrets) for (const name of SECRET_ENV) delete env[name];
  return env;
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
