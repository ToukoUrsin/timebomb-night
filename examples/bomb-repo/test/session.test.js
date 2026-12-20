import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { expiresAt, sessionHeader } from '../src/session.js';

// The date bomb: from 2038-01-18 this test fails. The wait gives a demo time to pull the plug mid-run.
test('a new session expires one day from now', async () => {
  await wait(1000);
  const left = expiresAt(sessionHeader()).getTime() - Date.now();
  assert.ok(left > 23 * 60 * 60 * 1000 && left <= 24 * 60 * 60 * 1000);
});
