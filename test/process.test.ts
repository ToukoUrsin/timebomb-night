import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runProcess } from '../src/process.ts';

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
