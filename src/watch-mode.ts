// Watch mode: after every repo had its turn, the night keeps its post until the deadline. Once, the groups refused by
// rule a are gated again on their saved diff; then every WATCH_INTERVAL_MIN minutes each finished repo's upstream
// default branch is read with git ls-remote, and a repo whose head moved runs its workflow again at the new commit.
// Its state lives in the ledger, so a process stopped mid-watch picks up where it was.
import { REGATE_RULE, regate, runRepo, testedKey, type CrewDeps, type FleetEntry, type RepoJob, type RepoResult } from './crew.ts';
import type { Ledger } from './ledger.ts';
import { runProcess, type ProcessRunner } from './process.ts';
import { retryFailed } from './retry.ts';

const DEFAULT_WATCH_INTERVAL_MIN = 30;
const MAX_TIMER_MS = 2 ** 31 - 1;
const LS_REMOTE_TIMEOUT_MS = 60_000;

/** WATCH_INTERVAL_MIN in milliseconds; 30 minutes when unset or not a positive number. */
export function watchIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const minutes = Number(env.WATCH_INTERVAL_MIN);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_WATCH_INTERVAL_MIN) * 60_000;
}

/** The head commit of the repo's upstream default branch, from git ls-remote. */
export async function upstreamHead(entry: FleetEntry, run: ProcessRunner = runProcess): Promise<string> {
  const url = entry.cloneUrl ?? `https://github.com/${entry.repo}.git`;
  const result = await run({ command: 'git', args: ['ls-remote', url, 'HEAD'], timeoutMs: LS_REMOTE_TIMEOUT_MS });
  const head = result.exitCode === 0 ? result.stdout.trim().split(/\s+/)[0] : '';
  if (!/^[0-9a-f]{40,64}$/.test(head ?? '')) throw new Error(`git ls-remote found no HEAD: ${result.stderr.trim().slice(-200)}`);
  return head;
}

