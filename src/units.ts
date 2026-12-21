// Durable units of work inside the long crew steps: each install, suite run at a date, confirmation run, bisect
// probe and gate run is recorded in the ledger when it finishes, so a resume after a kill reads it back instead
// of running it again.
import { createHash, randomUUID } from 'node:crypto';
import type { Ledger } from './ledger.ts';
import type { RunLog } from './log.ts';

/** This process; a unit finished by another one was done before a stop. */
const THIS_PROCESS = randomUUID();

export interface Unit {
  /** Who logs it: traveller, bisector, fixer or gatekeeper. */
  role: string;
  repo: string;
  /** install, suite, confirm, probe, fix, gate-files, speed or gate. */
  kind: string;
  /** The commit the work ran on (for an install: the lockfile's hash). */
  commit: string;
  /** The date of a suite run (TODAY or ISO), or the folder of an install. */
  at: string;
  /** The test files of a run narrowed to them (a confirmation run, a probe or a group's gate run). */
  files?: string[];
  /** Set when a run uses another clock than the suite's own (libfaketime for a group confirmed there). */
  clock?: 'faketime';
  /** How the log names it: "2027-01-01", "the install", ... */
  label: string;
}

interface UnitRecord<T> {
  value: T;
  /** Set when the unit was cleared on purpose (e.g. "reopened by regate"): it runs again, logged as a redo. */
  cleared?: string;
  process: string;
  finishedAt: string;
  /** Set once the reuse after a stop was logged, so it is logged once. */
  reuseLogged?: boolean;
}

export interface OnceOptions<T> {
  /** Says what the unit found, for the reuse line: "4 new failures". */
  describe: (value: T) => string;
  /** False when the recorded work is gone (e.g. node_modules deleted): the unit runs again, on purpose. */
  stillValid?: () => boolean;
  /** The whole reuse line after "<repo>: ", when the default one does not say enough. */
  reused?: (value: T) => string;
}

export type DoOnce = <T>(unit: Unit, work: () => Promise<T>, options: OnceOptions<T>) => Promise<T>;

export const shortHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

export function unitKey(unit: Unit): string {
  const files = unit.files ? [shortHash(unit.files.join('\n'))] : [];
  return ['unit', unit.repo, unit.commit, unit.kind, unit.at, ...files, ...(unit.clock ? [unit.clock] : [])].join(':');
}

function logReuse<T>(unit: Unit, key: string, record: UnitRecord<T>, options: OnceOptions<T>, deps: { ledger: Ledger; log?: RunLog }): void {
  if (record.process === THIS_PROCESS || record.reuseLogged) return;
  const line = options.reused?.(record.value) ?? `${unit.label} already done before the stop (${options.describe(record.value)}), not run again`;
  const message = `${unit.repo}: ${line}`;
  deps.log?.write(unit.role, message, { repo: unit.repo, event: 'unit.reused', unit: key });
  deps.ledger.saveRecord(key, { ...record, reuseLogged: true });
}

/**
 * Runs each unit at most once: a finished unit is read back from the ledger (and its reuse after a stop logged
 * once). Every unit that does run leaves one "unit.done" event, which the replay check counts.
 */
export function unitsOnce(ledger: Ledger, log?: RunLog, now: () => Date = () => new Date()): DoOnce {
  return async (unit, work, options) => {
    const key = unitKey(unit);
    const saved = ledger.record<UnitRecord<Awaited<ReturnType<typeof work>>>>(key);
    const valid = options.stillValid?.() ?? true;
    if (saved && !saved.cleared && valid) {
      logReuse(unit, key, saved, options, { ledger, log });
      return saved.value;
    }
    const value = await work();
    ledger.saveRecord(key, { value, process: THIS_PROCESS, finishedAt: now().toISOString() });
    const redo = saved ? { redo: saved.cleared ?? 'its result was gone' } : {};
    log?.record(unit.role, `${unit.repo}: ${unit.label} recorded`, { repo: unit.repo, event: 'unit.done', unit: key, ...redo });
    return value;
  };
}

/** Clear a finished unit on purpose, saying why: its next run is a logged redo, not a repeat. False when it never finished. */
export function clearUnit(ledger: Ledger, unit: Unit, why: string): boolean {
  const key = unitKey(unit);
  if (!ledger.record(key)) return false;
  ledger.saveRecord(key, { cleared: why });
  return true;
}
