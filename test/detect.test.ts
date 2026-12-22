import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NPM_TEST, RESULT_JSON, RESULT_XML, detectSuite, installFallback, isNodeSuite, lowestPython, missingModule, missingRepoFile, nextFallback, nodeTest, pipInstall, pythonExtras, requirementFiles, requiresPython, satisfiesPython, shellQuote, tapScript, testDependencies, type SuitePlan } from '../src/detect.ts';

const EXIT_FALLBACK = { when: 'no-results', name: 'exit code', test: NPM_TEST, format: 'exit' };

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-detect-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const pkg = (scripts: Record<string, string>, devDependencies: Record<string, string> = {}) => JSON.stringify({ scripts, devDependencies });

test('requires-python the image does not satisfy makes the venv with uv for the lowest Python that does', () => {
  assert.deepEqual(['3.11.2', '3.12.0', '3.13.1'].map((v) => satisfiesPython(v, '>=3.12')), [false, true, true]);
  assert.deepEqual(['3.9', '3.10.4', '3.11'].map((v) => satisfiesPython(v, '>=3.9, <3.11, !=3.10.*')), [true, false, false]);
  assert.equal(satisfiesPython('3.12.7', '~=3.12'), true);
  assert.deepEqual([lowestPython('>=3.12'), lowestPython('>3.10,<4'), lowestPython('<3')], ['3.12', '3.11', undefined]);

  const dir = repo({ 'pyproject.toml': '[project]\nname = "icalendar"\nrequires-python = ">=3.12"\n' });
  assert.equal(requiresPython(dir), '>=3.12');
  const plan = detectSuite(dir, { venv: '/v', python: '3.11.2' }).plan;
  assert.deepEqual(plan?.python, { version: '3.12', reason: 'the project requires Python >=3.12, the image has 3.11.2' });
  assert.match(plan?.install ?? '', /^uv venv -q --allow-existing --python '3\.12' '\/v' && pipi\(\)/);
  assert.equal(detectSuite(dir, { venv: '/v', python: '3.12.1' }).plan?.python, undefined, 'satisfied: the image\'s own Python');
  assert.equal(detectSuite(dir, { venv: '/v' }).plan?.python, undefined, 'an unknown image Python is assumed to do');
  assert.equal(requiresPython(repo({ 'setup.cfg': '[options]\npython_requires = >=3.10\n' })), '>=3.10');
});

test('npm EBADENGINE installs once more with engine-strict off; EOVERRIDE with legacy peer deps', () => {
  assert.deepEqual(installFallback('npm ci', 'npm error code EBADENGINE\nnpm error notsup Not compatible with your version of node/npm', '/v'), { name: 'engine strict off', command: 'npm ci --engine-strict=false' });
  const override = 'npm error code EOVERRIDE\nnpm error Override for sharp@^0.35.6 conflicts with direct dependency';
  assert.deepEqual(installFallback('npm ci', override, '/v'), { name: 'legacy peer deps', command: 'npm ci --legacy-peer-deps' });
  assert.equal(installFallback('npm ci --legacy-peer-deps', override, '/v', ['legacy peer deps']), undefined, 'still failing: the failure stands');
});

test('a missing module listed in a test or dev extra or a test requirements file installs those', () => {
  const dir = repo({
    'pyproject.toml': '[project]\nname = "x"\n[project.optional-dependencies]\ntest = [\n  "pytest-django>=4",\n  "freezegun",\n]\ndocs = ["freezegun"]\n',
    'requirements-dev.txt': 'freezegun==1.5\n',
    'requirements.txt': 'freezegun\n',
    'requirements/tests.txt': 'pytest_django\n',
  });
  assert.deepEqual(testDependencies(dir, 'freezegun'), ['-e', '.[test]', '-r', 'requirements-dev.txt']);
  assert.deepEqual(testDependencies(dir, 'pytest_django'), ['-e', '.[test]', '-r', 'requirements/tests.txt']);
  assert.deepEqual(testDependencies(dir, 'yaml'), []);
  const cfg = repo({ 'setup.cfg': '[options.extras_require]\ndev =\n    factory-boy\n' });
  assert.deepEqual(testDependencies(cfg, 'factory_boy'), ['-e', '.[dev]']);
});

