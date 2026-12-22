// How to install and test a cloned repo with a machine-readable reporter, so a fleet entry needs only "repo".
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ReportFormat } from './clock.ts';

/** Reporter files live next to the checkout, never inside it: the Gatekeeper diffs everything in the git tree. */
export const RESULT_JSON = '../.timebomb-results.json';
export const RESULT_XML = '../.timebomb-results.xml';
const NPM_PLACEHOLDER = /no test specified/;
/** The extras tried in this order; the first one the project declares that installs is used. */
const PYTHON_EXTRAS = ['test', 'tests', 'testing', 'dev'];
/** The repo's own test command, judged by its exit code alone. */
export const NPM_TEST = 'npm test';
const TYPE_ERROR = /TSError|Unable to compile TypeScript|error TS\d+/;
const MISSING_MODULE = /ModuleNotFoundError: No module named '([\w.]+)'/;
/** pytest refusing an option, e.g. one from the repo's addopts that needs a plugin we did not install (pytest-cov). */
const UNRECOGNIZED_ARGS = /unrecognized arguments:/;

/**
 * Another way to run a suite that did not run here today, tried once: when the run gave no per-test results or
 * exited 0 with no passing test ('no-results'), failed on TypeScript type errors ('type-errors'), on options pytest
 * does not know ('unrecognized-args') or on a Python module that is not installed ('missing-module': pytest and that
 * module go into the venv, then the same tests run again) or on a file of the repo that its build makes
 * ('missing-build': the package script runs once, then the same tests run again).
 */
export type Fallback =
  | { when: 'no-results' | 'type-errors' | 'unrecognized-args'; name: string; test: string; format: ReportFormat; resultFile?: string }
  | { when: 'missing-module'; name: string; venv: string; installed?: string[] }
  | { when: 'missing-build'; name: string; script: string };

/** What a run today with no passing test tells the fallbacks: whether it gave results, its exit code and its output. */
export interface FailedToday {
  results: boolean;
  exitCode: number;
  output: string;
  /** The checkout the run was in: a missing file must be inside it. */
  dir?: string;
}

/** The module a Python run missed (its top-level package), if it says so. */
export const missingModule = (output: string) => MISSING_MODULE.exec(output)?.[1].split('.')[0];

/** How many missing modules one suite installs, one per round, before it gives up. */
export const MISSING_MODULE_ROUNDS = 3;

/** Import names whose package on PyPI has another name; any other module installs under its own name. */
const PYTHON_PACKAGES: Record<string, string> = {
  yaml: 'PyYAML',
  dateutil: 'python-dateutil',
  sklearn: 'scikit-learn',
  PIL: 'Pillow',
  cv2: 'opencv-python',
  bs4: 'beautifulsoup4',
  dotenv: 'python-dotenv',
  jwt: 'PyJWT',
  magic: 'python-magic',
};

/** The package to pip install for an import name ("yaml" -> "PyYAML"). */
export const pythonPackage = (module: string) => PYTHON_PACKAGES[module] ?? module;

/**
 * The missing-module fallback after it installed `module`: kept (with the module noted, so the same one is not
 * installed twice) until MISSING_MODULE_ROUNDS modules went in.
 */
export function afterMissingModule(fallback: Extract<Fallback, { when: 'missing-module' }>, module: string): Fallback[] {
  const installed = [...(fallback.installed ?? []), module];
  return installed.length < MISSING_MODULE_ROUNDS ? [{ ...fallback, installed }] : [];
}

const MISSING_FILE = /\[ERR_MODULE_NOT_FOUND\]: Cannot find module '([^']+)'/;

/** The file of the repo (not of node_modules) a Node run could not import, if it says so: one its build makes. */
export function missingRepoFile(output: string, dir?: string): string | undefined {
  const file = MISSING_FILE.exec(output)?.[1];
  if (!file || file.includes('/node_modules/')) return undefined;
  return dir === undefined || file.startsWith(`${dir.replace(/\/$/, '')}/`) ? file : undefined;
}

