// The night watchman (--chaos N): runs the crew as a child process, kills it with SIGKILL N times at
// random moments before the deadline, and restarts it after every kill or crash. The crew resumes
// from its checkpoints, so the log shows each stop and where the crew picked up again. A crew that fails after
// the deadline is not restarted: its night is over. A repo that was in progress at two crashes in a row is taken out of
// the night (failed in the ledger, skipped by the crew); the watchman gives up only after more than MAX_CRASHES
// crashes with no repo progress between them.
import { spawn } from 'node:child_process';
import { resumePoint } from './crew.ts';
import type { Disk } from './disk.ts';
import { Ledger } from './ledger.ts';
import type { RunLog } from './log.ts';
import { streamTail } from './process.ts';

export const MAX_CRASHES = 5;
/** Crashes in a row with the same repo in progress before it is taken out of the night. */
export const QUARANTINE_CRASHES = 2;
/** Bytes of the crew's stderr kept to name its last error, and characters of that error kept. */
const STDERR_TAIL_BYTES = 16 * 1024;
const ERROR_CHARS = 200;

export interface WatchmanOptions {
  /** The crew process: usually node src/cli.ts night ... without --chaos. */
  command: string;
  args: string[];
  cwd?: string;
  until: Date;
  /** How many SIGKILLs to deliver before the deadline. */
  kills: number;
  log: RunLog;
  /** Where the crew's ledger and checkpoints live: to say where it picks up again and which repo was in progress. */
  stateDir: string;
  /** Restarts after crashes (not our kills) with no repo progress between them before the watchman gives up. */
  maxCrashes?: number;
  random?: () => number;
  now?: () => Date;
  /** True: the crew's output is not shown (its stderr is still read for its last error). */
  quiet?: boolean;
  /** The disk keeper (src/disk.ts): a crash on a full disk frees space once before it counts towards giving up. */
  disk?: Pick<Disk, 'isFull' | 'freeUp'>;
}

export interface WatchSummary {
  kills: number;
  crashes: number;
  /** 0 when the crew finished its night; the last crash's code when the watchman gave up. */
  exitCode: number;
}

interface ChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  killedByUs: boolean;
  /** The last lines of the crew's stderr. */
  stderr: string;
}

/** The crashes seen so far: the repo in progress at the last ones, and the crashes since the last repo progress. */
interface CrashTrack {
  repo?: string;
  inARow: number;
  lastError: string;
  progress?: string;
  stalled: number;
}

/** N moments (epoch ms) between start and until, in order. */
export function killTimes(start: number, until: number, kills: number, random: () => number = Math.random): number[] {
  const span = Math.max(0, until - start);
  return Array.from({ length: kills }, () => start + random() * span).sort((a, b) => a - b);
}

const MAX_TIMER_MS = 2 ** 31 - 1;

/** Run the child once; the next planned kill (if any) is delivered while it runs and taken off the plan. */
function runChild(options: WatchmanOptions, planned: number[], now: () => Date): Promise<ChildExit> {
  return new Promise((resolve) => {
    const out = options.quiet ? 'ignore' : 'inherit';
    const child = spawn(options.command, options.args, { cwd: options.cwd, stdio: [out, out, 'pipe'] });
    if (!options.quiet) child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
    const stderr = streamTail(child.stderr, STDERR_TAIL_BYTES);
    let killedByUs = false;
    const next = planned[0];
    const timer =
      next === undefined
        ? undefined
        : setTimeout(() => {
            planned.shift();
            killedByUs = true;
            child.kill('SIGKILL');
          }, Math.min(MAX_TIMER_MS, Math.max(0, next - now().getTime())));
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({ code, signal, killedByUs, stderr: stderr().text });
    };
    child.on('error', () => finish(127, null));
    child.on('close', finish);
  });
}

/** The crash's last error: Node's fatal error line, else the last error line, else the last line, else its exit. */
export function lastError(stderr: string, exit: Pick<ChildExit, 'code' | 'signal'>): string {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const line = lines.findLast((l) => l.startsWith('FATAL ERROR')) ?? lines.findLast((l) => /error\b/i.test(l)) ?? lines.at(-1);
  return (line ?? (exit.signal ? `killed by ${exit.signal}` : `exit ${exit.code}`)).slice(0, ERROR_CHARS);
}

function logStop(log: RunLog, exit: ChildExit): void {
  const how = exit.killedByUs ? '' : ` (crashed: ${exit.signal ?? `exit ${exit.code}`})`;
  const data = { event: 'stopped', by: exit.killedByUs ? 'watchman' : 'crash', exitCode: exit.code, signal: exit.signal };
  log.write('system', `process stopped${how}`, data);
}

