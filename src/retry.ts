// Infrastructure failures (src/failures.ts) are retried: on a later start, once per watch-mode round and on demand
// (retry-failed), each up to MAX_RETRIES more times in all, counted in the ledger so a stop never resets the count.
import { runRepo, type CrewDeps, type RepoJob, type RepoResult } from './crew.ts';
import { failureOf } from './failures.ts';
import type { Ledger } from './ledger.ts';

export const MAX_RETRIES = 2;

const retriesKey = (repo: string) => `retries:${repo}`;

/** How many retries the repo has had. */
export const retriesOf = (ledger: Ledger, repo: string): number => Number(ledger.get(retriesKey(repo)) ?? 0) || 0;

export interface RetryOutcome {
  repo: string;
  attempt: number;
  result: RepoResult | 'deadline';
}

export interface RetryOptions {
  /** Wraps each run, e.g. to stop at the deadline (beforeDeadline). */
  guard?: (work: Promise<RepoResult>) => Promise<RepoResult | 'deadline'>;
}

/** The jobs whose repo failed for an infrastructure reason and still has a retry left. */
export function retriesDue(jobs: RepoJob[], ledger: Ledger): RepoJob[] {
  return jobs.filter((job) => failureOf(ledger.job(job.repo)) === 'infrastructure' && retriesOf(ledger, job.repo) < MAX_RETRIES);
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
    deps.log.write('crew', `${job.repo}: retry ${attempt} of ${MAX_RETRIES} after an infrastructure failure: ${error}`, { repo: job.repo, event: 'retry.start', attempt, error });
    const work = runRepo(job, deps, { retry: true });
    const result = options.guard ? await options.guard(work) : await work;
    outcomes.push({ repo: job.repo, attempt, result });
    if (result === 'deadline') break;
    deps.log.write('crew', `${job.repo}: retry ${attempt} of ${MAX_RETRIES}: ${result}`, { repo: job.repo, event: 'retry.done', attempt, result, error });
    deps.disk?.release(job.repo);
  }
  return outcomes;
}