const FALLBACK_MATCHES: Record<Fallback['when'], (today: FailedToday, fallback: Fallback) => boolean> = {
  // Exit 0 with no passing test: the reporter did not see the tests the command ran, so trust the exit code.
  'no-results': (today) => !today.results || today.exitCode === 0,
  'type-errors': (today) => TYPE_ERROR.test(today.output),
  'unrecognized-args': (today) => UNRECOGNIZED_ARGS.test(today.output),
  'missing-module': (today, fallback) => {
    const module = missingModule(today.output);
    return module !== undefined && !(fallback.when === 'missing-module' && fallback.installed?.includes(module));
  },
  'missing-build': (today) => missingRepoFile(today.output, today.dir) !== undefined,
};

/** The first of the plan's fallbacks that fits how the run today failed, and the plan without it (and those before it). */
export function nextFallback(plan: SuitePlan, today: FailedToday): { fallback: Fallback; rest: Fallback[] } | undefined {
  const fallbacks = plan.fallbacks ?? [];
  const i = fallbacks.findIndex((fallback) => FALLBACK_MATCHES[fallback.when](today, fallback));
  return i < 0 ? undefined : { fallback: fallbacks[i], rest: fallbacks.slice(i + 1) };
}

export interface SuitePlan {
  language: string;
  /** Install command, run with the real clock. */
  install: string;
  /** Test command with a machine reporter, or the plain one judged by its exit code (format 'exit'). */
  test: string;
  format: ReportFormat;
  resultFile?: string;
  /** The fallbacks not tried yet, in order. */
  fallbacks?: Fallback[];
  /** The fallback this plan came from; absent for the detected plan. */
  step?: string;
  /** The package script that makes files the suite imports: it runs once after each install of this plan. */
  build?: string;
  /** The Python uv makes the venv with, when the image's own one does not satisfy the project's requires-python. */
  python?: { version: string; reason: string };
}

export type Detection = { plan: SuitePlan; reason?: undefined } | { plan: null; reason: string };

export interface DetectOptions {
  /** Where the Python virtual environment goes (outside the git tree); "<dir>/../.timebomb-venv" by default. */
  venv?: string;
  /** The image's python3 version ("3.11.2"); unknown means it is assumed to satisfy the project. */
  python?: string;
}

/** Every reporter but pytest's junit XML comes from a Node runner; an exit-code suite is Node's in a JavaScript repo. */
export const isNodeSuite = (plan: Pick<SuitePlan, 'format' | 'language'>) => (plan.format === 'exit' ? plan.language === 'javascript' : plan.format !== 'junit');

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
  /** How to call the runner binary for one run (vitest would watch without "run"). */
  call: string;
  args: string;
  format: ReportFormat;
  resultFile?: string;
}

const RUNNERS: Runner[] = [
  // Two workers at most: the machine has one shared vCPU and 1 GB of memory (mocha runs in one process; pytest gets no -n).
  { name: 'vitest', call: 'vitest run', args: `--maxWorkers=2 --reporter=json --outputFile=${RESULT_JSON}`, format: 'vitest', resultFile: RESULT_JSON },
  { name: 'jest', call: 'jest', args: `--maxWorkers=2 --json --outputFile=${RESULT_JSON}`, format: 'jest', resultFile: RESULT_JSON },
  { name: 'mocha', call: 'mocha', args: '--reporter json', format: 'mocha' },
];
/** Runners that print TAP when asked: the "npm test with TAP" fallback. */
const TAP_RUNNERS = [
  { name: 'tape', args: '' },
  { name: 'tap', args: '--reporter=tap' },
  { name: 'ava', args: '--tap' },
];

