import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DATE_RISK_RULES, NOT_SCANNED, SonarClient, SonarError, TEST_GLOBS, isBridgeFailure, scannerCommand, scannerMaxSpace, sonarConfigFromEnv } from '../src/sonar.ts';

interface Call {
  url: URL;
  init?: RequestInit;
}

/** A fake fetch that answers each call with the next queued [status, body]. */
function fakeFetch(...answers: Array<[number, unknown]>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url: new URL(url), init });
    const [status, body] = answers.shift() ?? [500, 'no answer queued'];
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  };
  return { calls, fetch };
}

function client(fake: ReturnType<typeof fakeFetch>, extra: Partial<ConstructorParameters<typeof SonarClient>[0]> = {}) {
  return new SonarClient({ token: 'tok', organization: 'night-org', fetch: fake.fetch, ...extra });
}

const issue = (key: string) => ({ key, rule: 'python:S6903', component: 'p:src/a.py', line: 3, message: 'utcnow' });

test('the date-risk rules are SonarQube rule keys', () => {
  assert.ok(DATE_RISK_RULES.includes('python:S6903'));
  for (const rule of DATE_RISK_RULES) assert.match(rule, /^[a-z]+:S\d+$/);
});

test('pullRequestUrl is the page of the pull request\'s analysis', () => {
  const url = client(fakeFetch()).pullRequestUrl('night-org_us_pki.js', '3');
  assert.equal(url, 'https://sonarcloud.io/summary/new_code?id=night-org_us_pki.js&pullRequest=3');
});

test('searchIssues sends the filter with a bearer token and follows pages', async () => {
  const fake = fakeFetch(
    [200, { issues: Array.from({ length: 500 }, (_, i) => issue(`a${i}`)), paging: { total: 501 } }],
    [200, { issues: [issue('last')], paging: { total: 501 } }],
  );
  const issues = await client(fake).searchIssues('night-org_pki.js', { rules: ['python:S6903', 'python:S6887'], pullRequest: '7' });
  assert.equal(issues.length, 501);
  assert.equal(issues.at(-1)?.key, 'last');
  const first = fake.calls[0];
  assert.equal(first.url.origin + first.url.pathname, 'https://sonarcloud.io/api/issues/search');
  assert.equal(first.url.searchParams.get('componentKeys'), 'night-org_pki.js');
  assert.equal(first.url.searchParams.get('organization'), 'night-org');
  assert.equal(first.url.searchParams.get('rules'), 'python:S6903,python:S6887');
  assert.equal(first.url.searchParams.get('pullRequest'), '7');
  assert.equal(first.url.searchParams.has('branch'), false);
  assert.equal(first.url.searchParams.get('resolved'), 'false');
  assert.deepEqual(first.init?.headers, { Authorization: 'Bearer tok' });
  assert.equal(fake.calls[1].url.searchParams.get('p'), '2');
});

test('createProject posts a form and treats an existing project as not created', async () => {
  const fake = fakeFetch([200, { project: {} }], [400, { errors: [{ msg: 'Could not create Project, key already exists: x' }] }]);
  assert.deepEqual(await client(fake).createProject('night-org', 'night-org_x', 'x'), { created: true });
  assert.deepEqual(await client(fake).createProject('night-org', 'night-org_x', 'x'), { created: false });
  const post = fake.calls[0];
  assert.equal(post.init?.method, 'POST');
  assert.equal(post.url.pathname, '/api/projects/create');
  assert.equal(post.init?.body, 'organization=night-org&project=night-org_x&name=x&visibility=public');
});

test('API errors become SonarError with the server message or status text', async () => {
  const fake = fakeFetch([403, { errors: [{ msg: 'Insufficient privileges' }] }], [502, '<html>bad gateway</html>']);
  await assert.rejects(client(fake).createProject('o', 'k', 'n'), (e: SonarError) => e.status === 403 && /Insufficient privileges/.test(e.message));
  await assert.rejects(client(fake).qualityGateStatus('k', { pullRequest: '1' }), (e: SonarError) => e.status === 502);
});

test('qualityGateStatus reads the pull request gate', async () => {
  const fake = fakeFetch([200, { projectStatus: { status: 'ERROR', conditions: [{ metricKey: 'new_bugs', status: 'ERROR' }] } }]);
  const gate = await client(fake).qualityGateStatus('night-org_x', { pullRequest: '12' });
  assert.deepEqual(gate, { status: 'ERROR', conditions: [{ metricKey: 'new_bugs', status: 'ERROR' }] });
  assert.equal(fake.calls[0].url.pathname, '/api/qualitygates/project_status');
  assert.equal(fake.calls[0].url.searchParams.get('pullRequest'), '12');
});

