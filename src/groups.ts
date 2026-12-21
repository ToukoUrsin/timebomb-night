// Bomb groups: the tests of one test file that first fail at the same run date. The Bisector, Diagnoser, Fixer and
// Gatekeeper work on groups, nearest first, instead of one test at a time, so a night with many bombs still finishes.
import { TODAY, fileOf, type Bomb, type TestResults } from './clock.ts';

/** Groups fixed per repo per night when MAX_FIXES_PER_REPO is unset or not a positive whole number. */
export const DEFAULT_MAX_FIXES = 2;

export interface BombGroup {
  /** "<test file>@<YYYY-MM-DD of the run date>": the key of its bisect, fix branch and outcome. */
  id: string;
  /** The test file, or "" when the test ids name none (its probes then run the whole suite). */
  file: string;
  testIds: string[];
  /** The first run date (ISO) where the group's tests failed. */
  failsAt: string;
  /** The latest run date before it where every test of the group passed: TODAY or ISO. */
  passesAt: string;
  /** Failure output of one test of the group. */
  output: string;
  /** Set for the one group of an exit-code suite: its only "test" is the whole test command (e.g. "npm test"). */
  suiteLevel?: boolean;
  /** Set when the group's failures were confirmed under libfaketime: the Fixer and the gate use libfaketime too. */
  confirmedBy?: 'libfaketime';
  /** The libfaketime command line that reproduces the group's failure. */
  reproduce?: string;
  /** Why a group found under the Node offset was not checked under libfaketime. */
  unconfirmed?: string;
}

/** The confirmation fields of a bomb or group, only those that are set. */
export const confirmationOf = (item: Pick<BombGroup, 'confirmedBy' | 'reproduce' | 'unconfirmed'>) => ({
  ...(item.confirmedBy && { confirmedBy: item.confirmedBy }),
  ...(item.reproduce && { reproduce: item.reproduce }),
  ...(item.unconfirmed && { unconfirmed: item.unconfirmed }),
});

/** MAX_FIXES_PER_REPO: how many groups of a repo get a fix tonight. */
export function maxFixesPerRepo(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.MAX_FIXES_PER_REPO);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_FIXES;
}

const timeOf = (date: string) => (date === TODAY ? Number.NEGATIVE_INFINITY : Date.parse(date));
const byTime = (a: string, b: string) => timeOf(a) - timeOf(b);
const day = (date: string) => date.slice(0, 10);

function lastPass(testIds: string[], failsAt: string, before: Record<string, TestResults>): string {
  const passed = Object.keys(before).filter((date) => timeOf(date) < timeOf(failsAt) && testIds.every((id) => before[date][id] === 'pass'));
  return passed.sort(byTime).at(-1) ?? TODAY;
}

/** Group the bombs by test file and first failing run date, nearest date first (then by file). */
export function groupBombs(bombs: Bomb[], before: Record<string, TestResults>): BombGroup[] {
  const groups = new Map<string, BombGroup>();
  for (const bomb of bombs) {
    const failsAt = [...bomb.dates].sort(byTime)[0];
    const file = fileOf(bomb.testId);
    const id = `${bomb.suiteLevel ? bomb.testId : file || 'suite'}@${day(failsAt)}`;
    const kind = bomb.suiteLevel ? { suiteLevel: true } : {};
    const group = groups.get(id) ?? { id, file, testIds: [], failsAt, passesAt: TODAY, output: bomb.output, ...kind, ...confirmationOf(bomb) };
    group.testIds.push(bomb.testId);
    groups.set(id, group);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, passesAt: lastPass(group.testIds, group.failsAt, before) }))
    .sort((a, b) => byTime(a.failsAt, b.failsAt) || a.file.localeCompare(b.file));
}

const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

/** One clause per run date: "4 test(s) in 1 file pass today and fail from 2027-01-01; 83 more in 12 files fail from 2038-01-19". */
export function travelSummary(groups: BombGroup[]): string {
  const dates = [...new Set(groups.map((g) => day(g.failsAt)))];
  if (!dates.length) return 'no time bombs';
  return dates
    .map((date, i) => {
      const at = groups.filter((g) => day(g.failsAt) === date);
      const tests = at.reduce((total, g) => total + g.testIds.length, 0);
      const count = `${tests}${i ? ' more' : ' test(s)'} in ${files(new Set(at.map((g) => g.file)).size)}`;
      return `${count} ${i ? '' : 'pass today and '}fail from ${date}`;
    })
    .join('; ');
}

/** How the report and the log name a group: "test/cert.spec.ts (4 tests)", or "npm test (suite-level)". */
export function groupLabel(group: Pick<BombGroup, 'file' | 'testIds' | 'suiteLevel'>): string {
  if (group.suiteLevel) return `${group.testIds[0]} (suite-level)`;
  const n = group.testIds.length;
  return `${group.file || 'the suite'} (${n} ${n === 1 ? 'test' : 'tests'})`;
}