test('Node: the test script picks the runner and its machine reporter', () => {
  assert.deepEqual(nodeTest({ scripts: { test: 'jest --coverage' } }), {
    test: `npm test --silent -- --maxWorkers=2 --json --outputFile=${RESULT_JSON}`,
    format: 'jest',
    resultFile: RESULT_JSON,
    fallbacks: [EXIT_FALLBACK],
  });
  assert.deepEqual(nodeTest({ scripts: { test: 'vitest run' } }), {
    test: `npm test --silent -- --maxWorkers=2 --reporter=json --outputFile=${RESULT_JSON}`,
    format: 'vitest',
    resultFile: RESULT_JSON,
    fallbacks: [EXIT_FALLBACK],
  });
  assert.deepEqual(nodeTest({ scripts: { test: 'npm run build && mocha test/*.js' } }), {
    test: 'npx --no-install mocha test/*.js --reporter json',
    format: 'mocha',
    fallbacks: [EXIT_FALLBACK],
  });
  assert.deepEqual(nodeTest({ scripts: { test: 'node --test test/' } }), {
    test: 'PATH="$PWD/node_modules/.bin:$PATH" node --test --test-reporter=tap test/',
    format: 'tap',
    fallbacks: [EXIT_FALLBACK],
  });
  assert.deepEqual(nodeTest({ scripts: { test: 'tape test/*.js' } }), { test: 'npm test --silent', format: 'tap', fallbacks: [EXIT_FALLBACK] });
});

test('Node: a chained test script calls the runner binary directly, keeping its env assignments and arguments', () => {
  const dayjs = 'TZ=Pacific/Auckland npm run test-tz && TZ=Europe/London npm run test-tz && npm run test-tz && jest';
  assert.equal((nodeTest({ scripts: { test: dayjs } }) as SuitePlan).test, `npx --no-install jest --maxWorkers=2 --json --outputFile=${RESULT_JSON}`);
  assert.equal(
    (nodeTest({ scripts: { test: 'TZ=UTC jest --config "jest config.js" && npm run lint' } }) as SuitePlan).test,
    `TZ=UTC npx --no-install jest --config "jest config.js" --maxWorkers=2 --json --outputFile=${RESULT_JSON}`,
  );
  assert.equal(
    (nodeTest({ scripts: { test: 'tsc; LANG=C ./node_modules/.bin/vitest run --root . | cat' } }) as SuitePlan).test,
    `LANG=C npx --no-install vitest run --root . --maxWorkers=2 --reporter=json --outputFile=${RESULT_JSON}`,
  );
  assert.equal((nodeTest({ scripts: { test: 'tsc && (jest)' } }) as SuitePlan).test, `npm test --silent -- --maxWorkers=2 --json --outputFile=${RESULT_JSON}`, 'no runner word: npm test');
  assert.equal((nodeTest({ devDependencies: { vitest: '^3' } }) as SuitePlan).test, `npx --no-install vitest run --maxWorkers=2 --reporter=json --outputFile=${RESULT_JSON}`);
});

test('Node: node --test keeps its other flags and gets TAP instead of its own reporters', () => {
  assert.equal(
    tapScript('node --import tsx --test --test-reporter=spec --test-reporter-destination=stdout --test-reporter junit --test-reporter-destination out.xml test/'),
    'node --import tsx --test --test-reporter=tap test/',
  );
  assert.equal(tapScript('node --test --experimental-test-coverage test/*.test.js'), 'node --test --test-reporter=tap --experimental-test-coverage test/*.test.js');
  assert.deepEqual(nodeTest({ scripts: { test: 'node build.js --test' } }), { test: NPM_TEST, format: 'exit' }, 'a script argument named --test is not node --test');
});

