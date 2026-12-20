const DAY_MS = 24 * 60 * 60 * 1000;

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
