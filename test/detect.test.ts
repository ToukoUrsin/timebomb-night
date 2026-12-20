import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RESULT_JSON, RESULT_XML, detectSuite, nodeTest, pythonExtras, requirementFiles, shellQuote } from '../src/detect.ts';

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-detect-'));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const pkg = (scripts: Record<string, string>, devDependencies: Record<string, string> = {}) => JSON.stringify({ scripts, devDependencies });

test('Node: the test script picks the runner and its machine reporter', () => {
  assert.deepEqual(nodeTest({ scripts: { test: 'jest --coverage' } }), {
    test: `npm test --silent -- --maxWorkers=2 --json --outputFile=${RESULT_JSON}`,
    format: 'jest',
    resultFile: RESULT_JSON,
  });
  assert.deepEqual(nodeTest({ scripts: { test: 'vitest run' } }), {
    test: `npm test --silent -- --maxWorkers=2 --minWorkers=1 --reporter=json --outputFile=${RESULT_JSON}`,
    format: 'vitest',
    resultFile: RESULT_JSON,
  });
  assert.deepEqual(nodeTest({ scripts: { test: 'npm run build && mocha test/*.js' } }), { test: 'npm test --silent -- --reporter json', format: 'mocha' });
  assert.deepEqual(nodeTest({ scripts: { test: 'node --test test/' } }), {
    test: 'PATH="$PWD/node_modules/.bin:$PATH" node --test --test-reporter=tap test/',
    format: 'tap',
  });
  assert.deepEqual(nodeTest({ scripts: { test: 'tape test/*.js' } }), { test: 'npm test --silent', format: 'tap' });
});

test('Node: a runner in devDependencies is used when the script does not name one; otherwise a reason', () => {
  assert.deepEqual(nodeTest({ scripts: { test: 'make test' }, devDependencies: { mocha: '^10' } }), {
    test: 'npx --no-install mocha --reporter json',
    format: 'mocha',
  });
  assert.match(String(nodeTest({ scripts: { test: 'make test' } })), /uses no runner with a machine reporter/);
  assert.equal(nodeTest({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }), 'package.json has no test script');
  assert.equal(nodeTest({}), 'package.json has no test script');
  assert.equal(typeof nodeTest({ scripts: { test: 'jester' } }), 'string', 'a word that only contains a runner name is not that runner');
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
  assert.match(plan?.install ?? '', /python3 -m venv '\/data\/work\/venvs\/acme_x' && '\/data\/work\/venvs\/acme_x\/bin\/python' -m pip install -q '-r' 'requirements-dev.txt' '-e' '\.\[test\]' 'pytest'; fi$/);
  assert.equal(
    plan?.test,
    `PYTHONPATH=src PYTHONDONTWRITEBYTECODE=1 '/data/work/venvs/acme_x/bin/python' -m pytest -q -p no:cacheprovider --junitxml=${RESULT_XML}`,
  );
});

test('Python: extras from setup.cfg and setup.py, requirement file names, and a plain requirements project', () => {
  assert.deepEqual(pythonExtras(repo({ 'setup.cfg': '[options.extras_require]\ntesting = pytest\n[flake8]\n' })), ['testing']);
  assert.deepEqual(pythonExtras(repo({ 'setup.py': 'setup(extras_require={"tests": ["pytest"], "dev": []})' })), ['tests', 'dev']);
  const dir = repo({ 'requirements.txt': '', 'test-requirements.txt': '', 'requirements_test.txt': '', 'notes.txt': '' });
  assert.deepEqual(requirementFiles(dir), ['requirements.txt', 'requirements_test.txt', 'test-requirements.txt']);
  const plan = detectSuite(dir).plan;
  assert.match(plan?.install ?? '', /'-r' 'requirements\.txt' '-r' 'requirements_test\.txt' '-r' 'test-requirements\.txt' 'pytest'/);
  assert.doesNotMatch(plan?.install ?? '', /'-e'/);
  assert.doesNotMatch(plan?.test ?? '', /PYTHONPATH/);
});

test('an unknown repo gives no plan and a reason', () => {
  assert.deepEqual(detectSuite(repo({ 'main.go': 'package main' })), {
    plan: null,
    reason: 'no package.json, pyproject.toml, setup.py, setup.cfg or requirements*.txt',
  });
  assert.equal(shellQuote("it's"), String.raw`'it'\''s'`);
});
