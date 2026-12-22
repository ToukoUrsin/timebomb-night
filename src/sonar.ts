// SonarQube Cloud Web API client (injectable fetch) and the sonar-scanner command for a pull request analysis.

import type { CoverageReport } from './coverage.ts';

export const SONAR_BASE_URL = 'https://sonarcloud.io';

/**
 * The date-risk signal: SonarQube rules about date and time handling. The Scout puts repos and test
 * files with open issues for these rules first. Python only: we know of no JavaScript/TypeScript rule
 * that is specifically about Date handling.
 */
export const DATE_RISK_RULES = ['python:S6903', 'python:S6887', 'python:S6890', 'python:S6882', 'python:S6900'] as const;

const PAGE_SIZE = 500;
/** SonarQube refuses to page past 10,000 issues. */
const MAX_ISSUES = 10_000;
const FINISHED = new Set(['SUCCESS', 'FAILED', 'CANCELED']);

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SonarConfig {
  token: string;
  organization: string;
  baseUrl?: string;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface SonarIssue {
  key: string;
  rule: string;
  severity?: string;
  type?: string;
  component: string;
  line?: number;
  message: string;
}

export interface IssueFilter {
  rules?: readonly string[];
  branch?: string;
  pullRequest?: string;
}

export interface QualityGate {
  status: string;
  conditions: Array<Record<string, unknown>>;
}

export interface CeTask {
  id: string;
  status: string;
  pullRequest?: string;
  submittedAt?: string;
}

export interface WaitOptions {
  /** The pull request analysed; without one, the analysis of the main branch. */
  pullRequest?: string;
  /** Ignore analyses submitted before this moment (an earlier push of the same pull request). */
  submittedAfter?: Date;
  timeoutMs?: number;
  intervalMs?: number;
}

export class SonarError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'SonarError';
    this.status = status;
  }
}

type Params = Record<string, string | undefined>;

function query(params: Params): URLSearchParams {
  return new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined));
}

function parseBody(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {}; // an HTML error page or an empty body
  }
}

/** Our key for a fork's SonarQube Cloud project: <organization>_<owner>_<name>. */
export function sonarProjectKey(organization: string, fork: string): string {
  return `${organization}_${fork.replace('/', '_')}`;
}

export function sonarConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SonarConfig {
  if (!env.SONAR_TOKEN || !env.SONAR_ORG) throw new Error('SONAR_TOKEN and SONAR_ORG must be set');
  return { token: env.SONAR_TOKEN, organization: env.SONAR_ORG };
}

export class SonarClient {
  readonly organization: string;
  readonly baseUrl: string;
  readonly #token: string;
  readonly #fetch: FetchLike;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;

  constructor(config: SonarConfig) {
    this.organization = config.organization;
    this.baseUrl = config.baseUrl ?? SONAR_BASE_URL;
    this.#token = config.token;
    this.#fetch = config.fetch ?? fetch;
    this.#sleep = config.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.#now = config.now ?? Date.now;
  }

