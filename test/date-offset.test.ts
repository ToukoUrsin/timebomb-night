import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATE_OFFSET_SHIM, runSuite } from '../src/clock.ts';

const DAY = 86_400_000;

/** Run `script` in a Node process with the shim preloaded and print its JSON result. */
function underShim(script: string, offsetMs: number): Record<string, unknown> {
  const env = { ...process.env, TIMEBOMB_OFFSET_MS: String(offsetMs), TZ: 'UTC' };
  const out = execFileSync(process.execPath, ['--import', DATE_OFFSET_SHIM, '--input-type=module', '-e', script], { env, encoding: 'utf8' });
  return JSON.parse(out) as Record<string, unknown>;
}

test('the shim moves Date.now(), new Date() and Date() by the offset', () => {
  const before = Date.now();
  const r = underShim('console.log(JSON.stringify({ now: Date.now(), created: new Date().getTime(), called: Date() }))', 10 * DAY);
  const after = Date.now();
  for (const value of [r.now, r.created] as number[]) assert.ok(value >= before + 10 * DAY && value <= after + 10 * DAY, String(value));
  assert.ok(Math.abs(Date.parse(r.called as string) - (before + 10 * DAY)) < 60_000);
});

test('the shim leaves explicit dates, parse, UTC, JSON, instanceof and performance.now alone', () => {
  const script = `
    const d = new Date(2020, 0, 1);
    const sub = new (class Later extends Date {})();
    console.log(JSON.stringify({
      explicit: d.toISOString(),
      fromMs: new Date(0).toISOString(),
      parse: Date.parse('2020-01-01T00:00:00Z'),
      utc: Date.UTC(2020, 0, 1),
      json: JSON.parse(JSON.stringify({ d })).d,
      instance: d instanceof Date && sub instanceof Date && Object.prototype.toString.call(d) === '[object Date]',
      constructed: d.constructor === Date,
      text: d.toString(),
      uptime: performance.now(),
    }));`;
  const r = underShim(script, 365 * DAY);
  assert.equal(r.explicit, '2020-01-01T00:00:00.000Z');
  assert.equal(r.fromMs, '1970-01-01T00:00:00.000Z');
  assert.equal(r.parse, Date.UTC(2020, 0, 1));
  assert.equal(r.utc, Date.UTC(2020, 0, 1));
  assert.equal(r.json, '2020-01-01T00:00:00.000Z');
  assert.equal(r.instance, true);
  assert.equal(r.constructed, true);
  assert.match(r.text as string, /^Wed Jan 01 2020 00:00:00 GMT\+0000/);
  assert.ok((r.uptime as number) < 60_000, 'performance.now still counts from the process start');
});

test('the shim without an offset is the real clock', () => {
  const r = underShim('console.log(JSON.stringify({ now: Date.now() }))', 0);
  assert.ok(Math.abs((r.now as number) - Date.now()) < 60_000);
});

const fixture = { command: 'node --test --test-reporter=tap', cwd: fileURLToPath(new URL('fixtures/clock-node', import.meta.url)), format: 'tap' as const, clock: 'node' as const };
const TEST_ID = 'the certificate is still valid';

test('a Node test comparing new Date() with 2027-01-01 fails under the offset and passes without it', { skip: Date.now() >= Date.UTC(2027, 0, 1) && 'the real clock is past 2027-01-01' }, async () => {
  const today = await runSuite(fixture, undefined);
  const future = await runSuite(fixture, new Date('2027-01-01T00:00:05Z'));
  assert.deepEqual(today.results, { [TEST_ID]: 'pass' });
  assert.equal(today.clock, undefined);
  assert.deepEqual(future.results, { [TEST_ID]: 'fail' });
  assert.equal(future.clock, 'node date offset');
});
