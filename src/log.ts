import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { surviveDiskFull } from './disk-full.ts';
import { shownPath } from './paths.ts';

export interface LogEvent {
  ts: string;
  role: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface RunLogOptions {
  dir?: string;
  now?: () => Date;
  /** Date in the log file name (YYYY-MM-DD); defaults to the clock's UTC date when the log is created. */
  nightDate?: string;
  /** Also gets every human line as it is written (e.g. to show the night in a terminal). */
  echo?: (line: string) => void;
}

export interface RunLog {
  readonly humanPath: string;
  readonly eventsPath: string;
  write(role: string, message: string, data?: Record<string, unknown>): LogEvent;
  /** Only to events.jsonl: bookkeeping a human reader does not need (e.g. each finished unit of work). */
  record(role: string, message: string, data?: Record<string, unknown>): LogEvent;
}

/** "2m 13s" (or "4s") for a log line. */
export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
}

/** "HH:MM role message" in UTC, always on one line. */
export function formatLine(event: LogEvent): string {
  const hhmm = event.ts.slice(11, 16);
  return `${hhmm} ${event.role} ${event.message.replace(/\s+/g, (space) => (space.includes('\n') ? ' ' : space))}`;
}

/**
 * Append to a log file, recreating its folder when it was removed while the crew runs. A log write never fails a
 * crew step: a full disk frees space once (src/disk-full.ts); when the file still cannot be written, the text goes
 * to stderr instead.
 */
export function appendLog(path: string, text: string): void {
  try {
    surviveDiskFull(`${shownPath(path)} (${text.trimEnd()})`, () => {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, text);
    });
  } catch (error) {
    process.stderr.write(`cannot write ${shownPath(path)} (${(error as Error).message}): ${text}`);
  }
}

export function createRunLog(options: RunLogOptions = {}): RunLog {
  const dir = options.dir ?? 'runs';
  const now = options.now ?? (() => new Date());
  const nightDate = options.nightDate ?? now().toISOString().slice(0, 10);
  const humanPath = join(dir, `night-${nightDate}.log`);
  const eventsPath = join(dir, 'events.jsonl');

  function record(role: string, message: string, data?: Record<string, unknown>): LogEvent {
    const event: LogEvent = { ts: now().toISOString(), role, message, ...(data ? { data } : {}) };
    appendLog(eventsPath, `${JSON.stringify(event)}\n`);
    return event;
  }

  function write(role: string, message: string, data?: Record<string, unknown>): LogEvent {
    const event = record(role, message, data);
    const line = formatLine(event);
    appendLog(humanPath, `${line}\n`);
    options.echo?.(line);
    return event;
  }

  return { humanPath, eventsPath, write, record };
}
