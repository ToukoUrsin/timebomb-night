// How to install and test a cloned repo with a machine-readable reporter, so a fleet entry needs only "repo".
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReportFormat } from './clock.ts';

/** Reporter files live next to the checkout, never inside it: the Gatekeeper diffs everything in the git tree. */
export const RESULT_JSON = '../.timebomb-results.json';
export const RESULT_XML = '../.timebomb-results.xml';
const NPM_PLACEHOLDER = /no test specified/;
const PYTHON_EXTRAS = ['test', 'tests', 'testing', 'dev'];

export interface SuitePlan {
  language: string;
  /** Install command, run with the real clock. */
  install: string;
  /** Test command with a machine reporter. */
  test: string;
  format: ReportFormat;
  resultFile?: string;
}

export type Detection = { plan: SuitePlan; reason?: undefined } | { plan: null; reason: string };

export interface DetectOptions {
  /** Where the Python virtual environment goes (outside the git tree); "<dir>/../.timebomb-venv" by default. */
  venv?: string;
}

/** Every reporter but pytest's junit XML comes from a Node runner (mocha, jest, vitest, node --test, tape, tap, ava). */
export const isNodeSuite = (plan: Pick<SuitePlan, 'format'>) => plan.format !== 'junit';

/** Quote one word for sh. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", String.raw`'\''`)}'`;
}

// ---------- Node ----------

interface PackageJson {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

interface Runner {
  name: string;
  args: string;
  format: ReportFormat;
  resultFile?: string;
}

const RUNNERS: Runner[] = [
  // Two workers at most: the machine has one shared vCPU and 1 GB of memory (mocha runs in one process; pytest gets no -n).
  { name: 'vitest', args: `--maxWorkers=2 --minWorkers=1 --reporter=json --outputFile=${RESULT_JSON}`, format: 'vitest', resultFile: RESULT_JSON },
  { name: 'jest', args: `--maxWorkers=2 --json --outputFile=${RESULT_JSON}`, format: 'jest', resultFile: RESULT_JSON },
  { name: 'mocha', args: '--reporter json', format: 'mocha' },
];
/** Runners that print TAP when asked: the "npm test with TAP" fallback. */
const TAP_RUNNERS = [
  { name: 'tape', args: '' },
  { name: 'tap', args: '--reporter=tap' },
  { name: 'ava', args: '--tap' },
];

const mentions = (script: string, name: string) => new RegExp(String.raw`(^|[\s/;&|(])${name}(\s|$|[;&|)])`).test(script);
const npmTest = (args: string) => `npm test --silent${args ? ` -- ${args}` : ''}`;

export function nodeInstall(dir: string): string {
  const corepack = 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack';
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return `${corepack} pnpm install --frozen-lockfile`;
  if (existsSync(join(dir, 'yarn.lock'))) return `${corepack} yarn install`;
  if (existsSync(join(dir, 'package-lock.json')) || existsSync(join(dir, 'npm-shrinkwrap.json'))) return 'npm ci';
  return 'npm install';
}

/** The test command and reporter of a package, or the reason there is none. */
export function nodeTest(pkg: PackageJson): Omit<SuitePlan, 'language' | 'install'> | string {
  const script = pkg.scripts?.test && !NPM_PLACEHOLDER.test(pkg.scripts.test) ? pkg.scripts.test : '';
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const plan = (runner: Runner, test: string) => ({ test, format: runner.format, ...(runner.resultFile ? { resultFile: runner.resultFile } : {}) });
  const named = RUNNERS.find((r) => mentions(script, r.name));
  if (named) return plan(named, npmTest(named.args));
  if (/\bnode\s+--test\b/.test(script)) {
    return { test: `PATH="$PWD/node_modules/.bin:$PATH" ${script.replace(/\bnode\s+--test\b/, 'node --test --test-reporter=tap')}`, format: 'tap' };
  }
  const tap = TAP_RUNNERS.find((r) => mentions(script, r.name));
  if (tap) return { test: npmTest(tap.args), format: 'tap' };
  const installed = RUNNERS.find((r) => Object.hasOwn(deps, r.name));
  if (installed) return plan(installed, `npx --no-install ${installed.name} ${installed.args}`);
  return script ? `the test script "${script}" uses no runner with a machine reporter (jest, vitest, mocha, node --test, TAP)` : 'package.json has no test script';
}

