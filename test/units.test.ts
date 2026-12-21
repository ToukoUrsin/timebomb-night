import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import { readEvents, replayProblems } from '../src/report.ts';
import { clearUnit, unitKey, unitsOnce, type Unit } from '../src/units.ts';

const UNIT: Unit = { role: 'traveller', repo: 'acme/pki.js', kind: 'suite', commit: 'abc', at: '2027-01-01T00:00:05.000Z', label: '2027-01-01' };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-units-'));
  const ledger = new Ledger({ dir: join(dir, 'state') });
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  return { ledger, log, once: unitsOnce(ledger, log) };
}

const describe = (n: number) => `${n} new failures`;

test('a unit is keyed by repo, commit, kind, date and (for confirmation runs) its test files', () => {
  assert.equal(unitKey(UNIT), 'unit:acme/pki.js:abc:suite:2027-01-01T00:00:05.000Z');
  const confirm = (files: string[]) => unitKey({ ...UNIT, kind: 'confirm', files });
  assert.notEqual(confirm(['a.js']), confirm(['b.js']));
  assert.equal(confirm(['a.js']), confirm(['a.js']));
});

test('a finished unit runs once; one finished before a stop is read back and logged once', async () => {
  const { ledger, log, once } = setup();
  let runs = 0;
  const work = async () => ++runs * 4;
  assert.equal(await once(UNIT, work, { describe }), 4);
  assert.equal(await once(UNIT, work, { describe }), 4);
  assert.equal(runs, 1);

  // The same record as if another (killed) process had finished it.
  const key = unitKey(UNIT);
  ledger.saveRecord(key, { ...ledger.record<object>(key), process: 'killed-before' });
  assert.equal(await once(UNIT, work, { describe }), 4);
  assert.equal(await once(UNIT, work, { describe }), 4);
  assert.equal(runs, 1);
  const lines = readFileSync(log.humanPath, 'utf8').trim().split('\n').map((line) => line.slice(6));
  assert.deepEqual(lines, ['traveller acme/pki.js: 2027-01-01 already done before the stop (4 new failures), not run again']);
  assert.deepEqual(replayProblems(readEvents(log.eventsPath)), []);
});

test('a unit whose result is gone runs again on purpose, which is not a repeat', async () => {
  const { log, once } = setup();
  let runs = 0;
  const work = async () => ++runs;
  await once(UNIT, work, { describe: String });
  await once(UNIT, work, { describe: String, stillValid: () => false });
  assert.equal(runs, 2);
  assert.deepEqual(replayProblems(readEvents(log.eventsPath)), []);
});

test('a unit cleared on purpose runs again, which is not a repeat; one never finished is not cleared', async () => {
  const { ledger, log, once } = setup();
  let runs = 0;
  const work = async () => ++runs;
  assert.equal(clearUnit(ledger, UNIT, 'reopened by regate'), false);
  await once(UNIT, work, { describe: String });
  assert.equal(clearUnit(ledger, UNIT, 'reopened by regate'), true);
  assert.equal(await once(UNIT, work, { describe: String }), 2);
  assert.equal(await once(UNIT, work, { describe: String }), 2);
  assert.deepEqual(replayProblems(readEvents(log.eventsPath)), []);
});

test('a failed unit is not recorded, so it runs again', async () => {
  const { once } = setup();
  await assert.rejects(once(UNIT, async () => { throw new Error('install failed'); }, { describe: String }), /install failed/);
  assert.equal(await once(UNIT, async () => 7, { describe: String }), 7);
});
