import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { sessionHeader } from '../src/session.js';

test('the header starts with version 1', async () => {
  await wait(1000);
  assert.equal(sessionHeader(0)[0], 1);
});
