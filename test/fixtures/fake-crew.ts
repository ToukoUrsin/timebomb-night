// Fake crew tools and a fake model that append every call to a file, so tests can count repeats across processes.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { ModelProvider } from '@future-agi/omega-core';
import type { CrewTools, GateVerdict, RepoJob } from '../../src/crew.ts';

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
  /** Kill this process (SIGKILL) inside the gate of "t2", attempt 2. */
  crashInGate?: boolean;
  /** Kill this process (SIGKILL) inside the traveller, after Omega wrote its "started" journal record. */
  crashInTraveller?: boolean;
}

/** Two bombs: t1 is fixed at the first attempt, t2 is handed back once and then refused. */
export function fakeTools(callsFile: string, options: FakeOptions = {}): CrewTools {
  const note = (entry: string) => appendFileSync(callsFile, `${entry}\n`);
  return {
    async traveller() {
      if (options.crashInTraveller) process.kill(process.pid, 'SIGKILL');
      note('traveller');
      return {
        bombs: [
          { testId: 't1', dates: ['2027-01-01T00:00:05.000Z'], output: 'expired' },
          { testId: 't2', dates: ['2027-01-01T00:00:05.000Z'], output: 'bad year' },
        ],
        flaky: ['t3'],
        brokenDates: [],
        before: { today: { t1: 'pass', t2: 'pass' } },
        summary: '2 tests fail at 2027-01-01, pass today',
      };
    },
    async bisect(_job, bomb) {
      note(`bisect ${bomb.testId}`);
      return '2026-12-31T00:00:00.000Z';
    },
    async fix(_job, bomb, _diagnosis, handBack) {
      note(`fix ${bomb.testId}${handBack ? ' handback' : ''}`);
      return 'edited src/cert.js';
    },
    async gate(_job, bomb, _before, attempt): Promise<GateVerdict> {
      note(`gate ${bomb.testId} ${attempt}`);
      if (bomb.testId === 't1') return { action: 'merge', pr: { number: 7, url: 'https://github.com/us/pki.js/pull/7' }, qualityGate: 'OK', sonarProject: SONAR_PROJECT };
      if (attempt === 1) return { action: 'retry', reason: 'policy date-bump at test/a.js:3' };
      if (options.crashInGate) process.kill(process.pid, 'SIGKILL');
      return { action: 'refuse', rule: 'b policy date-bump', reason: 'policy date-bump at test/a.js:4' };
    },
  };
}

export const SONAR_PROJECT = 'https://sonarcloud.io/project/overview?id=night-org_us_pki.js';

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
