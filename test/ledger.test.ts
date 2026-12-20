import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, readJson, safeName, writeJsonAtomic } from '../src/ledger.ts';

const tempDir = () => mkdtempSync(join(tmpdir(), 'tbn-ledger-'));

test('writeJsonAtomic replaces the file and leaves no temp files', () => {
  const dir = tempDir();
  const path = join(dir, 'nested', 'a.json');
  writeJsonAtomic(path, { n: 1 });
  writeJsonAtomic(path, { n: 2 });
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { n: 2 });
  assert.deepEqual(readdirSync(join(dir, 'nested')), ['a.json']);
});

test('readJson returns the fallback only for a missing file', () => {
  const dir = tempDir();
  assert.deepEqual(readJson(join(dir, 'missing.json'), { empty: true }), { empty: true });
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{not json');
  assert.throws(() => readJson(broken, {}), SyntaxError);
});

test('safeName makes repo names file-safe', () => {
  assert.equal(safeName('PeculiarVentures/pki.js'), 'PeculiarVentures_pki.js');
});

test('job records persist across ledger instances', () => {
  const dir = tempDir();
  const now = () => new Date('2026-12-21T02:00:00Z');
  const first = new Ledger({ dir, now });
  assert.equal(first.job('owner/repo'), undefined);
  first.saveJob('owner/repo', { status: 'running', step: 3, detail: { bombs: 2 } });

  const restarted = new Ledger({ dir });
  assert.deepEqual(restarted.job('owner/repo'), {
    repo: 'owner/repo',
    status: 'running',
    step: 3,
    detail: { bombs: 2 },
    updatedAt: '2026-12-21T02:00:00.000Z',
  });
});

test('jobs lists every job record by repo, and none before the first', () => {
  const ledger = new Ledger({ dir: tempDir() });
  assert.deepEqual(ledger.jobs(), []);
  ledger.saveJob('z/z', { status: 'done', step: 7 });
  ledger.saveJob('a/a', { status: 'running', step: 2 });
  assert.deepEqual(ledger.jobs().map((j) => [j.repo, j.status]), [['a/a', 'running'], ['z/z', 'done']]);
});

test('idempotency keys survive a restart', () => {
  const dir = tempDir();
  const ledger = new Ledger({ dir });
  const key = 'pr:timebomb/owner_repo/cert-expiry';
  assert.equal(ledger.has(key), false);
  ledger.mark(key, { url: 'https://example.invalid/pr/1' });
  ledger.mark('merge:timebomb/owner_repo/cert-expiry');

  const restarted = new Ledger({ dir });
  assert.equal(restarted.has(key), true);
  assert.deepEqual(restarted.get(key), { url: 'https://example.invalid/pr/1' });
  assert.equal(restarted.get('merge:timebomb/owner_repo/cert-expiry'), true);
  assert.equal(restarted.has('toString'), false);
});
