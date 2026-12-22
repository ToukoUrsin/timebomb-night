// Infrastructure failures, and installs that failed before their fallback existed (src/failures.ts), are retried: on a later start, once per watch-mode round and on demand
// (retry-failed), each up to MAX_RETRIES more times in all, counted in the ledger so a stop never resets the count.
// Once per deployed build, every repo that failed or could not run is checked again from a clean work folder (recheckFailed).
import { forgetRun, runRepo, type CrewDeps, type RepoJob, type RepoResult } from './crew.ts';
import { failureOf, fixableInstall } from './failures.ts';
import type { JobRecord, Ledger } from './ledger.ts';

export const MAX_RETRIES = 2;

const retriesKey = (repo: string) => `retries:${repo}`;

/** How many retries the repo has had. */
export const retriesOf = (ledger: Ledger, repo: string): number => Number(ledger.get(retriesKey(repo)) ?? 0) || 0;

export interface RetryOutcome {
  repo: string;
  attempt: number;
  result: RepoResult | 'deadline';
  /** The build a recheck ran under; absent for a retry. */
  recheck?: string;
}

export interface RetryOptions {
  /** Wraps each run, e.g. to stop at the deadline (beforeDeadline). */
  guard?: (work: Promise<RepoResult>) => Promise<RepoResult | 'deadline'>;
}

/** Whether a failed job is worth a retry: an infrastructure failure, or an install a fallback now gets around. */
const retryable = (record: ReturnType<Ledger['job']>) => failureOf(record) === 'infrastructure' || fixableInstall(record);

/** The jobs whose repo failed for a retryable reason and still has a retry left. */
export function retriesDue(jobs: RepoJob[], ledger: Ledger): RepoJob[] {
  return jobs.filter((job) => retryable(ledger.job(job.repo)) && retriesOf(ledger, job.repo) < MAX_RETRIES);
}

/**
 * Retry every infrastructure failure among `jobs` once, after the disk keeper has made room. The attempt is counted
 * before the run, so a crash mid-retry uses it up; a deadline stops the retries (the repo resumes next time).
 */
export async function retryFailed(jobs: RepoJob[], deps: CrewDeps, options: RetryOptions = {}): Promise<RetryOutcome[]> {
  const due = retriesDue(jobs, deps.ledger);
  if (!due.length) return [];
  deps.disk?.freeUp(`before retrying ${due.length} repo(s) that failed for an infrastructure reason`);
  const outcomes: RetryOutcome[] = [];
  for (const job of due) {
    const attempt = retriesOf(deps.ledger, job.repo) + 1;
    deps.ledger.mark(retriesKey(job.repo), attempt);
    const error = String(deps.ledger.job(job.repo)?.detail?.error ?? '');
    const why = fixableInstall(deps.ledger.job(job.repo)) ? 'an install failure a fallback now gets around' : 'an infrastructure failure';
    deps.log.write('crew', `${job.repo}: retry ${attempt} of ${MAX_RETRIES} after ${why}: ${error}`, { repo: job.repo, event: 'retry.start', attempt, error });
    const work = runRepo(job, deps, { retry: true });
    const result = options.guard ? await options.guard(work) : await work;
    outcomes.push({ repo: job.repo, attempt, result });
    if (result === 'deadline') break;
    deps.log.write('crew', `${job.repo}: retry ${attempt} of ${MAX_RETRIES}: ${result}`, { repo: job.repo, event: 'retry.done', attempt, result, error });
    deps.disk?.release(job.repo);
  }
  return outcomes;
}

// ---------- recheck: once per build, the failed and cannot-run repos again ----------

/** Reasons a recheck leaves as they are: nothing to test, a service the image lacks, a compiler toolchain it lacks. */
const PERMANENT: Array<[what: string, pattern: RegExp]> = [
  ['no manifest', /\bno package\.json\b|\bno manifest\b/i],
  ['needs a service', /\b(?:mongo(?:db|sh|d)?|redis|postgres(?:ql)?|mysql|mariadb|elasticsearch|rabbitmq)\b|ECONNREFUSED [\d.:]+:(?:27017|6379|5432|3306)\b/i],
  ['needs a Rust or C toolchain', /\b(?:rustc|cargo|maturin)\b|rust toolchain|\bgcc\b|\bcc1\b|error: command '[^']*\b(?:cc|clang)' failed|Microsoft Visual C\+\+/i],
];

/** What makes a failure permanent ("needs a service", ...), or undefined when a recheck may get past it. */
export const permanentReason = (reason: string) => PERMANENT.find(([, pattern]) => pattern.test(reason))?.[0];

const reasonOf = (record: JobRecord | undefined) => String(record?.detail?.error ?? record?.detail?.reason ?? '');
const recheckKey = (build: string, repo: string) => `rechecked:${build}:${repo}`;
const firstLine = (text: string) => text.split('\n')[0].slice(0, 200);

/** The jobs that failed or could not run, not rechecked under this build, for a reason that is not permanent. */
export function rechecksDue(jobs: RepoJob[], ledger: Ledger, build: string): RepoJob[] {
  return jobs.filter((job) => {
    const record = ledger.job(job.repo);
    const ended = record?.status === 'failed' || record?.status === 'cannot-run';
    return ended && !ledger.has(recheckKey(build, job.repo)) && !permanentReason(reasonOf(record));
  });
}

/**
 * Once per deployed build: run every failed and cannot-run repo again from a clean work folder and its first step, with
 * every fallback this build has. A repo that runs now goes through the whole crew. The mark is set before the run, so a
 * crash uses it up; a deadline stops the pass (the repo resumes from its checkpoint next time).
 */
export async function recheckFailed(jobs: RepoJob[], deps: CrewDeps, options: RetryOptions = {}): Promise<RetryOutcome[]> {
  const build = deps.build ?? 'dev';
  const due = rechecksDue(jobs, deps.ledger, build);
  if (!due.length) return [];
  const repos = due.map((job) => job.repo);
  deps.log.write('crew', `recheck for build ${build}: ${due.length} repo(s) that failed or could not run, from clean work folders`, { event: 'recheck.start', build, repos });
  const outcomes: RetryOutcome[] = [];
  for (const job of due) {
    const before = reasonOf(deps.ledger.job(job.repo));
    deps.ledger.mark(recheckKey(build, job.repo));
    deps.disk?.release(job.repo);
    forgetRun(job.repo, deps, build);
    const work = runRepo(job, deps, { retry: true });
    const result = options.guard ? await options.guard(work) : await work;
    outcomes.push({ repo: job.repo, attempt: 1, result, recheck: build });
    if (result === 'deadline') break;
    const now = result === 'done' ? '' : ` (${firstLine(reasonOf(deps.ledger.job(job.repo)))})`;
    const data = { repo: job.repo, event: 'retry.done', attempt: 1, result, recheck: build, error: before };
    deps.log.write('crew', `${job.repo}: recheck for build ${build}: ${result}${now}; before: ${firstLine(before)}`, data);
    deps.disk?.release(job.repo);
  }
  return outcomes;
}
