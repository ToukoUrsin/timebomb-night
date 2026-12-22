// "What went wrong", grouped by cause: the runs of crashes with one cause are one line (their count, their times and how
// each ended), the watchman's planned kills are one line and the developer's redeploys are one line. The raw stop and
// pick-up lines stay in the report as they were; this is the version a reader takes in at a glance.
import type { LogEvent } from './log.ts';

export type WrongCause = 'disk-full' | 'out-of-memory' | 'crash' | 'watchman' | 'redeploy';

/** One line of "what went wrong": its cause, how many stops, when (ISO times) and the line itself. */
export interface WrongGroup {
  cause: WrongCause;
  count: number;
  times: string[];
  text: string;
}

/** A run of crashes with one cause, and how it ended. */
interface Episode {
  cause: 'disk-full' | 'out-of-memory' | 'crash';
  repo?: string;
  tests?: number;
  how: string;
  times: string[];
  /** Set when the night stopped after these crashes: "deadline" or "crashes". */
  stoppedNight?: string;
  quarantined?: string;
  restarted?: string;
}

const DISK = /ENOSPC|no space left on device/i;
const MEMORY = /heap out of memory|allocation failed|out of memory/i;
/** Events of a process that only started (or picked up) and did no work before it stopped. */
const QUIET = new Set(['watchman', 'picked-up', 'night.start']);

const kindOf = (event: LogEvent) => String(event.data?.event ?? '');
const hhmm = (ts: string) => ts.slice(11, 16);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const span = (times: string[]) => (hhmm(times[0]) === hhmm(times.at(-1)!) ? `at ${hhmm(times[0])}` : `${hhmm(times[0])}-${hhmm(times.at(-1)!)}`);

/** The repo the crew was on in `window`, and the most tests one of its suite runs passed in `before`. */
function repoAt(window: LogEvent[], before: LogEvent[]): { repo?: string; tests?: number } {
  const repo = window.findLast((e) => typeof e.data?.repo === 'string')?.data?.repo as string | undefined;
  const passed = before.filter((e) => kindOf(e) === 'suite.finish' && e.data?.repo === repo).map((e) => Number(e.data?.passed) || 0);
  return { repo, ...(passed.length && { tests: Math.max(...passed) }) };
}

/** Why the crew crashed, from its stop and the events since the stop before: a full disk, memory, or just the exit. */
function crashCause(stop: LogEvent, window: LogEvent[]): Pick<Episode, 'cause' | 'how'> {
  const how = typeof stop.data?.signal === 'string' ? stop.data.signal : `exit ${stop.data?.exitCode ?? 'unknown'}`;
  if (window.some((e) => DISK.test(e.message) || kindOf(e) === 'no-disk')) return { cause: 'disk-full', how };
  if (how === 'SIGABRT' || window.some((e) => MEMORY.test(e.message))) return { cause: 'out-of-memory', how };
  return { cause: 'crash', how };
}

const CAUSE_NAME: Record<Episode['cause'], string> = { 'disk-full': 'Disk full (ENOSPC)', 'out-of-memory': 'Out of memory', crash: 'Crashed' };

/** Where a crash run happened: the repo and its tests for memory, how and where for a plain crash. */
function whereOf(e: Episode): string {
  if (e.cause === 'disk-full') return '';
  if (e.cause === 'out-of-memory') return [e.repo, e.tests && `${e.tests.toLocaleString('en-US')} tests`].filter(Boolean).join(', ');
  return [e.how, e.repo].filter(Boolean).join(', ');
}

/** The cause of crash runs of one cause, with every distinct place they happened. */
function causeLabel(runs: Episode[]): string {
  const where = [...new Set(runs.map(whereOf).filter(Boolean))];
  return `${CAUSE_NAME[runs[0].cause]}${where.length ? ` (${where.join('; ')})` : ''}`;
}

const crashes = (n: number) => plural(n, 'crash', 'crashes');

/** How a crash run ended: ", picked up again" or ", then the watchman stopped the night", with a quarantine or restart. */
function endingOf(e: Episode): string {
  return [
    e.stoppedNight ? `, then the watchman stopped the night${e.stoppedNight === 'deadline' ? ' (the deadline had passed)' : ''}` : ', picked up again',
    e.quarantined && `; ${e.quarantined} quarantined`,
    e.restarted && `; restarted ${hhmm(e.restarted)}`,
  ].filter(Boolean).join('');
}