const mentions = (script: string, name: string) => new RegExp(String.raw`(^|[\s/;&|(])${name}(\s|$|[;&|)])`).test(script);
const npmTest = (args: string) => `npm test --silent${args ? ` -- ${args}` : ''}`;
/** The commands a script chains with &&, ||, ; or a pipe. */
const scriptCommands = (script: string) => script.split(/&&|\|\||[;|]/).map((part) => part.trim()).filter(Boolean);
/** The words of one command; a quoted word stays whole. */
const words = (command: string) => command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=/;
const VITEST_SUBCOMMAND = /^(run|watch|dev)$/;

/**
 * The runner binary called directly with the arguments of the script's command that names it and the env assignments
 * before it (TZ=...): flags after "npm test --" reach only the last command of a chained script.
 */
function directCall(runner: Runner, script: string): string | undefined {
  const command = words(scriptCommands(script).find((part) => mentions(part, runner.name)) ?? '');
  const at = command.findIndex((word) => word === runner.name || word.endsWith(`/${runner.name}`));
  if (at < 0) return undefined;
  const env = command.slice(0, at).filter((word) => ENV_ASSIGNMENT.test(word));
  const rest = command.slice(at + 1);
  const own = runner.name === 'vitest' && VITEST_SUBCOMMAND.test(rest[0] ?? '') ? rest.slice(1) : rest;
  return [...env, 'npx --no-install', runner.call, ...own, runner.args].join(' ');
}

/** The repo's own test command judged by its exit code: the last way to run a Node suite. */
const EXIT_PLAN = { test: NPM_TEST, format: 'exit' } as const;
const EXIT_FALLBACK: Fallback = { when: 'no-results', name: 'exit code', ...EXIT_PLAN };
/** Environment that makes ts-node skip type checking (and read the tsconfig's files). */
const TRANSPILE_ONLY = 'TS_NODE_TRANSPILE_ONLY=true TS_NODE_FILES=true';
/** A TypeScript loader named in the script ("-r ts-node/register", "--import=tsx") or installed. */
const TS_LOADER = /\b(ts-node|tsx)\b/;
/** The next shell word after whitespace, from `at` on: where it starts and ends. */
const NEXT_WORD = /\s+([^\s;&|]+)/y;
const TEST_FLAG = '--test';

function nextWord(script: string, at: number): { text: string; end: number } | undefined {
  NEXT_WORD.lastIndex = at;
  const text = NEXT_WORD.exec(script)?.[1];
  return text === undefined ? undefined : { text, end: NEXT_WORD.lastIndex };
}

/** `--test` itself, not --test-reporter and the like. */
function isTestFlag(word: string): boolean {
  return word.startsWith(TEST_FLAG) && !/[-\w]/.test(word.charAt(TEST_FLAG.length));
}

/** After `node` at `at`: its flags (each with an optional value) up to `--test`; the index right after `--test`. */
function testFlagEnd(script: string, at: number): number | undefined {
  for (let word = nextWord(script, at); word; word = nextWord(script, at)) {
    if (isTestFlag(word.text)) return word.end - word.text.length + TEST_FLAG.length;
    if (!word.text.startsWith('-') || word.text === '-') return undefined;
    at = word.end;
    const value = nextWord(script, at);
    if (value && !value.text.startsWith('-')) at = value.end;
  }
  return undefined;
}

/** The index right after `--test` of the first `node` with its flags up to `--test`, if any. */
function nodeTestEnd(script: string): number | undefined {
  for (const node of script.matchAll(/\bnode/g)) {
    const end = testFlagEnd(script, node.index + 'node'.length);
    if (end !== undefined) return end;
  }
  return undefined;
}

/** A `node --test` script with its reporter flags replaced by TAP on stdout; every other flag stays. */
export function tapScript(script: string): string {
  const bare = script.replace(/\s+--test-reporter(-destination)?(=|\s+)\S+/g, '');
  const end = nodeTestEnd(bare);
  return end === undefined ? bare : `${bare.slice(0, end)} --test-reporter=tap${bare.slice(end)}`;
}

