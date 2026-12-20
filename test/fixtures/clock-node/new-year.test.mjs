// A time bomb on purpose: passes before 2027-01-01 and fails from then on (used by test/date-offset.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('the certificate is still valid', () => {
  assert.ok(new Date() < new Date('2027-01-01T00:00:00Z'), 'the certificate expired on 2027-01-01');
});
