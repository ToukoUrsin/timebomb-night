import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expiresAt, sessionHeader } from '../src/session.js';

test('a new session expires one day from now', () => {
  const left = expiresAt(sessionHeader()).getTime() - Date.now();
  assert.ok(left > 23 * 60 * 60 * 1000 && left <= 24 * 60 * 60 * 1000);
});

test('the header starts with version 1', () => {
  assert.equal(sessionHeader(0)[0], 1);
});
