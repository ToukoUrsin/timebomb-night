import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunLog, formatLine } from '../src/log.ts';

function fakeClock(...isoTimes: string[]): () => Date {
  let i = 0;
  return () => new Date(isoTimes[Math.min(i++, isoTimes.length - 1)]);
}

test('formatLine renders HH:MM in UTC and keeps one line', () => {
  const line = formatLine({ ts: '2026-12-21T02:41:09.000Z', role: 'traveller', message: 'pki.js: 4 tests fail\nat 2027-01-01' });
  assert.equal(line, '02:41 traveller pki.js: 4 tests fail at 2027-01-01');
});

test('createRunLog writes the human log and events.jsonl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-log-'));
  const log = createRunLog({
    dir,
    now: fakeClock('2026-12-20T23:59:00Z', '2026-12-21T03:12:00Z', '2026-12-21T03:13:30Z'),
  });
  assert.equal(log.humanPath, join(dir, 'night-2026-12-20.log'));

  log.write('system', 'process stopped');
  const event = log.write('system', 'picked up again from step 4 of 6', { step: 4 });

  assert.deepEqual(event, { ts: '2026-12-21T03:13:30.000Z', role: 'system', message: 'picked up again from step 4 of 6', data: { step: 4 } });
  assert.equal(
    readFileSync(log.humanPath, 'utf8'),
    '03:12 system process stopped\n03:13 system picked up again from step 4 of 6\n',
  );
  const events = readFileSync(log.eventsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events, [
    { ts: '2026-12-21T03:12:00.000Z', role: 'system', message: 'process stopped' },
    event,
  ]);
});

test('createRunLog honours an explicit night date and appends across instances', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-log-'));
  const now = () => new Date('2026-12-21T01:00:00Z');
  createRunLog({ dir, now, nightDate: '2026-12-20' }).write('scout', 'one');
  const again = createRunLog({ dir, now, nightDate: '2026-12-20' });
  again.write('scout', 'two');
  assert.equal(readFileSync(again.humanPath, 'utf8'), '01:00 scout one\n01:00 scout two\n');
});