  /** Open issues of a project, optionally for some rules and a branch or pull request; follows every page. */
  async searchIssues(projectKey: string, filter: IssueFilter = {}): Promise<SonarIssue[]> {
    const issues: SonarIssue[] = [];
    for (let page = 1; ; page++) {
      const body = await this.#call<{ issues: SonarIssue[]; paging?: { total: number } }>('GET', 'api/issues/search', {
        componentKeys: projectKey,
        organization: this.organization,
        resolved: 'false',
        rules: filter.rules?.join(','),
        branch: filter.branch,
        pullRequest: filter.pullRequest,
        ps: String(PAGE_SIZE),
        p: String(page),
      });
      issues.push(...body.issues);
      const total = Math.min(body.paging?.total ?? 0, MAX_ISSUES);
      if (body.issues.length === 0 || page * PAGE_SIZE >= total) return issues;
    }
  }

  /** The project's page on SonarQube Cloud. */
  projectUrl(projectKey: string): string {
    return `${this.baseUrl}/project/overview?${query({ id: projectKey })}`;
  }

  /** The page of a pull request's analysis on SonarQube Cloud. */
  pullRequestUrl(projectKey: string, pullRequest: string): string {
    return `${this.baseUrl}/summary/new_code?${query({ id: projectKey, pullRequest })}`;
  }

  /** Create a public project; an existing project is not an error (`created: false`). */
  async createProject(organization: string, key: string, name: string): Promise<{ created: boolean }> {
    try {
      await this.#call('POST', 'api/projects/create', { organization, project: key, name, visibility: 'public' });
      return { created: true };
    } catch (error) {
      if (error instanceof SonarError && error.status === 400 && /already exists/i.test(error.message)) return { created: false };
      throw error;
    }
  }

  async qualityGateStatus(projectKey: string, target: { pullRequest: string }): Promise<QualityGate> {
    const body = await this.#call<{ projectStatus: QualityGate }>('GET', 'api/qualitygates/project_status', {
      projectKey,
      pullRequest: target.pullRequest,
    });
    return { status: body.projectStatus.status, conditions: body.projectStatus.conditions ?? [] };
  }

  /** Poll the compute engine until the newest analysis of the pull request (or main branch) finished; returns that task. */
  async waitForAnalysis(projectKey: string, options: WaitOptions): Promise<CeTask> {
    const deadline = this.#now() + (options.timeoutMs ?? 600_000);
    for (;;) {
      const task = await this.#latestTask(projectKey, options);
      if (task && FINISHED.has(task.status)) return task;
      if (this.#now() >= deadline) throw new SonarError(0, `no finished analysis for ${options.pullRequest ? `pull request ${options.pullRequest}` : 'the main branch'}`);
      await this.#sleep(options.intervalMs ?? 10_000);
    }
  }

  async #latestTask(projectKey: string, options: WaitOptions): Promise<CeTask | undefined> {
    const body = await this.#call<{ tasks: CeTask[] }>('GET', 'api/ce/activity', {
      component: projectKey,
      type: 'REPORT',
      status: 'PENDING,IN_PROGRESS,SUCCESS,FAILED,CANCELED',
      ps: '50',
    });
    const after = options.submittedAfter?.getTime() ?? 0;
    return body.tasks.find((t) => t.pullRequest === options.pullRequest && Date.parse(t.submittedAt ?? '') >= after);
  }

  async #call<T>(method: 'GET' | 'POST', path: string, params: Params): Promise<T> {
    const form = query(params);
    const url = method === 'GET' ? `${this.baseUrl}/${path}?${form}` : `${this.baseUrl}/${path}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${this.#token}` };
    if (method === 'POST') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const response = await this.#fetch(url, { method, headers, ...(method === 'POST' ? { body: form.toString() } : {}) });
    const body = parseBody(await response.text());
    if (!response.ok) {
      const errors = (body.errors as Array<{ msg: string }> | undefined)?.map((e) => e.msg).join('; ');
      throw new SonarError(response.status, `${path}: ${errors || response.statusText}`);
    }
    return body as T;
  }
}

export interface ScanTarget {
  projectKey: string;
  organization: string;
  /** A pull request analysis; without it, the baseline analysis of the main branch. */
  pullRequest?: { key: string; branch: string; base: string };
  /** Analyse only these files (the fix's files and the group's test file); every file when absent. */
  inclusions?: string[];
  /** Test files besides the usual names (TEST_GLOBS): the group's own and the fix's; counted as tests, not source. */
  testFiles?: string[];
  /** The coverage report of the suite run with the fix; none when it was not collected. */
  coverage?: CoverageReport;
  baseUrl?: string;
  /** The JS/TS analyser's Node bridge heap in MB (scannerMaxSpace); 512 when absent. */
  maxSpaceMb?: number;
}

