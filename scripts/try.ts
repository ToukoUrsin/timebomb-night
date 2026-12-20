// npm run try: a short night on examples/bomb-repo, kept in .try/. Stop it at any moment (Ctrl+C or kill -9) and run
// it again: the night picks up from its last saved step. `npm run try -- --fresh` starts over; other arguments go to
// the night (for example `-- --chaos 2`). Without OMEGA_BASE_URL the agents talk to a local fake model. The example is
// a Node suite, so it moves its Date with the Node date offset; libfaketime is needed only with CLOCK_MODE=faketime.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { main } from '../src/cli.ts';
import { DEFAULT_FAKETIME_LIB, clockMode } from '../src/clock.ts';
import { isNodeSuite } from '../src/detect.ts';
import { FAKE_MODEL, startFakeModel, type FakeModel } from '../src/fake-model.ts';

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const TRY_DIR = join(APP_DIR, '.try');
const UPSTREAM = join(TRY_DIR, 'upstream');
const NIGHT_MINUTES = 10;
const SUITE = { language: 'javascript', install: '', test: 'node --test --test-concurrency=1 --test-reporter=tap', format: 'tap' } as const;
const PLUG = 'try: press Ctrl+C or kill -9 this process at any time, then run npm run try again: it carries on from its last saved step';

/** git from a fixed system directory rather than whatever PATH resolves first. */
const GIT_DIRS = ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'];

function gitBinary(): string {
  const git = GIT_DIRS.map((dir) => join(dir, 'git')).find((path) => existsSync(path));
  if (!git) throw new Error(`try: git not found in ${GIT_DIRS.join(', ')}`);
  return git;
}

/** The example repo as a git repository the crew can clone. */
function upstream(): void {
  if (existsSync(UPSTREAM)) return;
  cpSync(join(APP_DIR, 'examples', 'bomb-repo'), UPSTREAM, { recursive: true });
  const bin = gitBinary();
  const git = (...args: string[]) => execFileSync(bin, ['-c', 'user.name=Time Bomb Night', '-c', 'user.email=night@localhost', ...args], { cwd: UPSTREAM, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'bomb repo');
}

function fleet(): string {
  const path = join(TRY_DIR, 'fleet.json');
  const entry = { repo: 'example/bomb-repo', cloneUrl: pathToFileURL(UPSTREAM).href, ...SUITE };
  writeFileSync(path, JSON.stringify([entry], null, 2));
  return path;
}

/** The night's deadline, kept so a run after a stop continues the same night. */
function until(): string {
  const path = join(TRY_DIR, 'until.txt');
  if (!existsSync(path)) writeFileSync(path, new Date(Date.now() + NIGHT_MINUTES * 60_000).toISOString());
  return readFileSync(path, 'utf8').trim();
}

async function model(): Promise<FakeModel | undefined> {
  if (process.env.OMEGA_BASE_URL) return undefined;
  const fake = await startFakeModel();
  Object.assign(process.env, { OMEGA_BASE_URL: fake.url, OMEGA_MODEL: FAKE_MODEL, OMEGA_API_KEY: '' });
  console.log(`try: no OMEGA_BASE_URL, the agents talk to a local fake model at ${fake.url}`);
  return fake;
}

/** libfaketime is checked only when the example suite's clock mode needs it (CLOCK_MODE=faketime). */
function faketimeMissing(): boolean {
  if (clockMode(isNodeSuite(SUITE), process.env) !== 'faketime') return false;
  const lib = process.env.FAKETIME_LIB || DEFAULT_FAKETIME_LIB;
  if (existsSync(lib)) return false;
  console.log(`try: libfaketime not found at ${lib}: install it (apt install faketime) or set FAKETIME_LIB`);
  return true;
}

async function tryNight(args: string[]): Promise<number> {
  console.log(PLUG);
  if (faketimeMissing()) return 1;
  if (args.includes('--fresh')) rmSync(TRY_DIR, { recursive: true, force: true });
  mkdirSync(TRY_DIR, { recursive: true });
  upstream();
  const fake = await model();
  // Child processes of the watchman (--chaos) read DATA_DIR, ECHO_LOG and the model variables from the environment.
  // ECHO_LOG=1: every line of the night's log is printed here too, as it is written.
  Object.assign(process.env, { DATA_DIR: TRY_DIR, ECHO_LOG: '1' });
  const ctx = { root: TRY_DIR, env: process.env, out: (line: string) => console.log(line) };
  try {
    const night = await main(['night', '--fleet', fleet(), '--until', until(), ...args.filter((a) => a !== '--fresh')], ctx);
    const check = await main(['replay-check'], ctx);
    console.log(`try: the night's log and report are in ${join(TRY_DIR, 'runs')}`);
    return night || check;
  } finally {
    await fake?.close();
  }
}

// The night may leave work cut off at the deadline (it resumes next time), so exit explicitly.
process.exit(await tryNight(process.argv.slice(2)));
