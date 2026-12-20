import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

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
}

export interface RunLog {
  readonly humanPath: string;
  readonly eventsPath: string;
  write(role: string, message: string, data?: Record<string, unknown>): LogEvent;
}

/** "HH:MM role message" in UTC, always on one line. */
export function formatLine(event: LogEvent): string {
  const hhmm = event.ts.slice(11, 16);
  return `${hhmm} ${event.role} ${event.message.replace(/\s*\r?\n\s*/g, ' ')}`;
}

export function createRunLog(options: RunLogOptions = {}): RunLog {
  const dir = options.dir ?? 'runs';
  const now = options.now ?? (() => new Date());
  const nightDate = options.nightDate ?? now().toISOString().slice(0, 10);
  const humanPath = join(dir, `night-${nightDate}.log`);
  const eventsPath = join(dir, 'events.jsonl');
  mkdirSync(dir, { recursive: true });

  function write(role: string, message: string, data?: Record<string, unknown>): LogEvent {
    const event: LogEvent = { ts: now().toISOString(), role, message, ...(data ? { data } : {}) };
    appendFileSync(humanPath, `${formatLine(event)}\n`);
    appendFileSync(eventsPath, `${JSON.stringify(event)}\n`);
    return event;
  }

  return { humanPath, eventsPath, write };
}
