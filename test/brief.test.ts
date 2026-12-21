import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BRIEF_LENGTH, brief, withDetail } from '../src/brief.ts';

const SONAR_TRACE = [
  'the gate could not finish: sonar-scanner failed (exit 1): at org.sonar.scanner.bootstrap.ScannerMain.main(ScannerMain.java:64)',
  '[INFO] Sensor JavaScript/TypeScript analysis [javascript]',
  'at org.sonar.plugins.javascript.bridge.BridgeServerImpl.startServer(BridgeServerImpl.java:180)',
  'Caused by: org.sonar.plugins.javascript.nodejs.NodeCommandException: Failed to start the bridge server (300s timeout)',
  'at org.sonar.plugins.javascript.nodejs.NodeCommand.start(NodeCommand.java:77)',
  '... 25 more',
].join(' | ');

const oneShortLine = (text: string) => assert.ok(text.length <= BRIEF_LENGTH && !text.includes('\n'), text);

test('a Java stack trace: what was being done and the root "Caused by:" message, no frames', () => {
  const short = brief(SONAR_TRACE);
  assert.equal(short, 'the gate could not finish: sonar-scanner failed (exit 1): NodeCommandException: Failed to start the bridge server (300s timeout)');
  oneShortLine(short);
  assert.equal(brief(short), short, 'the short form of a short form is itself');
});

test('without a cause, the first [ERROR] line', () => {
  const log = 'sonar-scanner failed (exit 2)\n[INFO] Scanner configuration file: none\n[ERROR] Error during SonarScanner execution\n[ERROR] Not authorized';
  assert.equal(brief(log), 'sonar-scanner failed (exit 2): Error during SonarScanner execution');
});

test('npm: the error code and its first message line', () => {
  const log = 'install failed: npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree\nnpm error\nnpm error While resolving: a@1.0.0\nnpm error A complete log of this run can be found in: /x.log';
  assert.equal(brief(log), 'install failed: npm error code ERESOLVE: ERESOLVE unable to resolve dependency tree');
  assert.equal(brief('npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/nope'), 'npm error code E404: 404 Not Found - GET https://registry.npmjs.org/nope');
});

test('Python: the last exception line of the traceback', () => {
  const log = 'suite failed: Traceback (most recent call last):\n  File "conftest.py", line 3, in <module>\n    import foo\nModuleNotFoundError: No module named \'foo\'';
  assert.equal(brief(log), "suite failed: ModuleNotFoundError: No module named 'foo'");
});

test('a long plain text is cut to one line of 160 characters; a short one is kept as it is', () => {
  const short = brief(`b policy date-bump: ${'x'.repeat(300)}\nsecond line`);
  oneShortLine(short);
  assert.equal(short.length, BRIEF_LENGTH);
  assert.ok(short.endsWith('…'));
  assert.equal(brief('Tirion changed no file: it found nothing to do'), 'Tirion changed no file: it found nothing to do');
  assert.equal(brief(''), '');
});

test('withDetail keeps the full text only when the short form leaves something out', () => {
  assert.deepEqual(withDetail('a short reason'), { reason: 'a short reason' });
  assert.deepEqual(withDetail(SONAR_TRACE), { reason: brief(SONAR_TRACE), detail: SONAR_TRACE });
});