/** The fallbacks of a parsed Node plan: transpile only for mocha with a TypeScript loader, then the exit code. */
function nodeFallbacks(runner: string, test: string, script: string, deps: Record<string, string>): Fallback[] {
  const typescript = runner === 'mocha' && (Object.keys(deps).some((name) => TS_LOADER.test(name)) || TS_LOADER.test(script));
  const transpile: Fallback[] = typescript ? [{ when: 'type-errors', name: 'transpile only', test: `${TRANSPILE_ONLY} ${test}`, format: 'mocha' }] : [];
  return [...transpile, ...(script ? [EXIT_FALLBACK] : [])];
}

/** Scripts that make the files a package's own code imports (src/data.js, dist/...), in the order tried. */
const BUILD_SCRIPTS = ['build', 'prepare', 'prepublishOnly'];

/**
 * The build to run once when the suite cannot import a file of the repo: the first build-like script, else a pretest
 * that the test command skips (only "npm test" runs it).
 */
function buildFallback(scripts: Record<string, string>, test: string): Fallback[] {
  const pretest = test.startsWith(NPM_TEST) ? [] : ['pretest'];
  const script = [...BUILD_SCRIPTS, ...pretest].find((name) => scripts[name]);
  return script ? [{ when: 'missing-build', name: `npm run ${script}`, script }] : [];
}

export function nodeInstall(dir: string): string {
  const corepack = 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack';
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return `${corepack} pnpm install --frozen-lockfile`;
  if (existsSync(join(dir, 'yarn.lock'))) return `${corepack} yarn install`;
  if (existsSync(join(dir, 'package-lock.json')) || existsSync(join(dir, 'npm-shrinkwrap.json'))) return 'npm ci';
  return 'npm install';
}

type NodeSuite = Omit<SuitePlan, 'language' | 'install'>;

/** The parsed way to run a package's tests (runner name, command, format), if any. */
function parsedNodeTest(script: string, deps: Record<string, string>): { runner: string; test: string; format: ReportFormat; resultFile?: string } | undefined {
  const plan = (runner: Runner, test: string) => ({ runner: runner.name, test, format: runner.format, ...(runner.resultFile ? { resultFile: runner.resultFile } : {}) });
  const named = RUNNERS.find((r) => mentions(script, r.name));
  const chained = named && scriptCommands(script).length > 1 ? directCall(named, script) : undefined;
  if (named) return plan(named, chained ?? npmTest(named.args));
  if (nodeTestEnd(script) !== undefined) return { runner: 'node --test', test: `PATH="$PWD/node_modules/.bin:$PATH" ${tapScript(script)}`, format: 'tap' };
  const tap = TAP_RUNNERS.find((r) => mentions(script, r.name));
  if (tap) return { runner: tap.name, test: npmTest(tap.args), format: 'tap' };
  const installed = RUNNERS.find((r) => Object.hasOwn(deps, r.name));
  return installed && plan(installed, `npx --no-install ${installed.call} ${installed.args}`);
}

/**
 * The test command and reporter of a package, with its fallbacks; a test script with no runner we parse runs as is,
 * judged by its exit code. The reason when there is no test script.
 */
