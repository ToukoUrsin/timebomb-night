// The night watchman (--chaos N): runs the crew as a child process, kills it with SIGKILL N times at
// random moments before the deadline, and restarts it after every kill or crash. The crew resumes
// from its checkpoints, so the log shows each stop and where the crew picked up again. A crew that fails after
// the deadline is not restarted: its night is over.
import { spawn, type StdioOptions } from 'node:child_process';
import { resumePoint } from './crew.ts';
import type { Disk } from './disk.ts';
import type { RunLog } from './log.ts';

export const MAX_CRASHES = 5;

export interface WatchmanOptions {
  /** The crew process: usually node src/cli.ts night ... without --chaos. */
  command: string;
  args: string[];
  cwd?: string;
  until: Date;
  /** How many SIGKILLs to deliver before the deadline. */
  kills: number;
  log: RunLog;
  /** Where the crew's checkpoints live, to say where it picks up again. */
  stateDir: string;
  /** Restarts after crashes (not our kills) before the watchman gives up. */
  maxCrashes?: number;
  random?: () => number;
  now?: () => Date;
  stdio?: StdioOptions;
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
    const child = spawn(options.command, options.args, { cwd: options.cwd, stdio: options.stdio ?? 'inherit' });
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
      resolve({ code, signal, killedByUs });
    };
    child.on('error', () => finish(127, null));
    child.on('exit', finish);
  });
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

export async function watch(options: WatchmanOptions): Promise<WatchSummary> {
  const now = options.now ?? (() => new Date());
  const maxCrashes = options.maxCrashes ?? MAX_CRASHES;
  const planned = killTimes(now().getTime(), options.until.getTime(), options.kills, options.random);
  const summary: WatchSummary = { kills: 0, crashes: 0, exitCode: 0 };
  const freed = { done: false };
  options.log.write('system', `watchman on duty: ${options.kills} kill(s) planned before ${options.until.toISOString()}`, { event: 'watchman' });
  for (let start = 0; ; start++) {
    if (start > 0) logPickUp(options.log, options.stateDir);
    const exit = await runChild(options, planned, now);
    if (exit.code === 0) return summary;
    logStop(options.log, exit);
    if (exit.killedByUs) summary.kills++;
    else if (!diskFullCrash(options, freed)) summary.crashes++;
    if (!exit.killedByUs && now() >= options.until) {
      options.log.write('system', 'the deadline has passed; not restarting the crew', { event: 'gave-up', reason: 'deadline' });
      return { ...summary, exitCode: exit.code ?? 1 };
    }
    if (summary.crashes > maxCrashes) {
      options.log.write('system', `gave up after ${summary.crashes} crashes`, { event: 'gave-up' });
      return { ...summary, exitCode: exit.code ?? 1 };
    }
  }
}
