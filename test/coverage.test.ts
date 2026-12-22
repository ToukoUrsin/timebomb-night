import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverageRun } from '../src/coverage.ts';

const DIR = '/w/repo.coverage';

test('a plain Node suite runs under c8 with an lcov report', () => {
  const run = coverageRun({ command: 'node --test test/', format: 'exit' }, DIR);
  assert.equal(run?.command, "npx --yes c8@10 --reporter=lcov --report-dir='/w/repo.coverage' --temp-directory='/w/repo.coverage/tmp' sh -c 'node --test test/'");
  assert.deepEqual(run?.report, { property: 'sonar.javascript.lcov.reportPaths', path: '/w/repo.coverage/lcov.info' });
});

test('jest and vitest collect their own lcov coverage, after "--" for an npm script', () => {
  assert.equal(
    coverageRun({ command: 'npm test', format: 'jest' }, DIR)?.command,
    "npm test -- --coverage --coverageReporters=lcov --coverageDirectory='/w/repo.coverage'",
  );
  assert.equal(
    coverageRun({ command: 'npx vitest run', format: 'vitest' }, DIR)?.command,
    "npx vitest run --coverage.enabled=true --coverage.reporter=lcov --coverage.reportsDirectory='/w/repo.coverage'",
  );
});

test('pytest runs under coverage.py, whose XML report is written even when a test failed', () => {
  const run = coverageRun({ command: '.venv/bin/python -m pytest -q tests', format: 'junit' }, DIR);
  assert.equal(
    run?.command,
    "mkdir -p '/w/repo.coverage' && .venv/bin/python -m pip install --quiet coverage && .venv/bin/python -m coverage run --data-file='/w/repo.coverage/.coverage' -m pytest -q tests; .venv/bin/python -m coverage xml --data-file='/w/repo.coverage/.coverage' -o '/w/repo.coverage/coverage.xml'",
  );
  assert.deepEqual(run?.report, { property: 'sonar.python.coverage.reportPaths', path: '/w/repo.coverage/coverage.xml' });
  assert.equal(coverageRun({ command: 'tox', format: 'junit' }, DIR), undefined);
});
