const DAY_MS = 24 * 60 * 60 * 1000;
/** A first failing date this close to now is probed once more before it is accepted. */
export const NEAR_MS = 2 * DAY_MS;

/** Thrown by a probe that got no results even from the whole suite: the bisect stops, its date is not narrowed. */
export class NoProbeResults extends Error {}

/** What the Bisector says about a group: its first failing date, and why it was not narrowed when it was not. */
export interface Bisected {
  firstFailingDate: string;
  notNarrowed?: string;
}

/** The traveller's date kept, the reason said: "first failing date not narrowed (reason)". */
export const notNarrowed = (failsAt: string, reason: string): Bisected => ({ firstFailingDate: failsAt, notNarrowed: `first failing date not narrowed (${reason})` });

/**
 * Binary search for the first day the predicate fails, between `start` (known to pass)
 * and `end` (known to fail). Candidates are `start + k days`, the last one clamped to `end`,
 * so the answer is precise to one day. Returns the first failing candidate.
 */
export async function firstFailingDay(
  start: Date,
  end: Date,
  fails: (at: Date) => Promise<boolean>,
): Promise<Date> {
  if (end.getTime() <= start.getTime()) throw new RangeError('end must be after start');
  const last = Math.ceil((end.getTime() - start.getTime()) / DAY_MS);
  const at = (k: number) => new Date(Math.min(start.getTime() + k * DAY_MS, end.getTime()));
  let pass = 0;
  let fail = last;
  while (fail - pass > 1) {
    const mid = Math.floor((pass + fail) / 2);
    if (await fails(at(mid))) fail = mid;
    else pass = mid;
  }
  return at(fail);
}