/** One line for every crash run of one cause: each run's time range, the total, and how each run ended. */
function causeLine(runs: Episode[]): WrongGroup {
  const times = runs.flatMap((e) => e.times);
  const head = `${causeLabel(runs)} ${runs.map((e) => span(e.times)).join(' and ')}: ${crashes(times.length)}`;
  const endings = runs.length === 1 ? endingOf(runs[0]) : ` (${runs.map((e) => `${span(e.times)}: ${crashes(e.times.length)}${endingOf(e)}`).join(' / ')})`;
  return { cause: runs[0].cause, count: times.length, times, text: `${head}${endings}` };
}

/** The crash runs grouped by cause, in the order each cause first happened. */
function byCause(episodes: Episode[]): Episode[][] {
  const runs = new Map<Episode['cause'], Episode[]>();
  for (const e of episodes) runs.set(e.cause, [...(runs.get(e.cause) ?? []), e]);
  return [...runs.values()];
}

/** Walks the events once, keeping the crash runs, the kills and the redeploys. */
class Night {
  episodes: Episode[] = [];
  kills: string[] = [];
  redeploys: string[] = [];
  resumed = 0;
  /** The last crash run while nothing else has happened since: the next crash may join it, a restart may end it. */
  private open?: Episode;
  /** Where the events since the last stop or give-up begin. */
  private since = 0;
  private killWaiting = false;

  read(event: LogEvent, i: number, events: LogEvent[]): void {
    const kind = kindOf(event);
    if (kind === 'picked-up' && this.killWaiting) {
      this.resumed++;
      this.killWaiting = false;
    }
    if (kind === 'quarantined' && this.episodes.length) this.episodes.at(-1)!.quarantined = String(event.data?.repo ?? '');
    if (kind === 'gave-up') {
      if (this.open) this.open.stoppedNight = String(event.data?.reason ?? 'crashes');
      this.since = i + 1;
    }
    if (kind === 'stopped') this.stopped(event, events, i);
  }

  private stopped(event: LogEvent, events: LogEvent[], i: number): void {
    const by = event.data?.by;
    const window = events.slice(this.since, i);
    this.since = i + 1;
    this.killWaiting = by === 'watchman';
    if (by === 'outside') this.foundStopped(event, window);
    else if (by === 'watchman') this.kills.push(event.ts);
    else this.crashed(event, window, events.slice(0, i));
    if (by === 'watchman' || by === 'outside') this.open = undefined;
  }

  /**
   * A stop found on restart. Right after a crash run, with no work since, the night had stopped on those crashes and
   * this is its restart (the give-up line may be missing when the disk was full); otherwise the developer redeployed.
   */
  private foundStopped(event: LogEvent, window: LogEvent[]): void {
    if (this.open && window.every((e) => QUIET.has(kindOf(e)))) {
      this.open.stoppedNight ??= 'crashes';
      this.open.restarted = window.find((e) => kindOf(e) === 'watchman')?.ts ?? event.ts;
    } else this.redeploys.push(event.ts);
  }

  private crashed(event: LogEvent, window: LogEvent[], before: LogEvent[]): void {
    const cause = crashCause(event, window);
    if (this.open && !this.open.stoppedNight && (cause.cause === this.open.cause || cause.cause === 'crash')) {
      this.open.times.push(event.ts);
      return;
    }
    this.open = { ...cause, ...repoAt(window, before), times: [event.ts] };
    this.episodes.push(this.open);
  }
}

const killsLine = (kills: string[], resumed: number): WrongGroup => ({
  cause: 'watchman', count: kills.length, times: kills,
  text: `Planned kills by the watchman (chaos): ${kills.length}, ${resumed >= kills.length ? 'every one resumed' : `${resumed} resumed`} (${kills.map(hhmm).join(', ')})`,
});

/** Restarts closer than this to the one before are the same deploy (a deploy restarts the machine more than once). */
const SAME_DEPLOY_MS = 3 * 60_000;

/** The first restart of each deploy. */
const deploys = (restarts: string[]) => restarts.filter((ts, i) => i === 0 || Date.parse(ts) - Date.parse(restarts[i - 1]) >= SAME_DEPLOY_MS);

function redeploysLine(restarts: string[]): WrongGroup {
  const times = deploys(restarts);
  return { cause: 'redeploy', count: times.length, times, text: `Redeploys by the developer: ${times.length} (${times.map(hhmm).join(', ')})` };
}

/** The interruptions of the night grouped by cause: the crash runs, one line per cause in the order they happened, then the kills, then the redeploys. */
export function groupInterruptions(events: LogEvent[]): WrongGroup[] {
  const night = new Night();
  events.forEach((event, i) => night.read(event, i, events));
  return [
    ...byCause(night.episodes).map(causeLine),
    ...(night.kills.length ? [killsLine(night.kills, night.resumed)] : []),
    ...(night.redeploys.length ? [redeploysLine(night.redeploys)] : []),
  ];
}