test('waitForAnalysis polls until the newest analysis of the pull request finished', async () => {
  const old = { id: 'old', status: 'SUCCESS', pullRequest: '12', submittedAt: '2026-12-21T01:00:00+0000' };
  const other = { id: 'other', status: 'SUCCESS', pullRequest: '9', submittedAt: '2026-12-21T02:10:00+0000' };
  const fake = fakeFetch(
    [200, { tasks: [other, old] }],
    [200, { tasks: [{ id: 'new', status: 'IN_PROGRESS', pullRequest: '12', submittedAt: '2026-12-21T02:05:00+0000' }, old] }],
    [200, { tasks: [{ id: 'new', status: 'SUCCESS', pullRequest: '12', submittedAt: '2026-12-21T02:05:00+0000' }, old] }],
  );
  const sleeps: number[] = [];
  const sonar = client(fake, { sleep: async (ms) => void sleeps.push(ms) });
  const task = await sonar.waitForAnalysis('night-org_x', { pullRequest: '12', submittedAfter: new Date('2026-12-21T02:00:00Z'), intervalMs: 5 });
  assert.equal(task.id, 'new');
  assert.deepEqual(sleeps, [5, 5]);
  assert.equal(fake.calls[0].url.pathname, '/api/ce/activity');
  assert.equal(fake.calls[0].url.searchParams.get('component'), 'night-org_x');
});

test('waitForAnalysis gives up at the deadline', async () => {
  let now = 0;
  const fake = fakeFetch(...Array.from({ length: 5 }, (): [number, unknown] => [200, { tasks: [] }]));
  const sonar = client(fake, { now: () => now, sleep: async (ms) => void (now += ms) });
  await assert.rejects(sonar.waitForAnalysis('k', { pullRequest: '1', timeoutMs: 20, intervalMs: 10 }), /no finished analysis/);
  assert.equal(fake.calls.length, 3);
});

test('scannerCommand builds a pull request analysis without the token', () => {
  const { command, args } = scannerCommand({
    projectKey: 'night-org_x',
    organization: 'night-org',
    pullRequest: { key: '12', branch: 'timebomb/o_x/cert', base: 'main' },
  });
  assert.equal(command, 'sonar-scanner');
  assert.deepEqual(args, [
    '-Dsonar.projectKey=night-org_x',
    '-Dsonar.organization=night-org',
    '-Dsonar.host.url=https://sonarcloud.io',
    '-Dsonar.pullrequest.key=12',
    '-Dsonar.pullrequest.branch=timebomb/o_x/cert',
    '-Dsonar.pullrequest.base=main',
    '-Dsonar.sources=.',
    '-Dsonar.tests=.',
    `-Dsonar.exclusions=${[...NOT_SCANNED, ...TEST_GLOBS].join(',')}`,
    `-Dsonar.test.inclusions=${TEST_GLOBS.join(',')}`,
    `-Dsonar.test.exclusions=${NOT_SCANNED.join(',')}`,
    '-Dsonar.javascript.node.maxspace=512',
    `-Dsonar.nodejs.executable=${process.execPath}`,
    '-Dsonar.scm.disabled=true',
  ]);
});

test('tests are classified apart from source, with the group\'s own test files and the coverage report', () => {
  const { args } = scannerCommand({
    projectKey: 'k',
    organization: 'o',
    inclusions: ['src/cron.js', 'spec/cron.js'],
    testFiles: ['spec/cron.js'],
    coverage: { property: 'sonar.javascript.lcov.reportPaths', path: '/w/x.coverage/lcov.info' },
  });
  const value = (name: string) => args.find((a) => a.startsWith(`-D${name}=`))?.slice(name.length + 3);
  assert.equal(value('sonar.inclusions'), 'src/cron.js,spec/cron.js');
  assert.equal(value('sonar.test.inclusions'), [...TEST_GLOBS, 'spec/cron.js'].join(','));
  assert.ok(value('sonar.exclusions')?.split(',').includes('spec/cron.js'));
  assert.ok(!value('sonar.exclusions')?.split(',').includes('src/cron.js'));
  for (const dir of ['node_modules', '.venv', 'dist', 'build', 'coverage']) assert.ok(value('sonar.exclusions')?.includes(`**/${dir}/**`));
  assert.equal(value('sonar.javascript.lcov.reportPaths'), '/w/x.coverage/lcov.info');
  assert.ok(TEST_GLOBS.includes('**/test_*.py') && TEST_GLOBS.includes('**/__tests__/**'));
});

test('the bridge heap comes from free memory, at most 768 MB; a bridge that did not start is recognised', () => {
  const MB = 2 ** 20;
  assert.deepEqual([scannerMaxSpace(4096 * MB), scannerMaxSpace(1000 * MB), scannerMaxSpace(300 * MB)], [768, 552, 256]);
  const args = scannerCommand({ projectKey: 'k', organization: 'o', maxSpaceMb: 600 }).args;
  assert.ok(args.includes('-Dsonar.javascript.node.maxspace=600'));
  assert.ok(isBridgeFailure('ERROR Failed to start the bridge server (300s timeout)'));
  assert.ok(!isBridgeFailure('ERROR Not authorized'));
});

test('sonarConfigFromEnv needs the token and organization', () => {
  assert.deepEqual(sonarConfigFromEnv({ SONAR_TOKEN: 't', SONAR_ORG: 'o' }), { token: 't', organization: 'o' });
  assert.throws(() => sonarConfigFromEnv({ SONAR_TOKEN: 't' }), /SONAR_ORG/);
});