/** `work`, or "deadline" when the deadline comes first (the crew's checkpoints make stopping safe). */
export function beforeDeadline<T>(work: Promise<T>, until: Date, now: () => Date): Promise<T | 'deadline'> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'deadline'>((done) => {
    timer = setTimeout(() => done('deadline'), Math.min(MAX_TIMER_MS, Math.max(0, until.getTime() - now().getTime())));
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

const rerunKey = (repo: string) => `rerun:${repo}`;
const baseKey = (repo: string) => `watch:base:${repo}`;

/** The job of a repo's latest watch-mode run (its commit), so a resume after a stop carries on with the same commit. */
export function withRerunCommit(job: RepoJob, ledger: Ledger): RepoJob {
  const commit = ledger.get(rerunKey(job.repo));
  return typeof commit === 'string' ? { ...job, commit } : job;
}

/** The commit a repo last ran at: its latest re-run, else the one its suite ran on, else the head seen first. */
function lastRunAt(ledger: Ledger, repo: string, head: string): unknown {
  for (const key of [rerunKey(repo), testedKey(repo), baseKey(repo)]) if (ledger.has(key)) return ledger.get(key);
  ledger.mark(baseKey(repo), head);
  return head;
}

export interface WatchOptions {
  jobs: RepoJob[];
  until: Date;
  deps: CrewDeps;
  /** The upstream head of one repo (upstreamHead by default). */
  upstream: (job: RepoJob) => Promise<string>;
  intervalMs: number;
  sleep: (ms: number) => Promise<void>;
}

export interface WatchResult {
  rounds: number;
  /** True when the deadline cut a re-run off (it resumes next time). */
  deadline: boolean;
}

const count = (n: number) => `${n} repo${n === 1 ? '' : 's'}`;

/** Once per night: the refusals of rule a, decided before the gate was fixed, are gated again (Tirion is not run). */
async function regateOnce(options: WatchOptions): Promise<void> {
  const { deps } = options;
  const key = `watch:regated:${options.until.toISOString()}`;
  if (deps.ledger.has(key)) return;
  const result = await regate(deps);
  for (const o of result.decided) {
    deps.log.write('crew', `watch: regated ${o.repo} ${o.group}: ${o.status}${o.rule ? ` (${o.rule})` : ''}`, { event: 'watch.regated', repo: o.repo, group: o.group, status: o.status, rule: o.rule });
  }
  const fixed = result.decided.filter((o) => o.status === 'fixed').length;
  const summary = `watch: regate of rule ${REGATE_RULE}: ${result.reopened} re-opened, ${result.decided.length} decided again, ${fixed} fixed`;
  deps.log.write('crew', summary, { event: 'watch.regate', reopened: result.reopened, decided: result.decided.length, fixed });
  deps.ledger.mark(key, true);
}

interface Moved {
  job: RepoJob;
  commit: string;
}

/** One check round: every finished repo's upstream head against the commit it last ran at, logged as one line. */
async function checkRound(options: WatchOptions): Promise<Moved[]> {
  const { ledger, log } = options.deps;
  const watched = options.jobs.filter((job) => ledger.job(job.repo)?.status === 'done');
  const moved: Moved[] = [];
  const unreadable: string[] = [];
  for (const job of watched) {
    try {
      const head = await options.upstream(job);
      if (lastRunAt(ledger, job.repo, head) !== head) moved.push({ job, commit: head });
    } catch {
      unreadable.push(job.repo);
    }
  }
  const repos = moved.map((m) => m.job.repo);
  const what = repos.length ? `${repos.length} moved upstream: ${repos.join(', ')}` : 'nothing moved upstream';
  const failed = unreadable.length ? `; could not read ${unreadable.join(', ')}` : '';
  log.write('crew', `watch: ${count(watched.length)} checked, ${what}${failed}`, { event: 'watch.round', checked: watched.length, moved: repos, unreadable });
  return moved;
}

/** Run a moved repo's workflow again at its new commit; every unit is keyed by commit, so only new work runs. */
async function rerun({ job, commit }: Moved, options: WatchOptions, now: () => Date): Promise<RepoResult | 'deadline'> {
  const { deps } = options;
  deps.ledger.mark(rerunKey(job.repo), commit);
  const result = await beforeDeadline(runRepo({ ...job, commit }, deps), options.until, now);
  if (result === 'deadline') return result;
  deps.log.write('crew', `watch: ${job.repo} re-run at ${commit.slice(0, 7)}: ${result}`, { event: 'watch.rerun', repo: job.repo, commit, result });
  deps.disk?.release(job.repo);
  return result;
}

/** Wait for the next round (or the deadline); false once the deadline has come. */
async function waitForRound(options: WatchOptions, now: () => Date, roundKey: string): Promise<boolean> {
  const last = options.deps.ledger.get(roundKey);
  const next = typeof last === 'string' ? Date.parse(last) + options.intervalMs : now().getTime();
  for (let wait = Math.min(next, options.until.getTime()) - now().getTime(); wait > 0; wait = Math.min(next, options.until.getTime()) - now().getTime()) {
    await options.sleep(Math.min(wait, MAX_TIMER_MS));
  }
  return now() < options.until;
}

/** Keep watch until the deadline: the regate once, then a check round every interval. */
export async function keepWatch(options: WatchOptions): Promise<WatchResult> {
  const { deps } = options;
  const now = deps.now ?? (() => new Date());
  deps.log.write('crew', `watch mode until ${options.until.toISOString()}: upstream checked every ${options.intervalMs / 60_000} min`, { event: 'watch.start' });
  await regateOnce(options);
  const roundKey = `watch:last-round:${options.until.toISOString()}`;
  let rounds = 0;
  while (await waitForRound(options, now, roundKey)) {
    const moved = await checkRound(options);
    deps.ledger.mark(roundKey, now().toISOString());
    rounds++;
    for (const m of moved) {
      if ((await rerun(m, options, now)) === 'deadline') {
        deps.log.write('crew', `deadline reached during the re-run of ${m.job.repo}; it resumes next time`, { event: 'deadline', repo: m.job.repo });
        return { rounds, deadline: true };
      }
    }
    // Once per round: the infrastructure failures that still have a retry left.
    const retried = await retryFailed(options.jobs, deps, { guard: (work) => beforeDeadline(work, options.until, now) });
    if (retried.at(-1)?.result === 'deadline') return { rounds, deadline: true };
  }
  deps.log.write('crew', `watch over at the deadline after ${rounds} round(s)`, { event: 'watch.end', rounds });
  return { rounds, deadline: false };
}