/** Test files by their usual names: analysed as tests, so a change to them has no new source lines to cover. */
export const TEST_GLOBS = ['**/*.test.*', '**/*.spec.*', '**/test/**', '**/tests/**', '**/__tests__/**', '**/test_*.py', '**/*_test.py'];
/** Dependencies and build or coverage output: neither source nor tests. */
export const NOT_SCANNED = ['**/node_modules/**', '**/.venv/**', '**/dist/**', '**/build/**', '**/coverage/**'];

/**
 * Which files are source and which are tests: both from the checkout's root, tests by TEST_GLOBS and `testFiles`, and
 * those taken out of the source so no file is indexed twice; with the coverage report when there is one.
 */
function fileProperties(scan: ScanTarget): Record<string, string> {
  const tests = [...new Set([...TEST_GLOBS, ...(scan.testFiles ?? [])])];
  return {
    'sonar.sources': '.',
    'sonar.tests': '.',
    ...(scan.inclusions?.length ? { 'sonar.inclusions': scan.inclusions.join(',') } : {}),
    'sonar.exclusions': [...NOT_SCANNED, ...tests].join(','),
    'sonar.test.inclusions': tests.join(','),
    'sonar.test.exclusions': NOT_SCANNED.join(','),
    ...(scan.coverage ? { [scan.coverage.property]: scan.coverage.path } : {}),
  };
}

/** The bridge heap never goes above this (MB), nor below SCANNER_MIN_SPACE_MB. */
export const SCANNER_MAX_SPACE_MB = 768;
const SCANNER_MIN_SPACE_MB = 256;
/** What the scanner's own Java heap and the crew keep of the free memory (MB). */
const SCANNER_RESERVED_MB = 448;

/** The bridge heap that fits in `freeBytes` beside the scanner's Java heap: at most 768 MB. */
export function scannerMaxSpace(freeBytes: number): number {
  const fits = Math.floor(freeBytes / 2 ** 20) - SCANNER_RESERVED_MB;
  return Math.min(SCANNER_MAX_SPACE_MB, Math.max(SCANNER_MIN_SPACE_MB, fits));
}

/** The JS/TS analyser's Node bridge did not start (on a small machine, short of memory); worth one more try. */
export const isBridgeFailure = (output: string) => /Failed to start the bridge server/i.test(output);

/** The scanner's Java heap: with a suite or Tirion done, it still has to fit in 1 GB beside the crew. */
export const SCANNER_JAVA_OPTS = '-Xmx384m';
/** Lines of the scanner's output kept in the error when it fails. */
const SCANNER_TAIL_LINES = 30;

/**
 * The sonar-scanner command line (from @sonar/scan) and the variables it adds to ours. The token travels in
 * SONAR_TOKEN, never in argv.
 */
export function scannerCommand(scan: ScanTarget): { command: string; args: string[]; env: Record<string, string> } {
  const pr = scan.pullRequest;
  const host = scan.baseUrl ?? SONAR_BASE_URL;
  const properties = {
    'sonar.projectKey': scan.projectKey,
    'sonar.organization': scan.organization,
    'sonar.host.url': host,
    ...(pr ? { 'sonar.pullrequest.key': pr.key, 'sonar.pullrequest.branch': pr.branch, 'sonar.pullrequest.base': pr.base } : {}),
    ...fileProperties(scan),
    // The JS/TS analyser's Node bridge must fit beside the crew on a 1 GB machine.
    'sonar.javascript.node.maxspace': String(scan.maxSpaceMb ?? 512),
    'sonar.nodejs.executable': process.execPath,
    'sonar.scm.disabled': 'true',
  };
  return {
    command: 'sonar-scanner',
    args: Object.entries(properties).map(([name, value]) => `-D${name}=${value}`),
    env: { SONAR_SCANNER_JAVA_OPTS: SCANNER_JAVA_OPTS, SONAR_HOST_URL: host },
  };
}

/** Why a scanner run failed: its exit code and the last lines it printed (stdout and stderr), on one line. */
export function scannerFailure(exitCode: number, output: string): string {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-SCANNER_TAIL_LINES);
  return `sonar-scanner failed (exit ${exitCode}): ${lines.join(' | ') || 'no output'}`;
}
