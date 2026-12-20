import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelProvider } from '@future-agi/omega-core';
import { runRepo } from '../src/crew.ts';
import { Ledger } from '../src/ledger.ts';
import { createRunLog, type LogEvent } from '../src/log.ts';
import { collectReport, fallbackOpening, honestOpening, readEvents, replayProblems, reportFacts, writeReport } from '../src/report.ts';
import { JOB, SONAR_PROJECT, fakeModel, fakeTools } from './fixtures/fake-crew.ts';

const NOW = () => new Date('2026-12-21T07:24:00Z');

async function nightDone() {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-report-'));
  const ledger = new Ledger({ dir: join(dir, 'state') });
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  await runRepo(JOB, { ledger, log, tools: fakeTools(join(dir, 'calls.txt')), now: () => new Date('2026-12-20T23:00:00Z') });
  return { dir, ledger, log };
}

const saying = (content: string): ModelProvider => ({ id: 'liar', supports: ['text'], generate: async () => ({ content }) });

test('the report says exactly what the ledger holds: found, fixed, refused, flaky, no repeats', async () => {
  const { dir, ledger, log } = await nightDone();
  const written = await writeReport({ ledger, eventsPath: log.eventsPath, dir: join(dir, 'runs'), log, now: NOW });
  const { data } = written;
  assert.deepEqual(data.repos, { checked: 1, done: 1, failed: [], unfinished: [], cannotRun: [] });
  assert.deepEqual(data.found.map((b) => [b.group, b.testIds, b.firstFailingDate, b.daysOfWarning, b.tonight]), [
    ['test/a.js@2027-01-01', ['test/a.js::t1'], '2026-12-31T00:00:00.000Z', 10, true],
    ['test/b.js@2027-01-01', ['test/b.js::t2'], '2026-12-31T00:00:00.000Z', 10, true],
    ['test/c.js@2038-01-19', ['test/c.js::t4'], '2038-01-18T00:00:00.000Z', 4046, false],
  ]);
  assert.deepEqual(data.fixed, [{ repo: JOB.repo, group: 'test/a.js@2027-01-01', attempts: 1, pr: { number: 7, url: 'https://github.com/us/pki.js/pull/7' }, qualityGate: 'OK', sonarProject: SONAR_PROJECT }]);
  assert.deepEqual(data.refused.map((b) => [b.group, b.rule, b.attempts]), [['test/b.js@2027-01-01', 'b policy date-bump', 2]]);
  assert.deepEqual(data.undecided, []);
  assert.deepEqual(data.notTonight.map((b) => b.group), ['test/c.js@2038-01-19']);
  assert.deepEqual(data.broke, { stops: 0, resumes: 0, repeatedSteps: 0, reusedUnits: 0, repeatedUnits: 0, modelFallbacks: 2, flaky: [{ repo: JOB.repo, testId: 't3' }] });
  assert.equal(written.opening, fallbackOpening(data)); // no model: the code-written opening

  const md = readFileSync(written.markdownPath, 'utf8');
  assert.match(md, /^# Morning report, 2026-12-21/);
  assert.match(md, /The clocks went forward on 1 repo and 3 time bomb groups went off\./);
  assert.ok(md.includes(`| acme/pki.js | test/a.js@2027-01-01 | https://github.com/us/pki.js/pull/7 | OK | ${SONAR_PROJECT} |`));
  assert.ok(md.includes('| acme/pki.js | test/b.js@2027-01-01 | b policy date-bump | policy date-bump at test/a.js:4 | none | none |'));
  assert.match(md, /## Found, not fixed tonight[\s\S]*\| acme\/pki\.js \| test\/c\.js@2038-01-19 \| 1 \| 2038-01-18 \| 4046 \|/);
  assert.match(md, /Flaky tests dropped: t3 \(acme\/pki\.js\)/);
  assert.deepEqual(JSON.parse(readFileSync(written.jsonPath, 'utf8')), { ...data, opening: written.opening });
});

test('an empty ledger gives a report that claims nothing', () => {
  const ledger = new Ledger({ dir: mkdtempSync(join(tmpdir(), 'tbn-report-')) });
  const data = collectReport(ledger, [], NOW());
  assert.equal(data.found.length + data.fixed.length + data.refused.length, 0);
  assert.equal(fallbackOpening(data), 'The clocks went forward on 0 repos and 0 time bomb groups went off. 0 fixes passed every gate and got merged; 0 did not. The process was stopped 0 times and repeated 0 steps.');
});

test('the Reporter writes the opening, but a number not in the facts brings back the fallback', async () => {
  const { dir, ledger, log } = await nightDone();
  const options = { ledger, eventsPath: log.eventsPath, dir: join(dir, 'runs'), now: NOW };
  const good = await writeReport({ ...options, model: fakeModel(join(dir, 'calls.txt')) });
  assert.equal(good.opening, 'notes from reporter');
  const honest = await writeReport({ ...options, model: saying('Found 3 bomb groups, fixed 1. One said no. Coffee.') });
  assert.equal(honest.opening, 'Found 3 bomb groups, fixed 1. One said no. Coffee.');
  const liar = await writeReport({ ...options, model: saying('We fixed 99 bombs. Wow. Really.') });
  assert.equal(liar.opening, fallbackOpening(liar.data));
  assert.match(reportFacts(liar.data), /soonest time bomb: test\/a\.js@2027-01-01 in acme\/pki\.js, 10 days of warning/);
  assert.equal(honestOpening('  ', 'a: 1', 'fallback'), 'fallback');
});

test('events: a cut-off line is skipped; stops, resumes and repeated work are counted', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'tbn-events-')), 'events.jsonl');
  const event = (role: string, data: Record<string, unknown>): LogEvent => ({ ts: '2026-12-21T03:12:00.000Z', role, message: 'm', data });
  const lines = [
    event('traveller', { repo: 'a/a', step: 'traveller', event: 'step.finished' }),
    event('system', { event: 'stopped' }),
    event('crew', { repo: 'a/a', event: 'resume', step: 3 }),
    event('traveller', { repo: 'a/a', step: 'traveller', event: 'step.finished' }),
    event('gatekeeper', { repo: 'a/a', group: 't1', status: 'fixed' }),
    event('gatekeeper', { repo: 'a/a', group: 't1', status: 'fixed' }),
    event('model', { agent: 'reporter', fallback: false, inputTokens: 100, outputTokens: 20, costUsd: 0.01 }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u1' }),
    event('traveller', { repo: 'a/a', event: 'unit.reused', unit: 'u1' }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u2' }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u2', redo: 'its result was gone' }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u3' }),
    event('traveller', { repo: 'a/a', event: 'unit.done', unit: 'u3' }),
  ];
  appendFileSync(path, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n{"ts":"2026-12-21T03:1`);
  const events = readEvents(path);
  assert.equal(events.length, lines.length);
  assert.deepEqual(replayProblems(events), ['a/a step traveller finished 2 times', 'a/a t1 decided 2 times', 'unit u3 2 times']);
  const data = collectReport(new Ledger({ dir: join(path, '..', 'state') }), events, NOW());
  const { stops, resumes, repeatedSteps, reusedUnits, repeatedUnits } = data.broke;
  assert.deepEqual([stops, resumes, repeatedSteps, reusedUnits, repeatedUnits], [1, 1, 2, 1, 1]);
  assert.deepEqual(data.cost, { modelCalls: 1, inputTokens: 100, outputTokens: 20, costUsd: 0.01 });
  assert.deepEqual(readEvents(join(path, '..', 'missing.jsonl')), []);
});