function nodePlan(dir: string): Detection {
  let pkg: PackageJson;
  try {
    pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as PackageJson;
  } catch (error) {
    return { plan: null, reason: `package.json cannot be read: ${(error as Error).message}` };
  }
  const test = nodeTest(pkg);
  if (typeof test === 'string') return { plan: null, reason: test };
  return { plan: { language: 'javascript', install: nodeInstall(dir), ...test } };
}

// ---------- Python ----------

const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');

/** The lines of an INI/TOML `[header]` section, up to the next line that starts with `[`. */
function sectionLines(text: string, header: string): string[] {
  const lines = text.split(/\r\n?|\n/);
  const start = lines.findIndex((line) => line.trimEnd() === header);
  if (start < 0) return [];
  const end = lines.findIndex((line, i) => i > start && line.startsWith('['));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** First capture group of `pattern` on each line that matches it. */
const lineKeys = (lines: string[], pattern: RegExp) => lines.flatMap((line) => pattern.exec(line)?.[1] ?? []);

/** The project's extras that hold its test dependencies (pyproject.toml, setup.cfg or setup.py). */
export function pythonExtras(dir: string): string[] {
  const pyproject = sectionLines(read(join(dir, 'pyproject.toml')), '[project.optional-dependencies]');
  const declared = new Set(lineKeys(pyproject, /^\s*"?([\w.-]+)"?\s*=/));
  const cfg = sectionLines(read(join(dir, 'setup.cfg')), '[options.extras_require]');
  for (const key of lineKeys(cfg, /^([\w.-]+)\s*=/)) declared.add(key);
  for (const m of read(join(dir, 'setup.py')).matchAll(/["']([\w.-]+)["']\s*:\s*\[/g)) declared.add(m[1]);
  return PYTHON_EXTRAS.filter((extra) => declared.has(extra));
}

export function requirementFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((file) => /^(.*[-_])?requirements([-_.].*)?\.txt$/i.test(file))
    .sort((a, b) => (a < b ? -1 : 1));
}

function pythonPlan(dir: string, venv: string): Detection {
  const isProject = ['pyproject.toml', 'setup.py', 'setup.cfg'].some((file) => existsSync(join(dir, file)));
  const requirements = requirementFiles(dir);
  if (!isProject && !requirements.length) return { plan: null, reason: 'no package.json, pyproject.toml, setup.py, setup.cfg or requirements*.txt' };
  const extras = pythonExtras(dir);
  const project = isProject ? ['-e', extras.length ? `.[${extras.join(',')}]` : '.'] : [];
  const args = [...requirements.flatMap((file) => ['-r', file]), ...project, 'pytest'].map(shellQuote).join(' ');
  const python = shellQuote(`${venv}/bin/python`);
  const install = [
    `if command -v uv >/dev/null 2>&1; then uv venv -q --allow-existing ${shellQuote(venv)} && uv pip install -q --python ${python} ${args};`,
    `else python3 -m venv ${shellQuote(venv)} && ${python} -m pip install -q ${args}; fi`,
  ].join(' ');
  // The checkout's own code wins over the installed copy, so a fix in a worktree is what gets tested.
  const path = existsSync(join(dir, 'src')) ? 'PYTHONPATH=src ' : '';
  const test = `${path}PYTHONDONTWRITEBYTECODE=1 ${python} -m pytest -q -p no:cacheprovider --junitxml=${RESULT_XML}`;
  return { plan: { language: 'python', install, test, format: 'junit', resultFile: RESULT_XML } };
}

/** Detect how to install and test the repo cloned in `dir`; `plan` is null with a reason when it cannot tell. */
export function detectSuite(dir: string, options: DetectOptions = {}): Detection {
  if (existsSync(join(dir, 'package.json'))) return nodePlan(dir);
  return pythonPlan(dir, options.venv ?? join(dir, '..', '.timebomb-venv'));
}