/** "picked up again from step k of n (repo)": where the crew's checkpoints say it carries on. */
export function logPickUp(log: RunLog, stateDir: string): void {
  const point = resumePoint(stateDir);
  if (!point) {
    log.write('system', 'picked up again; no repo was mid-way', { event: 'picked-up' });
    return;
  }
  log.write('system', `picked up again from step ${point.step} of ${point.of} (${point.repo})`, { event: 'picked-up', ...point });
}

/**
 * A crash while the disk is full: the first one frees space and is not counted (true); later ones count, so a disk
 * that stays full still ends in giving up.
 */
function diskFullCrash(options: WatchmanOptions, freed: { done: boolean }): boolean {
  if (freed.done || !options.disk?.isFull()) return false;
  freed.done = true;
  options.disk.freeUp('the crew crashed while the disk was full');
  options.log.write('system', 'the crew crashed on a full disk; space freed, this crash is not counted', { event: 'disk.crash' });
  return true;
}

/** What the ledger says of every repo's progress: changes whenever a repo moves on a step, finishes or fails. */
function progressOf(stateDir: string): string {
  const jobs = new Ledger({ dir: stateDir }).jobs().map((job) => [job.repo, job.status, job.step]);
  return JSON.stringify([jobs, resumePoint(stateDir) ?? null]);
}

/** Counts a crash: towards the repo in progress (the crew's one "running" job) and towards giving up. */
function countCrash(track: CrashTrack, stateDir: string, exit: ChildExit): void {
  const repo = new Ledger({ dir: stateDir }).jobs().find((job) => job.status === 'running')?.repo;
  track.inARow = repo && repo === track.repo ? track.inARow + 1 : 1;
  track.repo = repo;
  track.lastError = lastError(exit.stderr, exit);
  const progress = progressOf(stateDir);
  track.stalled = progress === track.progress ? track.stalled + 1 : 1;
  track.progress = progress;
}

/** Before the next start: the repo in progress at QUARANTINE_CRASHES crashes in a row fails and is skipped from now on. */
function quarantine(track: CrashTrack, options: WatchmanOptions): void {
  if (!track.repo || track.inARow < QUARANTINE_CRASHES) return;
  const ledger = new Ledger({ dir: options.stateDir });
  const error = `crashed the crew twice (${track.lastError})`;
  ledger.saveJob(track.repo, { status: 'failed', step: ledger.job(track.repo)?.step ?? 1, detail: { error, quarantined: true, failure: 'infrastructure' } });
  options.log.write('system', `${track.repo}: failed: ${error}; skipped for the rest of the night`, { event: 'quarantined', repo: track.repo, error });
  track.repo = undefined;
  track.inARow = 0;
}

export async function watch(options: WatchmanOptions): Promise<WatchSummary> {
  const now = options.now ?? (() => new Date());
  const maxCrashes = options.maxCrashes ?? MAX_CRASHES;
  const planned = killTimes(now().getTime(), options.until.getTime(), options.kills, options.random);
  const summary: WatchSummary = { kills: 0, crashes: 0, exitCode: 0 };
  const freed = { done: false };
  const track: CrashTrack = { inARow: 0, lastError: '', stalled: 0 };
  options.log.write('system', `watchman on duty: ${options.kills} kill(s) planned before ${options.until.toISOString()}`, { event: 'watchman' });
  for (let start = 0; ; start++) {
    if (start > 0) {
      quarantine(track, options);
      logPickUp(options.log, options.stateDir);
    }
    const exit = await runChild(options, planned, now);
    if (exit.code === 0) return summary;
    logStop(options.log, exit);
    if (exit.killedByUs) summary.kills++;
    else if (!diskFullCrash(options, freed)) {
      summary.crashes++;
      countCrash(track, options.stateDir, exit);
    }
    if (!exit.killedByUs && now() >= options.until) {
      options.log.write('system', 'the deadline has passed; not restarting the crew', { event: 'gave-up', reason: 'deadline' });
      return { ...summary, exitCode: exit.code ?? 1 };
    }
    if (track.stalled > maxCrashes) {
      const why = `gave up after ${track.stalled} crashes with no repo progress between them (last error: ${track.lastError})`;
      options.log.write('system', why, { event: 'gave-up', error: track.lastError });
      return { ...summary, exitCode: exit.code ?? 1 };
    }
  }
}
