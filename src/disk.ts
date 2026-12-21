// The disk keeper: DATA_DIR is small (5 GB), so a repo's work folders go once it is finished for the night, and
// installs and suites check the free space first. Under MIN_FREE_MB it frees what it can (finished repos' folders,
// the npm and pip caches); when that is not enough the repo is skipped ("no disk space"), the night goes on.
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { safeName, type JobStatus, type Ledger } from './ledger.ts';
import type { RunLog } from './log.ts';
import { childEnv } from './process.ts';

export const DEFAULT_MIN_FREE_MB = 900;
const MB = 1024 * 1024;
const CACHE_TIMEOUT_MS = 120_000;
/** Job statuses whose work folders are no longer needed tonight ("skipped": no disk space). */
const FINISHED: JobStatus[] = ['done', 'cannot-run', 'skipped'];
const CACHE_COMMANDS: Array<[string, string[]]> = [
  ['npm', ['cache', 'clean', '--force']],
  ['python3', ['-m', 'pip', 'cache', 'purge']],
];

/** MIN_FREE_MB; 900 when unset or not a positive number. */
export function minFreeMb(env: NodeJS.ProcessEnv = process.env): number {
  const mb = Number(env.MIN_FREE_MB);
  return Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MIN_FREE_MB;
}

/** Free MB for an unprivileged writer on the file system holding `dir`. */
export function freeMb(dir: string): number {
  const stats = statfsSync(dir);
  return Math.floor((stats.bavail * stats.bsize) / MB);
}

/** Bytes of the files under `path` (0 when it does not exist); symlinks count as themselves. */
export function folderBytes(path: string): number {
  let entries;
  try {
    entries = readdirSync(path, { recursive: true, withFileTypes: true });
  } catch {
    return 0;
  }
  return entries.reduce((total, entry) => (entry.isFile() ? total + lstatSync(join(entry.parentPath, entry.name)).size : total), 0);
}

/** A cache-cleaning command, run once; its failure (e.g. no pip here) only means there was nothing to clean. */
function runCacheCommand(command: string, args: string[]): void {
  spawnSync(command, args, { env: childEnv({}), stdio: 'ignore', timeout: CACHE_TIMEOUT_MS });
}

export class NoDiskSpaceError extends Error {}

export interface DiskOptions {
  /** DATA_DIR: whose free space counts. */
  dataDir: string;
  /** Clones (work/<repo>), fix worktrees (work/fixes/<repo>) and virtual environments (work/venvs/<repo>). */
  workDir: string;
  ledger: Ledger;
  log: RunLog;
  env?: NodeJS.ProcessEnv;
  /** Free MB of a folder (statfs by default). */
  free?: (dir: string) => number;
  /** Runs one cache-cleaning command (spawnSync by default). */
  runSync?: (command: string, args: string[]) => void;
}

export class Disk {
  readonly #options: DiskOptions;
  readonly #free: (dir: string) => number;
  readonly #min: number;
  #short = false;

  constructor(options: DiskOptions) {
    this.#options = options;
    this.#free = options.free ?? freeMb;
    this.#min = minFreeMb(options.env);
  }

  /** True when DATA_DIR has less than MIN_FREE_MB free. */
  isFull(): boolean {
    return this.#freeNow() < this.#min;
  }

  /** Remove a repo's clone, fix worktrees and virtual environment; logged when there was any. Returns the MB freed. */
  release(repo: string): number {
    const { workDir, log } = this.#options;
    const folders = [join(workDir, safeName(repo)), join(workDir, 'fixes', safeName(repo)), join(workDir, 'venvs', safeName(repo))];
    const present = folders.filter((folder) => lstatOrUndefined(folder));
    if (!present.length) return 0;
    const mb = Math.round(present.reduce((total, folder) => total + folderBytes(folder), 0) / MB);
    for (const folder of present) rmSync(folder, { recursive: true, force: true });
    log.write('crew', `${repo}: work folder removed (${mb} MB freed)`, { repo, event: 'work.removed', mb });
    return mb;
  }

  /** Free what can be: finished repos' work folders, then the npm and pip caches; logs what was freed. */
  freeUp(why: string): void {
    const { ledger, log } = this.#options;
    const before = this.#freeNow();
    const finished = ledger.jobs().filter((job) => FINISHED.includes(job.status));
    const folders = finished.reduce((total, job) => total + this.release(job.repo), 0);
    for (const [command, args] of CACHE_COMMANDS) (this.#options.runSync ?? runCacheCommand)(command, args);
    const freed = Math.max(0, this.#freeNow() - before);
    const caches = Math.max(0, freed - folders);
    const message = `low disk space (${why}): freed ${freed} MB, ${folders} MB from finished repos' work folders, ${caches} MB from the npm and pip caches`;
    log.write('system', message, { event: 'disk.freed', why, freedMb: freed, foldersMb: folders, cachesMb: caches });
  }

  /** Before an install or a suite run: free space under MIN_FREE_MB; still short, throw (and remember the shortage). */
  ensureSpace(): void {
    if (!this.isFull()) return;
    this.freeUp(`${this.#freeNow()} MB free, MIN_FREE_MB is ${this.#min}`);
    if (!this.isFull()) return;
    this.#short = true;
    throw new NoDiskSpaceError(`no disk space: ${this.#freeNow()} MB free, MIN_FREE_MB is ${this.#min}`);
  }

  /** True once after ensureSpace found the disk still short: the repo that stopped on it is skipped. */
  takeShortage(): boolean {
    const short = this.#short;
    this.#short = false;
    return short;
  }

  #freeNow(): number {
    return this.#free(this.#options.dataDir);
  }
}

function lstatOrUndefined(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}