test('Node: a runner in devDependencies is used when the script does not name one; any other script runs by exit code', () => {
  assert.deepEqual(nodeTest({ scripts: { test: 'make test' }, devDependencies: { mocha: '^10' } }), {
    test: 'npx --no-install mocha --reporter json',
    format: 'mocha',
    fallbacks: [EXIT_FALLBACK],
  });
  assert.deepEqual(nodeTest({ scripts: { test: 'node test/index.test.js local' } }), { test: NPM_TEST, format: 'exit' });
  assert.deepEqual(nodeTest({ scripts: { test: 'jester' } }), { test: NPM_TEST, format: 'exit' }, 'a word that only contains a runner name is not that runner');
  assert.equal(nodeTest({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }), 'package.json has no test script');
  assert.equal(nodeTest({}), 'package.json has no test script');
  assert.deepEqual(nodeTest({ devDependencies: { jest: '^29' } }), {
    test: `npx --no-install jest --maxWorkers=2 --json --outputFile=${RESULT_JSON}`,
    format: 'jest',
    resultFile: RESULT_JSON,
  }, 'no script: no exit-code fallback');
});

test('Node: mocha with ts-node or tsx tries once more without type checks, then by exit code', () => {
  const plan = nodeTest({ scripts: { test: 'mocha -r ts-node/register test/**/*.ts' }, devDependencies: { 'ts-node': '^10' } });
  assert.equal(typeof plan, 'object');
  const fallbacks = (plan as SuitePlan).fallbacks;
  assert.deepEqual(fallbacks?.map((f) => f.name), ['transpile only', 'exit code']);
  assert.deepEqual(fallbacks?.[0], { when: 'type-errors', name: 'transpile only', test: 'TS_NODE_TRANSPILE_ONLY=true TS_NODE_FILES=true npm test --silent -- --reporter json', format: 'mocha' });
  assert.deepEqual((nodeTest({ scripts: { test: 'mocha --import=tsx' } }) as SuitePlan).fallbacks?.map((f) => f.name), ['transpile only', 'exit code']);
  assert.deepEqual((nodeTest({ scripts: { test: 'jest' }, devDependencies: { 'ts-node': '^10' } }) as SuitePlan).fallbacks?.map((f) => f.name), ['exit code']);
});

test('the fallback fitting how the run today failed is next; the ones before it are dropped', () => {
  const plan = nodeTest({ scripts: { test: 'mocha' }, devDependencies: { tsx: '^4' } }) as SuitePlan;
  assert.equal(nextFallback(plan, { results: true, exitCode: 1, output: '0 passing, 3 failing' }), undefined);
  const typed = nextFallback(plan, { results: false, exitCode: 1, output: 'TSError: ⨯ Unable to compile TypeScript:\nerror TS2322' });
  assert.equal(typed?.fallback.name, 'transpile only');
  assert.deepEqual(typed?.rest.map((f) => f.name), ['exit code']);
  const crashed = nextFallback(plan, { results: false, exitCode: 1, output: 'SyntaxError' });
  assert.equal(crashed?.fallback.name, 'exit code');
  assert.deepEqual(crashed?.rest, []);
  const unseen = nextFallback(plan, { results: true, exitCode: 0, output: 'Tests: 120 passed' });
  assert.equal(unseen?.fallback.name, 'exit code', 'exit 0 with no passing test parsed: judged by the exit code');
  assert.equal(missingModule("E   ModuleNotFoundError: No module named 'dateutil.tz'"), 'dateutil');
  assert.equal(missingModule('2 errors during collection'), undefined);
});

