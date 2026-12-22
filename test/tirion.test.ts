import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SubagentRunInput, SubagentRunResult } from '@future-agi/omega-core';
import { DIAGNOSER } from '../src/crew.ts';
import { runProcess } from '../src/process.ts';
import { dropStaleWorktree, fixBranch, fixerProfile, fixerTask, parseResultJson, prepareWorktree, runFixer, testSlug, tirionInstalled } from '../src/tirion.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tbn-tirion-'));
const resultJson = JSON.stringify({ final_text: 'Fixed the expiry.', outcome: 'completed', usage: { cost_usd: 0.4 } });

test('branch names are keyed by repo and test slug', () => {
  assert.equal(testSlug('test/cert.js::Cert > expires in 2027!'), 'test-cert-js-cert-expires-in-2027');
  assert.equal(testSlug('***'), 'test');
  assert.equal(fixBranch('Peculiar/pki.js', 'certs > valid'), 'timebomb/Peculiar_pki.js/certs-valid');
});

test('fixerTask carries the group\'s tests and file, first failing day, diagnosis, command, policy, SonarQube check and hand-back', () => {
  const task = fixerTask({
    repo: 'o/r',
    testIds: ['test/cert.js::certs > valid', 'test/cert.js::certs > renew'],
    files: ['test/cert.js'],
    firstFailingDate: '2027-01-01',
    failingCommand: 'FAKETIME="@2027-01-01 00:00:05" npm test',
    failureOutput: 'expected true',
    sonarProjectKey: 'org_r',
    handBack: 'policy date-bump at test/a.js:3',
  });
  for (const part of ['- test/cert.js::certs > valid', '- test/cert.js::certs > renew', 'Test file(s): test/cert.js', 'fail from 2027-01-01 (the first failing day)', 'No diagnosis', 'FAKETIME="@2027-01-01 00:00:05" npm test', 'expected true', 'SonarQube issues of project org_r', '"sonarqube" MCP server', 'freezes or mocks the clock', 'handed back: policy date-bump']) {
    assert.ok(task.includes(part), part);
  }
  const plain = fixerTask({ repo: 'o/r', testIds: ['t'], files: [], firstFailingDate: 'd', failingCommand: 'c', diagnosis: 'Cert valid 1 year.' });
  assert.ok(plain.includes('Diagnosis: Cert valid 1 year.'));
  assert.ok(plain.includes('Test file(s): not known'));
  assert.ok(plain.includes('SonarQube is not available for this repository'));
});

test('fixerTask steers toward the right kind of fix and asks for the kind-of-fix line first', () => {
  const task = fixerTask({ repo: 'dateutil/dateutil', testIds: ['t'], files: [], firstFailingDate: '2027-01-01', failingCommand: 'c' });
  for (const part of [
    'the test bakes in an assumption about "now"',
    'a certificate or token that expires',
    'intended or documented (two-digit-year windows',
    'fix the test: compute the expectation from the same rule, or pin the reference date explicitly in that test',
    'freezing the global clock is not allowed',
    'Change source code only when it is wrong for every date (overflow, wrong leap-year logic, wrong DST handling), and say why',
    'The first line of your reply names the kind of fix',
    '"Kind of fix: test assumption - <reason>"',
    '"Kind of fix: code bug - <reason>"',
  ]) {
    assert.ok(task.includes(part), part);
  }
  assert.ok(task.indexOf('Decide the kind of fix') < task.indexOf('The fix is refused if it'));
  assert.ok(DIAGNOSER.instructions.includes('the fix belongs in the test'));
});

test('tirionInstalled finds an executable tirion on PATH or at TIRION_BIN, and nothing else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-bin-'));
  assert.equal(tirionInstalled({ PATH: dir }), false);
  writeFileSync(join(dir, 'tirion'), '#!/bin/sh\n');
  assert.equal(tirionInstalled({ PATH: dir }), false, 'not executable');
  chmodSync(join(dir, 'tirion'), 0o755);
  assert.equal(tirionInstalled({ PATH: `/nowhere:${dir}` }), true);
  assert.equal(tirionInstalled({ TIRION_BIN: join(dir, 'tirion') }), true);
  assert.equal(tirionInstalled({ TIRION_BIN: join(dir, 'missing'), PATH: dir }), false);
});

test('fixerProfile runs tirion with the result-json format and the timeout', () => {
  const profile = fixerProfile('do it', { worktree: '/w', bin: '/bin/tirion' });
  assert.equal(profile.command, '/bin/tirion');
  assert.deepEqual(profile.args, ['--prompt', 'do it', '--format', 'result-json', '--timeout', '900']);
  assert.equal(profile.timeoutMs, 960_000);
});

test('parseResultJson reads the last JSON object and tolerates junk', () => {
  assert.deepEqual(parseResultJson(`progress...\n${resultJson}\n`), { finalText: 'Fixed the expiry.', outcome: 'completed', usage: { cost_usd: 0.4 } });
  assert.deepEqual(parseResultJson('{"outcome": 3}'), { finalText: '', outcome: 'unknown', usage: {} });
  assert.deepEqual(parseResultJson('crashed'), { finalText: 'crashed', outcome: 'unparsed', usage: {} });
});

