// Fake crew tools and a fake model that append every call to a file, so tests can count repeats across processes.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { ModelProvider } from '@future-agi/omega-core';
import type { Confirmation, CrewTools, GateVerdict, RepoJob } from '../../src/crew.ts';

export const JOB: RepoJob = {
  repo: 'acme/pki.js',
  cloneUrl: 'https://github.com/acme/pki.js.git',
  language: 'javascript',
  test: 'npm test',
  format: 'mocha',
  dates: ['2027-01-01T00:00:05Z'],
  signals: ['python:S6903 src/cert.js:12'],
};

export function calls(file: string): string[] {
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
}

export interface FakeOptions {
  /** Kill this process (SIGKILL) inside the gate of test/b.js, attempt 2. */
  crashInGate?: boolean;
  /** Kill this process (SIGKILL) inside the traveller, after Omega wrote its "started" journal record. */
  crashInTraveller?: boolean;
  /** test/b.js is refused by rule "a suite" (on a failure the regate then finds was already there). */
  suiteRefusal?: boolean;
  /** What the libfaketime check says about an earlier run's group, by test file; without it, groups are not Node-offset ones. */
  confirmations?: Record<string, Confirmation>;
}

export const ALREADY_FAILING = '1 test(s) already failing before the fix at 2038-01-19T03:14:10.000Z: test/a.js::t1';

/**
 * Three bomb groups, one per file: test/a.js (t1) is fixed at the first attempt, test/b.js (t2) is handed back once
 * and then refused, and test/c.js (t4) fails only from 2038: past MAX_FIXES_PER_REPO (2), found, not fixed tonight.
 */
export function fakeTools(callsFile: string, options: FakeOptions = {}): CrewTools {
  const note = (entry: string) => appendFileSync(callsFile, `${entry}\n`);
  return {
    async traveller() {
      if (options.crashInTraveller) process.kill(process.pid, 'SIGKILL');
      note('traveller');
      return {
        bombs: [
          { testId: 'test/c.js::t4', dates: ['2038-01-19T03:14:10.000Z'], output: 'overflow' },
          { testId: 'test/a.js::t1', dates: ['2027-01-01T00:00:05.000Z', '2038-01-19T03:14:10.000Z'], output: 'expired' },
          { testId: 'test/b.js::t2', dates: ['2027-01-01T00:00:05.000Z'], output: 'bad year' },
        ],
        flaky: ['t3'],
        brokenDates: [],
        before: { today: { 'test/a.js::t1': 'pass', 'test/b.js::t2': 'pass', 'test/c.js::t4': 'pass' } },
        summary: '2 tests fail at 2027-01-01, pass today',
      };
    },
    async bisect(_job, group) {
      note(`bisect ${group.file}`);
      return { firstFailingDate: group.file === 'test/c.js' ? '2038-01-18T00:00:00.000Z' : '2026-12-31T00:00:00.000Z' };
    },
    async fix(_job, group, _diagnosis, handBack, _attempt) {
      note(`fix ${group.file}${handBack ? ' handback' : ''}`);
      return 'edited src/cert.js';
    },
    async gate(_job, group, _before, attempt): Promise<GateVerdict> {
      note(`gate ${group.file} ${attempt}`);
      if (group.file === 'test/a.js') return { action: 'merge', pr: { number: 7, url: 'https://github.com/us/pki.js/pull/7' }, qualityGate: 'OK', sonarProject: SONAR_PROJECT, files: FIX_FILES, gatePath: GATE_PATH };
      if (attempt === 1) return { action: 'retry', reason: 'policy date-bump at test/a.js:3' };
      if (options.crashInGate) process.kill(process.pid, 'SIGKILL');
      if (options.suiteRefusal) return { action: 'refuse', rule: 'a suite', reason: '1 test(s) fail at 2038-01-19T03:14:10.000Z: test/a.js::t1' };
      return { action: 'refuse', rule: 'b policy date-bump', reason: 'policy date-bump at test/a.js:4' };
    },
    async regate(_job, group, _before, attempt) {
      note(`regate ${group.file} ${attempt}`);
      return { action: 'merge', pr: { number: 8, url: 'https://github.com/us/pki.js/pull/8' }, qualityGate: 'OK', files: FIX_FILES, gatePath: GATE_PATH, alreadyFailing: [ALREADY_FAILING] };
    },
    async confirm(_job, group) {
      if (!options.confirmations) return undefined;
      note(`confirm ${group.file}`);
      return options.confirmations[group.file];
    },
  };
}

export const SONAR_PROJECT = 'https://sonarcloud.io/project/overview?id=night-org_us_pki.js';
export const FIX_FILES = [{ path: 'src/cert.js', added: 2, removed: 1 }];
export const GATE_PATH = 'full suite: the fix changes src/cert.js, so the whole suite runs at every date';

export function fakeModel(callsFile: string): ModelProvider {
  return {
    id: 'fake',
    supports: ['text'],
    async generate(request) {
      appendFileSync(callsFile, `model ${request.agent.id}\n`);
      return { content: `notes from ${request.agent.id}`, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
}