test('Node: a suite that cannot import a file of the repo runs the build-like script once, then again', () => {
  const holidays = nodeTest({ scripts: { test: 'mocha', build: 'run-s yaml build:only', prepare: 'npm run build' } }) as SuitePlan;
  assert.deepEqual(holidays.fallbacks?.[0], { when: 'missing-build', name: 'npm run build', script: 'build' });
  assert.equal((nodeTest({ scripts: { test: 'tsc && mocha', pretest: 'node gen.js' } }) as SuitePlan).fallbacks?.[0].name, 'npm run pretest', 'a pretest the runner skips');
  assert.equal((nodeTest({ scripts: { test: 'make check', pretest: 'node gen.js' } }) as SuitePlan).fallbacks, undefined, 'npm test runs its pretest itself');
  const dir = '/data/work/commenthol_date-holidays';
  const output = `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${dir}/src/data.js' imported from ${dir}/src/Holidays.js`;
  const plan = holidays;
  assert.equal(nextFallback(plan, { results: true, exitCode: 1, output, dir })?.fallback.name, 'npm run build');
  assert.equal(nextFallback(plan, { results: true, exitCode: 1, output, dir: '/elsewhere' }), undefined, 'outside the checkout');
  assert.equal(missingRepoFile(output.replace('/src/data.js', '/node_modules/x/index.js')), undefined, 'a dependency is not built');
});

test('an exit-code suite moves the clock like a Node suite only in a JavaScript repo', () => {
  assert.equal(isNodeSuite({ format: 'exit', language: 'javascript' }), true);
  assert.equal(isNodeSuite({ format: 'exit', language: 'unknown' }), false);
  assert.equal(isNodeSuite({ format: 'tap', language: 'unknown' }), true);
  assert.equal(isNodeSuite({ format: 'junit', language: 'python' }), false);
});

