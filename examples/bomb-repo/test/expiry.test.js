import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { expiresAt, sessionHeader } from '../src/session.js';

test('the expiry reads back as the given time plus one day', async () => {
  await wait(1000);
  assert.equal(expiresAt(sessionHeader(0)).toISOString(), '1970-01-02T00:00:00.000Z');
});
