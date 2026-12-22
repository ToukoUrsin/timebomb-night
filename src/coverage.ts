// Coverage for the SonarQube analysis of a fix that changes source files: the suite once more at today under a
// coverage tool, and the report the scanner reads (sonar.*.reportPaths), so the new lines count as covered.
import { join } from 'node:path';
import type { SuiteSpec } from './clock.ts';
import { shellQuote } from './detect.ts';

/** A coverage report and the scanner property that reads it. */
export interface CoverageReport {
  property: 'sonar.javascript.lcov.reportPaths' | 'sonar.python.coverage.reportPaths';
  path: string;
}

/** The suite's command under a coverage tool and the report it leaves. */
export interface CoverageRun {
  command: string;
  report: CoverageReport;
}

/** The Python and its arguments in a pytest command ("venv/bin/python -m pytest ..."). */
const PYTEST = /(\S+) -m pytest\b/;
/** An npm script call whose own flags need "--" before the runner's. */
const NEEDS_SEPARATOR = (command: string) => /(^|\s)npm\s/.test(command) && !/\s--(\s|$)/.test(command);

const lcov = (dir: string): CoverageReport => ({ property: 'sonar.javascript.lcov.reportPaths', path: join(dir, 'lcov.info') });

/** The runner's own flags after the command (jest and vitest instrument the code they load themselves). */
function withFlags(command: string, flags: string[]): string {
  return [command, ...(NEEDS_SEPARATOR(command) ? ['--'] : []), ...flags].join(' ');
}

/** coverage.py around pytest (installed into the suite's Python first), then its XML report, even when a test failed. */
function pythonRun(command: string, dir: string): CoverageRun | undefined {
  const python = PYTEST.exec(command)?.[1];
  if (!python) return undefined;
  const data = shellQuote(join(dir, '.coverage'));
  const xml = join(dir, 'coverage.xml');
  const covered = command.replace(PYTEST, `$1 -m coverage run --data-file=${data} -m pytest`);
  return {
    command: `mkdir -p ${shellQuote(dir)} && ${python} -m pip install --quiet coverage && ${covered}; ${python} -m coverage xml --data-file=${data} -o ${shellQuote(xml)}`,
    report: { property: 'sonar.python.coverage.reportPaths', path: xml },
  };
}

/**
 * The suite's command with coverage written to `dir`: jest's and vitest's own lcov coverage, coverage.py for pytest,
 * c8 around any other Node suite. Undefined when no coverage tool fits the command.
 */
export function coverageRun(spec: Pick<SuiteSpec, 'command' | 'format'>, dir: string): CoverageRun | undefined {
  const { command, format } = spec;
  const quoted = shellQuote(dir);
  if (format === 'junit' || PYTEST.test(command)) return pythonRun(command, dir);
  if (format === 'jest') return { command: withFlags(command, ['--coverage', '--coverageReporters=lcov', `--coverageDirectory=${quoted}`]), report: lcov(dir) };
  if (format === 'vitest') return { command: withFlags(command, ['--coverage.enabled=true', '--coverage.reporter=lcov', `--coverage.reportsDirectory=${quoted}`]), report: lcov(dir) };
  const c8 = ['npx --yes c8@10 --reporter=lcov', `--report-dir=${quoted}`, `--temp-directory=${shellQuote(join(dir, 'tmp'))}`];
  return { command: `${c8.join(' ')} sh -c ${shellQuote(command)}`, report: lcov(dir) };
}
