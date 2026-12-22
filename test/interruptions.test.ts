import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupInterruptions } from '../src/interruptions.ts';
import type { LogEvent } from '../src/log.ts';

const at = (hhmm: string, data: Record<string, unknown>, message = 'm'): LogEvent => ({ ts: `2026-12-22T${hhmm}:00.000Z`, role: 'system', message, data });
const stop = (hhmm: string, by: string, more: Record<string, unknown> = {}) => at(hhmm, { event: 'stopped', by, ...more });
const pickUp = (hhmm: string) => at(hhmm, { event: 'picked-up', repo: 'jshttp/cookie', step: 3, of: 6 });

/** Ten planned kills, each picked up again: twenty lines of stop and pick-up. */
const kills = Array.from({ length: 10 }, (_, i) => [stop(`01:${10 + i * 2}`, 'watchman'), pickUp(`01:${11 + i * 2}`)]).flat();

const night: LogEvent[] = [
  at('01:00', { event: 'watchman' }),
  ...kills,
  at('03:00', { repo: 'a/disk' }, 'ENOSPC: no space left on device'),
  stop('03:01', 'crash', { exitCode: 1 }),
  pickUp('03:02'),
  at('03:02', { repo: 'a/disk' }, 'ENOSPC: no space left on device'),
  stop('03:03', 'crash', { exitCode: 1 }),
  at('03:04', { event: 'gave-up', error: 'ENOSPC' }),
  // the restart after the give-up finds the night stopped: not a redeploy
  at('04:00', { event: 'watchman' }),
  stop('04:00', 'outside'),
  at('05:00', { event: 'suite.finish', repo: 'jshttp/cookie', passed: 63752 }),
  at('05:10', { repo: 'jshttp/cookie' }, 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory'),
  stop('05:10', 'crash', { signal: 'SIGABRT' }),
  pickUp('05:11'),
  stop('05:20', 'crash', { signal: 'SIGABRT' }),
  at('05:21', { event: 'quarantined', repo: 'jshttp/cookie' }),
  pickUp('05:22'),
  at('06:00', { event: 'step.finished', repo: 'b/b', step: 'traveller' }),
  stop('06:30', 'outside'),
];

test('many stop and pick-up pairs of mixed causes become one line per cause, in plain words', () => {
  assert.deepEqual(groupInterruptions(night).map((g) => g.text), [
    'Disk full (ENOSPC) 03:01-03:03: 2 crashes, then the watchman stopped the night; restarted 04:00',
    'Out of memory (jshttp/cookie, 63,752 tests) 05:10-05:20: 2 crashes, picked up again; jshttp/cookie quarantined',
    'Planned kills by the watchman (chaos): 10, every one resumed (01:10, 01:12, 01:14, 01:16, 01:18, 01:20, 01:22, 01:24, 01:26, 01:28)',
    'Redeploys by the developer: 1 (06:30)',
  ]);
  assert.deepEqual(groupInterruptions(night).map((g) => [g.cause, g.count]), [['disk-full', 2], ['out-of-memory', 2], ['watchman', 10], ['redeploy', 1]]);
});

test('a kill not picked up again is counted apart; a crash of a new cause starts a new line', () => {
  const events = [stop('01:00', 'watchman'), pickUp('01:01'), stop('01:05', 'watchman'), stop('02:00', 'crash', { exitCode: 3 }), at('02:30', { repo: 'x/y' }, 'ENOSPC'), stop('02:31', 'crash', { exitCode: 1 })];
  assert.deepEqual(groupInterruptions(events).map((g) => g.text), [
    'Crashed (exit 3) at 02:00: 1 crash, picked up again',
    'Disk full (ENOSPC) at 02:31: 1 crash, picked up again',
    'Planned kills by the watchman (chaos): 2, 1 resumed (01:00, 01:05)',
  ]);
  assert.deepEqual(groupInterruptions([]), []);
});

test('crash runs of one cause share a line with each time range; restarts under 3 minutes apart are one redeploy', () => {
  const events = [
    at('19:30', { event: 'suite.finish', repo: 'jshttp/cookie', passed: 63752 }),
    at('19:34', { repo: 'jshttp/cookie' }, 'JavaScript heap out of memory'),
    stop('19:34', 'crash', { signal: 'SIGABRT' }),
    pickUp('19:35'),
    stop('19:46', 'crash', { signal: 'SIGABRT' }),
    at('19:47', { event: 'gave-up' }),
    at('20:47', { event: 'watchman' }),
    stop('20:47', 'outside'),
    at('21:00', { event: 'step.finished', repo: 'b/b', step: 'traveller' }),
    at('21:17', { repo: 'jshttp/cookie' }, 'JavaScript heap out of memory'),
    stop('21:17', 'crash', { signal: 'SIGABRT' }),
    pickUp('21:18'),
    at('21:30', { event: 'step.finished', repo: 'jshttp/cookie', step: 'traveller' }),
    stop('22:00', 'outside'),
    stop('11:12', 'outside'),
    stop('11:13', 'outside'),
  ].map((e, i) => (i >= 14 ? { ...e, ts: e.ts.replace('2026-12-22', '2026-12-23') } : e));
  assert.deepEqual(groupInterruptions(events).map((g) => g.text), [
    'Out of memory (jshttp/cookie, 63,752 tests) 19:34-19:46 and at 21:17: 3 crashes (19:34-19:46: 2 crashes, then the watchman stopped the night; restarted 20:47 / at 21:17: 1 crash, picked up again)',
    'Redeploys by the developer: 2 (22:00, 11:12)',
  ]);
  assert.deepEqual(groupInterruptions(events).map((g) => [g.cause, g.count]), [['out-of-memory', 3], ['redeploy', 2]]);
});

test('the deadline give-up says so', () => {
  const events = [stop('08:00', 'crash', { exitCode: 1 }), at('08:01', { event: 'gave-up', reason: 'deadline' })];
  assert.equal(groupInterruptions(events)[0].text, 'Crashed (exit 1) at 08:00: 1 crash, then the watchman stopped the night (the deadline had passed)');
});
