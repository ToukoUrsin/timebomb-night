import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { surviveDiskFull } from './disk-full.ts';
import { shownPath } from './paths.ts';

/** Write a temp file next to the target, fsync it, then rename over the target; a failed temp file is removed. */
function writeThenRename(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Write JSON durably; a full disk frees space once and never crashes the crew (src/disk-full.ts). */
export function writeJsonAtomic(path: string, value: unknown): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  surviveDiskFull(shownPath(path), () => writeThenRename(path, text));
}

/** Read JSON, or return the fallback when the file does not exist yet. */
export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}

/** File-name-safe form of a repo name such as "owner/repo". */
export function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * "cannot-run": the repo's suite does not run here, so it is skipped (never retried). "skipped": no disk space was
 * left for it tonight; it resumes on the next run.
 */
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cannot-run' | 'skipped';

export interface JobRecord {
  repo: string;
  status: JobStatus;
  step: number;
  updatedAt: string;
  detail?: Record<string, unknown>;
}

/** A job file with the fields every version writes. */
export function isJob(value: unknown): value is JobRecord {
  const job = value as Partial<JobRecord> | null;
  return typeof job?.repo === 'string' && typeof job.status === 'string';
}

/** A repo the watchman took out of the night after it crashed the crew twice (src/watchman.ts): never run again tonight. */
export function isQuarantined(job: JobRecord | undefined): boolean {
  return job?.status === 'failed' && job.detail?.quarantined === true;
}

export type JobUpdate = Pick<JobRecord, 'status' | 'step' | 'detail'>;

export interface LedgerOptions {
  dir?: string;
  now?: () => Date;
}

export class Ledger {
  readonly dir: string;
  readonly #now: () => Date;
  readonly #keys: Record<string, unknown>;

  constructor(options: LedgerOptions = {}) {
    this.dir = options.dir ?? 'state';
    this.#now = options.now ?? (() => new Date());
    this.#keys = readJson<Record<string, unknown>>(this.#keysPath(), {});
  }

  job(repo: string): JobRecord | undefined {
    return readJson<JobRecord | undefined>(this.#jobPath(repo), undefined);
  }

  saveJob(repo: string, update: JobUpdate): JobRecord {
    const record: JobRecord = { repo, ...update, updatedAt: this.#now().toISOString() };
    writeJsonAtomic(this.#jobPath(repo), record);
    return record;
  }

  /** Every job file as it was read, null when it is not JSON: a file written by another version may hold anything. */
  jobFiles(): unknown[] {
    let files: string[];
    try {
      files = readdirSync(join(this.dir, 'jobs')).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
    return files.map((f) => {
      try {
        return readJson<unknown>(join(this.dir, 'jobs', f), null);
      } catch {
        return null;
      }
    });
  }

  /** Every job record, sorted by repo. */
  jobs(): JobRecord[] {
    return this.jobFiles().filter(isJob).sort((a, b) => a.repo.localeCompare(b.repo));
  }

  has(key: string): boolean {
    return Object.hasOwn(this.#keys, key);
  }

  get(key: string): unknown {
    return this.#keys[key];
  }

  /** Every key starting with `prefix`, with its value, in insertion order. */
  entries(prefix: string): Array<[string, unknown]> {
    return Object.entries(this.#keys).filter(([key]) => key.startsWith(prefix));
  }

  mark(key: string, value: unknown = true): void {
    this.#keys[key] = value;
    writeJsonAtomic(this.#keysPath(), this.#keys);
  }

  /** Drop a key (a dismissed group's refusal and verdicts); nothing happens when it is not there. */
  unmark(key: string): void {
    if (!this.has(key)) return;
    delete this.#keys[key];
    writeJsonAtomic(this.#keysPath(), this.#keys);
  }

  /** The record of one durable unit of work (src/units.ts), or undefined when it never finished. */
  record<T>(key: string): T | undefined {
    return readJson<T | undefined>(this.#recordPath(key), undefined);
  }

  /** Each unit gets its own file, so large per-test results never make keys.json slow to rewrite. */
  saveRecord(key: string, value: unknown): void {
    writeJsonAtomic(this.#recordPath(key), value);
  }

  /**
   * Append one record to state/history.jsonl, stamped with the time: every decision, dismissal and finished run of
   * every night, regate and recheck. Nothing ever removes one, so the report can always be rebuilt from it.
   */
  append(record: Record<string, unknown>): void {
    const path = this.#historyPath();
    mkdirSync(dirname(path), { recursive: true });
    const line = `${JSON.stringify({ at: this.#now().toISOString(), ...record })}\n`;
    surviveDiskFull(shownPath(path), () => appendFileSync(path, line));
  }

  /** The history records in the order they were written; a line cut short by a kill is skipped. */
  history(): Array<Record<string, unknown>> {
    const path = this.#historyPath();
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8').split('\n').flatMap((line) => {
      try {
        const value: unknown = line.trim() ? JSON.parse(line) : undefined;
        return typeof value === 'object' && value !== null && !Array.isArray(value) ? [value as Record<string, unknown>] : [];
      } catch {
        return [];
      }
    });
  }

  #historyPath(): string {
    return join(this.dir, 'history.jsonl');
  }

  #recordPath(key: string): string {
    return join(this.dir, 'units', `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`);
  }

  #keysPath(): string {
    return join(this.dir, 'keys.json');
  }

  #jobPath(repo: string): string {
    return join(this.dir, 'jobs', `${safeName(repo)}.json`);
  }
}
