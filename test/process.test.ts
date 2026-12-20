import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { runSuite } from '../src/clock.ts';
import { accountFromEnv, childEnv, runProcess } from '../src/process.ts';

const SECRETS = ['GITHUB_TOKEN', 'SONAR_TOKEN', 'OMEGA_API_KEY', 'RELAY_KEY'];

test('a suite command never sees GITHUB_TOKEN, SONAR_TOKEN, OMEGA_API_KEY or RELAY_KEY', async () => {
  for (const name of SECRETS) process.env[name] = `test-only-${name}`;
  try {
    const env = { TZ: 'UTC', FAKETIME_LIB: '/nonexistent/libfaketime.so.1' };
    const spec = { command: 'env', cwd: mkdtempSync(join(tmpdir(), 'tbn-env-')), format: 'tap' as const };
    for (const at of [undefined, new Date('2027-01-01T00:00:05Z')]) {
      const run = await runSuite(spec, at, { env, run: (request) => runProcess({ ...request, env: { ...request.env, LD_PRELOAD: '' } }) });
      for (const name of SECRETS) assert.doesNotMatch(run.output, new RegExp(name));
      assert.match(run.output, /^CI=1$/m);
      assert.match(run.output, /^PATH=/m);
    }
  } finally {
    for (const name of SECRETS) delete process.env[name];
  }
});

test('a suite started as the runner account sees none of our secrets, not even in /proc/<our pid>/environ', async () => {
  for (const name of SECRETS) process.env[name] = `test-only-${name}`;
  // Starting a child as another uid needs root; elsewhere the scrubbed environment is still checked.
  const asRoot = process.getuid?.() === 0;
  const runAs = asRoot ? { uid: 65534, gid: 65534, home: '/nonexistent' } : undefined;
  const peek = asRoot ? `; cat /proc/${process.pid}/environ; echo "uid=$(id -u)"` : '';
  try {
    const spec = { command: `env${peek}`, cwd: '/', format: 'tap' as const };
    const run = await runSuite(spec, undefined, { env: { TZ: 'UTC' }, run: (request) => runProcess({ ...request, runAs }) });
    for (const name of SECRETS) assert.doesNotMatch(run.output, new RegExp(`test-only-${name}`));
    assert.match(run.output, /^CI=1$/m);
    if (asRoot) {
      assert.match(run.output, /^HOME=\/nonexistent$/m);
      assert.match(run.output, /Permission denied/);
      assert.match(run.output, /^uid=65534$/m);
    }
  } finally {
    for (const name of SECRETS) delete process.env[name];
  }
});

test('accountFromEnv reads "uid:gid:home" and runAs sets the HOME of the account', () => {
  assert.deepEqual(accountFromEnv('1001:1000:/home/runner'), { uid: 1001, gid: 1000, home: '/home/runner' });
  assert.equal(accountFromEnv(undefined), undefined);
  assert.throws(() => accountFromEnv('runner'), /uid:gid:home/);
  assert.equal(childEnv({ runAs: { uid: 1, gid: 1, home: '/home/runner' } }, { HOME: '/root' }).HOME, '/home/runner');
});

test('the scrubbed environment keeps only PATH, HOME, LANG, TZ, the cache dirs, CI and the request variables', () => {
  const parent = { PATH: '/bin', HOME: '/h', LANG: 'C', TZ: 'UTC', PIP_CACHE_DIR: '/c', SHELL: '/bin/sh', RELAY_KEY: 'k' };
  const env = childEnv({ env: { FAKETIME: '@2027-01-01 00:00:05' } }, parent);
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', LANG: 'C', TZ: 'UTC', PIP_CACHE_DIR: '/c', CI: '1', FAKETIME: '@2027-01-01 00:00:05' });
  assert.equal(childEnv({ keepSecrets: true }, parent).RELAY_KEY, 'k');
});

const printEnv = `console.log([process.env.SONAR_TOKEN, process.env.EXTRA].join(','))`;

test('runProcess hides secrets unless asked and adds extra variables', async () => {
  process.env.SONAR_TOKEN = 'test-only-value';
  try {
    const hidden = await runProcess({ command: process.execPath, args: ['-e', printEnv], env: { EXTRA: 'x' } });
    const kept = await runProcess({ command: process.execPath, args: ['-e', printEnv], keepSecrets: true });
    assert.equal(hidden.stdout.trim(), ',x');
    assert.equal(kept.stdout.trim(), 'test-only-value,');
  } finally {
    delete process.env.SONAR_TOKEN;
  }
});

test('runProcess reports exit codes, stderr and a missing program', async () => {
  const failed = await runProcess({ command: 'echo oops >&2; exit 3', shell: true });
  assert.deepEqual(failed, { exitCode: 3, stdout: '', stderr: 'oops\n', timedOut: false });
  const missing = await runProcess({ command: '/nonexistent/program' });
  assert.equal(missing.exitCode, 127);
  assert.match(missing.stderr, /ENOENT/);
});

test('runProcess kills the whole process group on timeout', async () => {
  const started = Date.now();
  const slow = await runProcess({ command: 'sleep 5 & sleep 5; wait', shell: true, timeoutMs: 200 });
  assert.equal(slow.timedOut, true);
  assert.ok(Date.now() - started < 3000);
});
