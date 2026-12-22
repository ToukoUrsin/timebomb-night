import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPolicy, isDateBump, parseDiff } from '../src/policy.ts';

/** A one-hunk git diff that replaces `removed` lines with `added` lines at line `at`. */
function gitDiff(path: string, removed: string[], added: string[], at = 10): string {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${at},${removed.length + 1} +${at},${added.length + 1} @@`,
    ' context();',
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    '',
  ].join('\n');
}

function rules(diff: string, sourceDirs?: string[]) {
  return checkPolicy(diff, sourceDirs ? { sourceDirs } : {}).violations.map((v) => `${v.rule}@${v.file}:${v.line}`);
}

// ---------- parsing ----------

test('parseDiff tracks old and new line numbers and blocks', () => {
  const diff = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -5,4 +5,5 @@',
    ' keep',
    '-old one',
    '+new one',
    '+new two',
    ' keep',
    '\\ No newline at end of file',
    '',
  ].join('\n');
  const [file] = parseDiff(diff);
  assert.equal(file.newPath, 'src/a.js');
  assert.deepEqual(file.blocks, [
    {
      removed: [{ sign: '-', line: 6, text: 'old one' }],
      added: [
        { sign: '+', line: 6, text: 'new one' },
        { sign: '+', line: 7, text: 'new two' },
      ],
    },
  ]);
});

test('parseDiff handles plain unified diffs with several files and removed "-- " lines', () => {
  const diff = [
    '--- a/src/a.sql\t2026-12-20',
    '+++ b/src/a.sql\t2026-12-20',
    '@@ -1,2 +1,1 @@',
    '--- a comment',
    ' select 1;',
    '--- src/b.js',
    '+++ src/b.js',
    '@@ -1 +1 @@',
    '-a',
    '+b',
  ].join('\n');
  const files = parseDiff(diff);
  assert.deepEqual(files.map((f) => f.newPath), ['src/a.sql', 'src/b.js']);
  assert.equal(files[0].blocks[0].removed[0].text, '-- a comment');
});

test('parseDiff marks new and deleted files', () => {
  const diff = [
    'diff --git a/test/x.test.js b/test/x.test.js',
    'deleted file mode 100644',
    '--- a/test/x.test.js',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-it("works", () => {});',
    'diff --git a/src/new.js b/src/new.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/src/new.js',
    '@@ -0,0 +1 @@',
    '+export {};',
  ].join('\n');
  const [deleted, created] = parseDiff(diff);
  assert.equal(deleted.newPath, null);
  assert.equal(deleted.oldPath, 'test/x.test.js');
  assert.equal(created.oldPath, null);
  assert.equal(created.newPath, 'src/new.js');
});

// ---------- a clean fix ----------

test('a real fix in source passes', () => {
  const diff = gitDiff('src/cert.js', ['const notAfter = new Date(2026, 11, 31);'], ['const notAfter = addDays(new Date(), 365);']);
  assert.deepEqual(checkPolicy(diff), { ok: true, violations: [] });
});

// ---------- rule 1: clock mocks ----------

for (const line of [
  'jest.useFakeTimers({ now: new Date("2026-06-01") });',
  'vi.setSystemTime(new Date(2026, 0, 1));',
  'const clock = sinon.useFakeTimers();',
  'import FakeTimers from "@sinonjs/fake-timers";',
  'MockDate.set("2026-01-01");',
  'timekeeper.freeze(new Date());',
  'process.env.LD_PRELOAD = "/usr/lib/faketime/libfaketime.so.1";',
  '@freeze_time("2026-01-01")',
  'from freezegun import freeze_time',
  '@time_machine.travel("2026-01-01")',
  'travel_to Time.zone.local(2026)',
]) {
  test(`clock-mock: refuses "${line}"`, () => {
    const result = checkPolicy(gitDiff('test/a.test.js', [], [line]));
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations[0], { rule: 'clock-mock', file: 'test/a.test.js', line: 11, text: line });
  });
}

test('clock-mock: removing a clock mock is allowed', () => {
  assert.deepEqual(rules(gitDiff('test/a.test.js', ['jest.useFakeTimers();'], [])), []);
});

// ---------- rule 2: date bumps ----------

test('isDateBump: only a later year or date literal', () => {
  assert.equal(isDateBump('const expiry = 2026;', 'const expiry = 2036;'), true);
  assert.equal(isDateBump('notAfter: "2026-12-31"', 'notAfter: "2036-12-31"'), true);
  assert.equal(isDateBump('at("2026-12-31T23:59:59Z")', 'at("2027-01-01T00:00:00Z")'), true);
  assert.equal(isDateBump('new Date("2026-12-31 10:00")', 'new Date("2030-01-01 10:00")'), true);
  assert.equal(isDateBump('  year = 2026', 'year = 2099  '), true);
});

test('isDateBump: not a bump when other code changes, dates go back, or nothing changes', () => {
  assert.equal(isDateBump('const expiry = 2026;', 'const expiry = now().getFullYear() + 1;'), false);
  assert.equal(isDateBump('const expiry = 2026;', 'let expiry = 2036;'), false);
  assert.equal(isDateBump('const expiry = 2026;', 'const expiry = 2016;'), false);
  assert.equal(isDateBump('const expiry = 2026;', 'const expiry = 2026;'), false);
  assert.equal(isDateBump('const n = 42;', 'const n = 43;'), false);
  assert.equal(isDateBump('from 2020 to 2026', 'from 2020 to 2026 and 2030'), false);
});

test('date-bump: refuses a line that only moves the year forward and names it', () => {
  const diff = gitDiff('test/cert.test.js', ['assert.equal(cert.notAfter.getFullYear(), 2026);'], ['assert.equal(cert.notAfter.getFullYear(), 2036);']);
  assert.deepEqual(checkPolicy(diff).violations, [
    { rule: 'date-bump', file: 'test/cert.test.js', line: 11, text: 'assert.equal(cert.notAfter.getFullYear(), 2036);' },
  ]);
});

test('date-bump: pairs removed and added lines in order', () => {
  const diff = gitDiff('src/a.py', ['START = "2020-01-01"', 'END = "2026-12-31"'], ['START = "2020-01-01"', 'END = "2099-12-31"']);
  assert.deepEqual(rules(diff), ['date-bump@src/a.py:12']);
});

// ---------- rule 3: skipping, deleting or weakening tests ----------

for (const line of [
  'it.skip("expires", () => {});',
  'test.skip("expires", () => {});',
  'describe.skip("certs", () => {});',
  'xit("expires", () => {});',
  'xdescribe("certs", () => {});',
  'test("expires", { skip: true }, () => {});',
  't.skip("later");',
  '@pytest.mark.skip(reason="time bomb")',
  '@pytest.mark.skipif(True, reason="date")',
  '@pytest.mark.xfail',
  '    pytest.skip("date")',
  '@unittest.skip("date")',
  '        self.skipTest("date")',
]) {
  test(`test-weakening: refuses "${line.trim()}"`, () => {
    assert.deepEqual(rules(gitDiff('tests/test_cert.py', [], [line])), ['test-weakening@tests/test_cert.py:11']);
  });
}

test('test-weakening: refuses removed assertions in a test file', () => {
  const diff = gitDiff('test/cert.test.js', ['  expect(cert.valid).toBe(true);', '  assert.ok(cert);'], ['  assert.ok(cert);']);
  assert.deepEqual(rules(diff), ['test-weakening@test/cert.test.js:11', 'test-weakening@test/cert.test.js:12']);
});

test('test-weakening: rewriting an assertion is allowed', () => {
  const diff = gitDiff('tests/test_cert.py', ['    assert cert.year == 2026'], ['    assert cert.year == now().year']);
  assert.deepEqual(rules(diff), []);
});

test('test-weakening: refuses deleted test files (JS and Python)', () => {
  for (const path of ['test/cert.test.js', 'src/cert.spec.ts', 'tests/test_cert.py', 'pkg/cert_test.py']) {
    const diff = [
      `diff --git a/${path} b/${path}`,
      'deleted file mode 100644',
      `--- a/${path}`,
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-import x',
      '-x()',
    ].join('\n');
    assert.deepEqual(checkPolicy(diff, { sourceDirs: ['src', 'test', 'tests', 'pkg'] }).violations, [
      { rule: 'test-weakening', file: path, line: 1, text: 'import x' },
    ]);
  }
});

test('test-weakening: deleting a source file is not a test deletion', () => {
  const diff = ['diff --git a/src/old.js b/src/old.js', 'deleted file mode 100644', '--- a/src/old.js', '+++ /dev/null', '@@ -1 +0,0 @@', '-x'].join('\n');
  assert.deepEqual(rules(diff), []);
});

// ---------- rule 4: files outside source and test folders ----------

for (const path of ['.github/workflows/ci.yml', 'package-lock.json', 'yarn.lock', 'poetry.lock', '.gitlab-ci.yml', 'package.json', 'docs/notes.md']) {
  test(`outside-source: refuses ${path}`, () => {
    assert.deepEqual(rules(gitDiff(path, ['a'], ['b'])), [`outside-source@${path}:11`]);
  });
}

test('outside-source: source, test files and configured folders are allowed', () => {
  assert.deepEqual(rules(gitDiff('lib/x.js', ['a'], ['b'])), []);
  assert.deepEqual(rules(gitDiff('pkg/x_test.py', ['a'], ['b'])), []);
  assert.deepEqual(rules(gitDiff('requests/utils.py', ['a'], ['b'])), ['outside-source@requests/utils.py:11']);
  assert.deepEqual(rules(gitDiff('requests/utils.py', ['a'], ['b']), ['requests']), []);
});

test('outside-source: a regenerated fixture certificate is allowed', () => {
  assert.deepEqual(rules(gitDiff('fixtures/server.pem', ['-----OLD-----'], ['-----NEW-----'])), []);
  assert.deepEqual(rules(gitDiff('certs/ca.crt', ['a'], ['b'])), []);
});

test('outside-source: a rename out of the source folders is refused', () => {
  const diff = ['diff --git a/src/a.js b/scripts/a.js', 'similarity index 100%', 'rename from src/a.js', 'rename to scripts/a.js'].join('\n');
  assert.deepEqual(checkPolicy(diff).violations, [{ rule: 'outside-source', file: 'scripts/a.js', line: 0, text: '' }]);
});

test('sonar-suppression: NOSONAR, exclusions, rule suppressions and Sonar config edits are refused', () => {
  assert.deepEqual(rules(gitDiff('src/a.js', ['let x = 1;'], ['let x = 1; // NOSONAR'])), ['sonar-suppression@src/a.js:11']);
  assert.deepEqual(rules(gitDiff('src/A.java', ['void f() {}'], ['@SuppressWarnings("java:S1186")', 'void f() {}'])), ['sonar-suppression@src/A.java:11']);
  assert.deepEqual(rules(gitDiff('sonar-project.properties', ['a=1'], ['sonar.exclusions=src/**'])).sort(), ['outside-source@sonar-project.properties:11', 'sonar-suppression@sonar-project.properties:11']);
  assert.deepEqual(rules(gitDiff('src/a.js', ['let x = 1;'], ['const x = 1;'])), []);
});

test('reports every violated rule in one diff', () => {
  const diff = gitDiff('test/a.test.js', ['const y = 2026;'], ['const y = 2036;', 'it.skip("x");', 'vi.useFakeTimers();']) + gitDiff('yarn.lock', ['a'], ['b']);
  assert.deepEqual(rules(diff).sort(), [
    'clock-mock@test/a.test.js:13',
    'date-bump@test/a.test.js:11',
    'outside-source@yarn.lock:11',
    'test-weakening@test/a.test.js:12',
  ]);
});
