import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TODAY, type TestResults } from '../src/clock.ts';
import { DEFAULT_MAX_FIXES, groupBombs, groupLabel, maxFixesPerRepo, travelSummary } from '../src/groups.ts';

const [Y2027, DST, LEAP, Y2038] = ['2027-01-01T00:00:05.000Z', '2027-03-28T01:30:00.000Z', '2028-02-29T00:00:05.000Z', '2038-01-19T03:14:10.000Z'];
const bomb = (testId: string, ...dates: string[]) => ({ testId, dates, output: `${testId} broke` });

test('bombs are grouped by test file and first failing run date, nearest date first', () => {
  const bombs = [
    bomb('test/z.js::far', Y2038),
    bomb('test/cert.js::a', Y2038, Y2027),
    bomb('test/cert.js::b', Y2027),
    bomb('test/cert.js::c', Y2038),
    bomb('test/a.js::d', Y2027, LEAP),
    bomb('plain title', DST),
  ];
  const pass = Object.fromEntries(bombs.map((b) => [b.testId, 'pass' as const]));
  const before: Record<string, TestResults> = { [TODAY]: pass, [Y2027]: { ...pass, 'test/cert.js::c': 'pass' }, [DST]: pass, [LEAP]: pass, [Y2038]: {} };
  const groups = groupBombs(bombs, before);
  assert.deepEqual(groups.map((g) => [g.id, g.file, g.testIds, g.passesAt]), [
    ['test/a.js@2027-01-01', 'test/a.js', ['test/a.js::d'], TODAY],
    ['test/cert.js@2027-01-01', 'test/cert.js', ['test/cert.js::a', 'test/cert.js::b'], TODAY],
    ['suite@2027-03-28', '', ['plain title'], Y2027],
    ['test/cert.js@2038-01-19', 'test/cert.js', ['test/cert.js::c'], LEAP],
    ['test/z.js@2038-01-19', 'test/z.js', ['test/z.js::far'], LEAP],
  ]);
  assert.equal(groups[1].output, 'test/cert.js::a broke');
  assert.equal(groupLabel(groups[1]), 'test/cert.js (2 tests)');
  assert.equal(groupLabel(groups[2]), 'the suite (1 test)');
});

test('an exit-code suite\'s bomb is its own suite-level group, named after its command', () => {
  const [group] = groupBombs([{ ...bomb('npm test', Y2027), suiteLevel: true }], {});
  assert.deepEqual([group.id, group.testIds, group.suiteLevel], ['npm test@2027-01-01', ['npm test'], true]);
  assert.equal(groupLabel(group), 'npm test (suite-level)');
});

test('the traveller summary counts tests and files per date', () => {
  const bombs = [bomb('test/a.js::1', Y2027), bomb('test/a.js::2', Y2027), bomb('test/b.js::3', Y2038), bomb('test/c.js::4', Y2038)];
  assert.equal(travelSummary(groupBombs(bombs, {})), '2 test(s) in 1 file pass today and fail from 2027-01-01; 2 more in 2 files fail from 2038-01-19');
  assert.equal(travelSummary([]), 'no time bombs');
});

test('MAX_FIXES_PER_REPO is a positive whole number, else the default', () => {
  assert.equal(DEFAULT_MAX_FIXES, 2);
  assert.equal(maxFixesPerRepo({}), 2);
  assert.equal(maxFixesPerRepo({ MAX_FIXES_PER_REPO: '5' }), 5);
  for (const bad of ['0', '-1', '1.5', 'x']) assert.equal(maxFixesPerRepo({ MAX_FIXES_PER_REPO: bad }), 2, bad);
});