test('Node: the install command follows the lockfile', () => {
  const install = (files: Record<string, string>) => detectSuite(repo({ 'package.json': pkg({ test: 'jest' }), ...files })).plan?.install;
  assert.equal(install({ 'package-lock.json': '{}' }), 'npm ci');
  assert.equal(install({ 'pnpm-lock.yaml': '' }), 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --frozen-lockfile');
  assert.equal(install({ 'yarn.lock': '' }), 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack yarn install');
  assert.equal(install({}), 'npm install');
  const plan = detectSuite(repo({ 'package.json': pkg({ test: 'jest' }) })).plan;
  assert.equal(plan?.language, 'javascript');
  assert.match(detectSuite(repo({ 'package.json': '{not json' })).reason ?? '', /package\.json cannot be read/);
});

test('Python: test extras and requirements files, installed into a venv outside the checkout, run with junit XML', () => {
  const dir = repo({
    'pyproject.toml': '[project]\nname = "x"\n\n[project.optional-dependencies]\ntest = ["pytest"]\ndocs = ["sphinx"]\n\n[tool.x]\ndev = 1\n',
    'requirements-dev.txt': 'freezegun\n',
    'src/x/__init__.py': '',
  });
  const { plan } = detectSuite(dir, { venv: '/data/work/venvs/acme_x' });
  assert.equal(plan?.language, 'python');
  assert.equal(plan?.format, 'junit');
  assert.equal(plan?.resultFile, RESULT_XML);
  assert.match(plan?.install ?? '', /^if command -v uv .*uv venv -q --allow-existing '\/data\/work\/venvs\/acme_x'/);
  assert.match(plan?.install ?? '', /python3 -m venv '\/data\/work\/venvs\/acme_x' && pipi\(\) \{ '\/data\/work\/venvs\/acme_x\/bin\/python' -m pip install -q "\$@"; \}; fi/);
  assert.match(plan?.install ?? '', / && pipi '-r' 'requirements-dev.txt' 'pytest' && \{ pipi -e '\.\[test\]' \|\| pipi -e '\.'; \}$/);
  assert.equal(
    plan?.test,
    `PYTHONPATH=src PYTHONDONTWRITEBYTECODE=1 '/data/work/venvs/acme_x/bin/python' -m pytest -p no:cacheprovider -q --junitxml=${RESULT_XML}`,
  );
  assert.deepEqual(plan?.fallbacks, [
    { when: 'unrecognized-args', name: "the repo's pytest addopts dropped (-o addopts=)", test: `${plan?.test} -o addopts=`, format: 'junit', resultFile: RESULT_XML },
    { when: 'missing-module', name: 'missing module', venv: '/data/work/venvs/acme_x' },
  ]);
});

test('Python: options pytest does not know (the repo addopts) retry once without addopts, then a missing module', () => {
  const plan = detectSuite(repo({ 'pyproject.toml': '[project]\nname = "x"\n' }), { venv: '/v' }).plan as SuitePlan;
  const output = 'ERROR: usage: pytest [options]\npytest: error: unrecognized arguments: --cov-fail-under=100\n  inifile: pyproject.toml';
  const dropped = nextFallback(plan, { results: false, exitCode: 4, output });
  assert.match(dropped?.fallback.name ?? '', /addopts dropped/);
  assert.deepEqual(dropped?.rest.map((f) => f.name), ['missing module']);
  const missing = nextFallback(plan, { results: false, exitCode: 2, output: "ModuleNotFoundError: No module named 'dateutil'" });
  assert.deepEqual([missing?.fallback.name, missing?.rest], ['missing module', []]);
});

test('Python: extras are tried in order test, tests, dev; requirements/test*.txt is installed too', () => {
  const dir = repo({
    'setup.py': 'setup(extras_require={"dev": [], "tests": ["pytest"], "test": []})',
    'requirements/test.txt': '',
    'requirements/test-extra.txt': '',
    'requirements/docs.txt': '',
  });
  assert.deepEqual(requirementFiles(dir), ['requirements/test-extra.txt', 'requirements/test.txt']);
  const install = detectSuite(dir, { venv: '/v' }).plan?.install ?? '';
  assert.match(install, /pipi '-r' 'requirements\/test-extra.txt' '-r' 'requirements\/test.txt' 'pytest' && \{ pipi -e '\.\[test\]' \|\| pipi -e '\.\[tests\]' \|\| pipi -e '\.\[dev\]' \|\| pipi -e '\.'; \}$/);
  assert.match(pipInstall('/v', ['pytest', 'dateutil']), /fi && pipi 'pytest' 'dateutil'$/);
});

test('Python: extras from setup.cfg and setup.py, requirement file names, and a plain requirements project', () => {
  assert.deepEqual(pythonExtras(repo({ 'setup.cfg': '[options.extras_require]\ntesting = pytest\n[flake8]\n' })), ['testing']);
  assert.deepEqual(pythonExtras(repo({ 'setup.py': 'setup(extras_require={"tests": ["pytest"], "dev": []})' })), ['tests', 'dev']);
  const dir = repo({ 'requirements.txt': '', 'test-requirements.txt': '', 'requirements_test.txt': '', 'notes.txt': '' });
  assert.deepEqual(requirementFiles(dir), ['requirements.txt', 'requirements_test.txt', 'test-requirements.txt']);
  const plan = detectSuite(dir).plan;
  assert.match(plan?.install ?? '', /'-r' 'requirements\.txt' '-r' 'requirements_test\.txt' '-r' 'test-requirements\.txt' 'pytest'$/);
  assert.doesNotMatch(plan?.install ?? '', /pipi -e/);
  assert.doesNotMatch(plan?.test ?? '', /PYTHONPATH/);
});

test('an unknown repo gives no plan and a reason', () => {
  assert.deepEqual(detectSuite(repo({ 'main.go': 'package main' })), {
    plan: null,
    reason: 'no package.json, pyproject.toml, setup.py, setup.cfg or requirements*.txt',
  });
  assert.equal(shellQuote("it's"), String.raw`'it'\''s'`);
});
