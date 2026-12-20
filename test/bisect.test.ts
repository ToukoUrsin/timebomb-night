import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstFailingDay } from '../src/bisect.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function failsFrom(threshold: string) {
  const calls: Date[] = [];
  const fails = async (at: Date) => {
    calls.push(at);
    return at.getTime() >= Date.parse(threshold);
  };
  return { calls, fails };
}

test('finds the first failing day within one day', async () => {
  const start = new Date('2026-12-20T09:30:00Z');
  const end = new Date('2038-01-19T03:14:10Z');
  const { calls, fails } = failsFrom('2031-06-15T00:00:00Z');
  const day = await firstFailingDay(start, end, fails);
  assert.ok(day.getTime() >= Date.parse('2031-06-15T00:00:00Z'));
  assert.ok(day.getTime() - Date.parse('2031-06-15T00:00:00Z') < DAY_MS);
  assert.ok(calls.length <= 13, `expected a logarithmic number of probes, got ${calls.length}`);
});

test('returns the end when only the end fails', async () => {
  const start = new Date('2026-12-20T00:00:00Z');
  const end = new Date('2027-01-01T00:00:05Z');
  const day = await firstFailingDay(start, end, failsFrom('2027-01-01T00:00:05Z').fails);
  assert.equal(day.toISOString(), '2027-01-01T00:00:05.000Z');
});

test('returns the day after start when everything after start fails', async () => {
  const start = new Date('2026-12-20T00:00:00Z');
  const end = new Date('2028-02-29T12:00:00Z');
  const day = await firstFailingDay(start, end, failsFrom('2026-12-20T00:00:01Z').fails);
  assert.equal(day.toISOString(), '2026-12-21T00:00:00.000Z');
});

test('does not probe when start and end are less than a day apart', async () => {
  const { calls, fails } = failsFrom('2026-12-20T12:00:00Z');
  const day = await firstFailingDay(new Date('2026-12-20T00:00:00Z'), new Date('2026-12-20T12:00:00Z'), fails);
  assert.equal(day.toISOString(), '2026-12-20T12:00:00.000Z');
  assert.equal(calls.length, 0);
});

test('rejects an end that is not after the start', async () => {
  const at = new Date('2026-12-20T00:00:00Z');
  await assert.rejects(firstFailingDay(at, at, async () => true), RangeError);
});