export function nodeTest(pkg: PackageJson): NodeSuite | string {
  const script = pkg.scripts?.test && !NPM_PLACEHOLDER.test(pkg.scripts.test) ? pkg.scripts.test : '';
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const parsed = parsedNodeTest(script, deps);
  const withFallbacks = (plan: NodeSuite, fallbacks: Fallback[]) => {
    const all = [...buildFallback(pkg.scripts ?? {}, plan.test), ...fallbacks];
    return all.length ? { ...plan, fallbacks: all } : plan;
  };
  if (parsed) {
    const { runner, ...plan } = parsed;
    return withFallbacks(plan, nodeFallbacks(runner, plan.test, script, deps));
  }
  return script ? withFallbacks({ ...EXIT_PLAN }, []) : 'package.json has no test script';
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

const sortNames = (names: string[]) => names.sort((a, b) => (a < b ? -1 : 1));

/** The requirement files in the repo's root (requirements*.txt, test-requirements.txt, ...) and requirements/test*.txt. */
export function requirementFiles(dir: string): string[] {
  const root = readdirSync(dir).filter((file) => /^(.*[-_])?requirements([-_.].*)?\.txt$/i.test(file));
  const folder = join(dir, 'requirements');
  const tests = existsSync(folder) && statSync(folder).isDirectory() ? readdirSync(folder).filter((file) => /^test.*\.txt$/i.test(file)) : [];
  return [...sortNames(root), ...sortNames(tests).map((file) => `requirements/${file}`)];
}

/**
 * Make the venv (with uv when it is there, else python3 -m venv) and define `pipi`, which installs into it; the
 * command after it can call `pipi <args>`.
 */
export function pipSetup(venv: string, version?: string): string {
  const python = shellQuote(`${venv}/bin/python`);
  // A Python the image lacks: only uv can fetch it, so there is no python3 -m venv fallback.
  if (version) return `uv venv -q --allow-existing --python ${shellQuote(version)} ${shellQuote(venv)} && pipi() { uv pip install -q --python ${python} "$@"; }`;
  return [
    `if command -v uv >/dev/null 2>&1; then uv venv -q --allow-existing ${shellQuote(venv)} && pipi() { uv pip install -q --python ${python} "$@"; };`,
    `else python3 -m venv ${shellQuote(venv)} && pipi() { ${python} -m pip install -q "$@"; }; fi`,
  ].join(' ');
}

/** A second way to install after `command` failed with `output`; each is tried once (src/crew-tools.ts). */
export interface InstallFallback {
  name: string;
  command: string;
}

const npmFallbacks: Array<[pattern: RegExp, fallback: (command: string) => InstallFallback]> = [
  [/\bERESOLVE\b|\bEOVERRIDE\b/, (command) => ({ name: 'legacy peer deps', command: `${command} --legacy-peer-deps` })],
  [/\bEBADENGINE\b/, (command) => ({ name: 'engine strict off', command: `${command} --engine-strict=false` })],
  [/\bEINTEGRITY\b|integrity checksum failed/i, (command) => ({ name: 'clean npm cache', command: `npm cache clean --force && ${command}` })],
  [/Cannot read properties of null/, () => ({ name: 'no package lock', command: 'rm -rf node_modules && npm install --no-package-lock' })],
];

/** Whether a failed install's output is one an npm install fallback gets around (ERESOLVE, a null edgesOut, ...). */
export const hasInstallFallback = (output: string) => npmFallbacks.some(([pattern]) => pattern.test(output));

/** The fallback for this failed install, if one fits and has not been `tried` (names): npm's, else a fresh venv. */
export function installFallback(command: string, output: string, venv: string, tried: string[] = []): InstallFallback | undefined {
  const fits = command.startsWith('npm ')
    ? npmFallbacks.filter(([pattern]) => pattern.test(output)).map(([, fallback]) => fallback(command))
    : command.includes(venv) ? [{ name: 'fresh venv', command: `rm -rf ${shellQuote(venv)} && ${command}` }] : [];
  return fits.find((fallback) => !tried.includes(fallback.name));
}

/** Install these packages into the venv (the retry after a ModuleNotFoundError). */
export const pipInstall = (venv: string, packages: string[], version?: string) => `${pipSetup(venv, version)} && pipi ${packages.map(shellQuote).join(' ')}`;

// ---------- requires-python ----------

const REQUIRES_PYTHON = [/^\s*requires-python\s*=\s*["']([^"']+)["']/m, /^\s*python_requires\s*=\s*["']?([^"'\n#]+)/m, /python_requires\s*=\s*["']([^"']+)["']/];
const PYTHON_FILES = ['pyproject.toml', 'setup.cfg', 'setup.py'];
/** The Python versions uv is asked for, lowest first. */
const PYTHON_MINORS = Array.from({ length: 8 }, (_, i) => `3.${i + 8}`);

/** The project's requires-python (pyproject.toml, setup.cfg or setup.py), if it declares one. */
export function requiresPython(dir: string): string | undefined {
  for (const file of PYTHON_FILES) {
    const text = read(join(dir, file));
    const found = REQUIRES_PYTHON.map((pattern) => pattern.exec(text)?.[1].trim()).find(Boolean);
    if (found) return found;
  }
  return undefined;
}

const versionParts = (version: string) => version.split('.').map((part) => Number.parseInt(part, 10) || 0);

function compareVersions(a: string, b: string): number {
  const [x, y] = [versionParts(a), versionParts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** `version` equals `wanted`, where "3.12.*" matches every 3.12 release. */
function sameVersion(version: string, wanted: string): boolean {
  if (!wanted.endsWith('.*')) return compareVersions(version, wanted) === 0;
  const prefix = versionParts(wanted.slice(0, -2));
  return prefix.every((part, i) => (versionParts(version)[i] ?? 0) === part);
}

const CLAUSE = /^(~=|==|!=|>=|<=|>|<)?\s*([\d.*]+)$/;
const COMPARISONS: Record<string, (order: number) => boolean> = { '>=': (o) => o >= 0, '<=': (o) => o <= 0, '>': (o) => o > 0, '<': (o) => o < 0 };

function meetsClause(version: string, clause: string): boolean {
  const match = CLAUSE.exec(clause.trim());
  if (!match) return true; // a clause we cannot read never rules a version out
  const [, op = '==', wanted] = match;
  if (op === '==') return sameVersion(version, wanted);
  if (op === '!=') return !sameVersion(version, wanted);
  if (op === '~=') return compareVersions(version, wanted) >= 0 && sameVersion(version, `${wanted.split('.').slice(0, -1).join('.')}.*`);
  return COMPARISONS[op](compareVersions(version, wanted));
}

/** Whether a Python version satisfies a PEP 440 specifier such as ">=3.9,<4". */
export const satisfiesPython = (version: string, spec: string) => spec.split(',').every((clause) => meetsClause(version, clause));

/** The lowest 3.x that satisfies the specifier, if any. */
export const lowestPython = (spec: string) => PYTHON_MINORS.find((minor) => satisfiesPython(minor, spec));

/** The Python uv must fetch when the image's `python` does not satisfy the project's requires-python. */
export function pythonChoice(dir: string, python: string | undefined): SuitePlan['python'] {
  const spec = requiresPython(dir);
  if (!spec || !python || satisfiesPython(python, spec)) return undefined;
  const version = lowestPython(spec);
  return version ? { version, reason: `the project requires Python ${spec}, the image has ${python}` } : undefined;
}

// ---------- test dependencies of a missing module ----------

/** Whether the module comes from a test or dev extra: an extra named so, holding a requirement of that name. */
const TEST_EXTRA = /test|dev/i;
const TEST_REQUIREMENTS = /^requirements.*test.*\.txt$|^requirements-dev.*\.txt$/i;
const normalName = (name: string) => name.toLowerCase().replaceAll(/[-_.]+/g, '_');
/** The distribution name a requirement line starts with. */
const requirementName = (line: string) => /^\s*([A-Za-z0-9][\w.-]*)/.exec(line)?.[1];

/** Each extra of a pyproject.toml or setup.cfg section with the requirements listed under it. */
function extraRequirements(lines: string[], quoted: boolean): Map<string, string[]> {
  const extras = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines) {
    const key = /^\s*"?([\w.-]+)"?\s*=(.*)$/.exec(line);
    if (key) extras.set(key[1], (current = []));
    const rest = key ? key[2] : line;
    const items = quoted ? [...rest.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]) : [rest];
    current?.push(...items.flatMap((item) => requirementName(item) ?? []));
  }
  return extras;
}

function declaredExtras(dir: string): Map<string, string[]> {
  const pyproject = extraRequirements(sectionLines(read(join(dir, 'pyproject.toml')), '[project.optional-dependencies]'), true);
  const cfg = extraRequirements(sectionLines(read(join(dir, 'setup.cfg')), '[options.extras_require]'), false);
  return new Map([...pyproject, ...cfg]);
}

/** The test and dev requirement files in the repo's root and its requirements/ folder. */
function testRequirementFiles(dir: string): string[] {
  const folder = join(dir, 'requirements');
  const nested = existsSync(folder) && statSync(folder).isDirectory() ? readdirSync(folder).filter((f) => TEST_EXTRA.test(f) && f.endsWith('.txt')).map((f) => `requirements/${f}`) : [];
  return [...sortNames(readdirSync(dir).filter((file) => TEST_REQUIREMENTS.test(file))), ...sortNames(nested)];
}

/**
 * The pip arguments that install the project's test or dev dependencies naming `module` (its test/dev extras, its
 * requirements*test*.txt and requirements-dev*.txt files), or none when no such file or extra names it.
 */
export function testDependencies(dir: string, module: string): string[] {
  const wanted = normalName(module);
  const names = (list: string[]) => list.some((name) => normalName(name) === wanted);
  const extras = [...declaredExtras(dir)].filter(([extra, list]) => TEST_EXTRA.test(extra) && names(list)).map(([extra]) => ['-e', `.[${extra}]`]);
  const files = testRequirementFiles(dir).filter((file) => names(read(join(dir, file)).split(/\r?\n/).flatMap((line) => requirementName(line) ?? [])));
  return [...extras.flat(), ...files.flatMap((file) => ['-r', file])];
}

/** The project itself, editable, with the first of its test extras that installs (then without extras). */
function projectInstall(dir: string): string {
  const targets = [...pythonExtras(dir).map((extra) => `.[${extra}]`), '.'];
  return `{ ${targets.map((target) => `pipi -e ${shellQuote(target)}`).join(' || ')}; }`;
}

function pythonPlan(dir: string, venv: string, image?: string): Detection {
  const isProject = ['pyproject.toml', 'setup.py', 'setup.cfg'].some((file) => existsSync(join(dir, file)));
  const requirements = requirementFiles(dir);
  if (!isProject && !requirements.length) return { plan: null, reason: 'no package.json, pyproject.toml, setup.py, setup.cfg or requirements*.txt' };
  const args = [...requirements.flatMap((file) => ['-r', file]), 'pytest'].map(shellQuote).join(' ');
  const python = pythonChoice(dir, image);
  const install = [pipSetup(venv, python?.version), `pipi ${args}`, ...(isProject ? [projectInstall(dir)] : [])].join(' && ');
  // The checkout's own code wins over the installed copy, so a fix in a worktree is what gets tested.
  const path = existsSync(join(dir, 'src')) ? 'PYTHONPATH=src ' : '';
  const venvPython = shellQuote(`${venv}/bin/python`);
  const test = `${path}PYTHONDONTWRITEBYTECODE=1 ${venvPython} -m pytest -p no:cacheprovider -q --junitxml=${RESULT_XML}`;
  // An unknown option stops pytest before it collects, so it comes first; a missing module shows up after it.
  const fallbacks: Fallback[] = [
    { when: 'unrecognized-args', name: "the repo's pytest addopts dropped (-o addopts=)", test: `${test} -o addopts=`, format: 'junit', resultFile: RESULT_XML },
    { when: 'missing-module', name: 'missing module', venv },
  ];
  return { plan: { language: 'python', install, test, format: 'junit', resultFile: RESULT_XML, fallbacks, ...(python && { python }) } };
}

/** Detect how to install and test the repo cloned in `dir`; `plan` is null with a reason when it cannot tell. */
export function detectSuite(dir: string, options: DetectOptions = {}): Detection {
  if (existsSync(join(dir, 'package.json'))) return nodePlan(dir);
  return pythonPlan(dir, options.venv ?? join(dir, '..', '.timebomb-venv'), options.python);
}