test('runFixer hands the task to the runner in a sandbox rooted at the worktree', async () => {
  const seen: SubagentRunInput[] = [];
  const runner = {
    run: async (input: SubagentRunInput) => {
      seen.push(input);
      return { status: 'succeeded', exitCode: 0, stdout: resultJson } as SubagentRunResult;
    },
  };
  const result = await runFixer('the task', { worktree: tempDir(), runner, bin: 'tirion' });
  assert.deepEqual(result, { status: 'succeeded', exitCode: 0, finalText: 'Fixed the expiry.', outcome: 'completed', usage: { cost_usd: 0.4 } });
  assert.equal(seen[0].task, 'the task');
  assert.equal(seen[0].stdin, '');
  assert.equal(seen[0].sandbox.mode, 'local');
});

test('runFixer runs a real command through CommandSubagentRunner without leaking secrets', async () => {
  const dir = tempDir();
  const bin = join(dir, 'fake-tirion');
  writeFileSync(bin, `#!/bin/sh\necho "{\\"final_text\\": \\"$2|$GITHUB_TOKEN|$SONAR_TOKEN|$SONAR_ORG\\", \\"outcome\\": \\"completed\\"}"\n`);
  chmodSync(bin, 0o755);
  process.env.GITHUB_TOKEN = 'must-not-leak';
  process.env.SONAR_TOKEN = 'must-not-leak';
  process.env.SONAR_ORG = 'night-org';
  try {
    const result = await runFixer('fix it', { worktree: dir, bin, timeoutS: 5 });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.finalText, 'fix it|||', 'SonarQube goes through the local MCP proxy: Tirion holds no token');
  } finally {
    delete process.env.GITHUB_TOKEN;
    delete process.env.SONAR_TOKEN;
    delete process.env.SONAR_ORG;
  }
});

test('runFixer with runAs starts Tirion as that account, with its HOME and without our secrets', async () => {
  const dir = tempDir();
  const bin = join(dir, 'fake-tirion');
  writeFileSync(bin, `#!/bin/sh\necho "{\\"final_text\\": \\"$HOME|$GITHUB_TOKEN|$SONAR_ORG|$(id -u)|$(pwd)\\", \\"outcome\\": \\"completed\\"}"\n`);
  chmodSync(bin, 0o755);
  // Our own uid and gid: switching to them needs no root, and it runs the same spawn path as "night".
  const runAs = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, home: join(dir, 'night-home') };
  process.env.GITHUB_TOKEN = 'must-not-leak';
  process.env.SONAR_ORG = 'night-org';
  try {
    const result = await runFixer('fix it', { worktree: dir, bin, timeoutS: 5, runAs });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.finalText, `${runAs.home}|||${runAs.uid}|${dir}`);
  } finally {
    delete process.env.GITHUB_TOKEN;
    delete process.env.SONAR_ORG;
  }
});

test('prepareWorktree creates the branch once and reuses it after a crash', async () => {
  const repo = tempDir();
  const git = (...args: string[]) => runProcess({ command: 'git', args, cwd: repo });
  await git('init', '-q', '-b', 'main');
  await git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const worktree = join(tempDir(), 'wt');
  await prepareWorktree(repo, worktree, 'timebomb/o_r/t');
  await prepareWorktree(repo, worktree, 'timebomb/o_r/t');
  assert.ok(existsSync(join(worktree, '.git')));
  await git('worktree', 'remove', '--force', worktree);
  await prepareWorktree(repo, worktree, 'timebomb/o_r/t');
  assert.equal((await runProcess({ command: 'git', args: ['branch', '--show-current'], cwd: worktree })).stdout.trim(), 'timebomb/o_r/t');
  await assert.rejects(prepareWorktree(join(repo, 'missing'), join(tempDir(), 'x'), 'b'), /git worktree add failed/);
});

test('a stale fix folder whose .git file points nowhere is removed and the worktree made fresh; a valid one is kept', async () => {
  const repo = tempDir();
  const git = (cwd: string, ...args: string[]) => runProcess({ command: 'git', args, cwd });
  await git(repo, 'init', '-q', '-b', 'main');
  await git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const worktree = join(tempDir(), 'wt');
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, '.git'), 'gitdir: /nowhere/.git/worktrees/wt\n');
  writeFileSync(join(worktree, 'leftover.txt'), 'from a killed run');
  assert.notEqual((await git(worktree, 'add', '-A')).exitCode, 0, 'the broken folder fails like the night did');
  await prepareWorktree(repo, worktree, 'timebomb/o_r/t');
  assert.ok(!existsSync(join(worktree, 'leftover.txt')));
  assert.equal((await git(worktree, 'branch', '--show-current')).stdout.trim(), 'timebomb/o_r/t');
  writeFileSync(join(worktree, 'work.txt'), 'Tirion was here');
  await dropStaleWorktree(repo, worktree);
  assert.ok(existsSync(join(worktree, 'work.txt')), 'a valid worktree of the clone is never reset');
});
