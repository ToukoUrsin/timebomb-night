import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRepo, type CrewDeps } from '../src/crew.ts';
import { Disk, minFreeMb, NoDiskSpaceError } from '../src/disk.ts';
import { onDiskFull, surviveDiskFull } from '../src/disk-full.ts';
import { Ledger, safeName } from '../src/ledger.ts';
import { createRunLog } from '../src/log.ts';
import { collectReport, readEvents } from '../src/report.ts';
import { watch } from '../src/watchman.ts';
import { JOB, fakeTools } from './fixtures/fake-crew.ts';

function setup(freeMbs: number[]) {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-disk-'));
  const ledger = new Ledger({ dir: join(dir, 'state') });
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  const commands: string[] = [];
  const free = () => (freeMbs.length > 1 ? freeMbs.shift()! : freeMbs[0]);
  const disk = new Disk({ dataDir: dir, workDir: join(dir, 'work'), ledger, log, env: {}, free, runSync: (c, a) => void commands.push([c, ...a].join(' ')) });
  return { dir, ledger, log, disk, commands };
}

function workFolders(dir: string, repo: string): string[] {
  const folders = [join(dir, 'work', safeName(repo)), join(dir, 'work', 'fixes', safeName(repo), 't1'), join(dir, 'work', 'venvs', safeName(repo))];
  for (const folder of folders) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'big'), Buffer.alloc(1024 * 1024));
  }
  return folders;
}

const humanLog = (log: { humanPath: string }) => readFileSync(log.humanPath, 'utf8');

test('MIN_FREE_MB is 900 unless set to a positive number', () => {
  assert.equal(minFreeMb({}), 900);
  assert.equal(minFreeMb({ MIN_FREE_MB: '2000' }), 2000);
  assert.equal(minFreeMb({ MIN_FREE_MB: 'x' }), 900);
});

test('release removes a repo\'s clone, fix worktrees and virtual environment, logging the MB freed', () => {
  const { dir, disk, log } = setup([5000]);
  const folders = workFolders(dir, 'acme/pki.js');
  assert.equal(disk.release('acme/pki.js'), 3);
  assert.ok(folders.every((folder) => !existsSync(folder)));
  assert.match(humanLog(log), /crew acme\/pki\.js: work folder removed \(3 MB freed\)/);
  assert.equal(disk.release('acme/pki.js'), 0, 'nothing left: nothing logged');
  assert.equal(humanLog(log).match(/work folder removed/g)?.length, 1);
});

test('under MIN_FREE_MB the keeper frees finished repos\' folders and the caches; still short, it throws once', () => {
  const { dir, ledger, disk, log, commands } = setup([500, 500, 500, 1500]);
  ledger.saveJob('acme/done', { status: 'done', step: 7 });
  ledger.saveJob('acme/running', { status: 'running', step: 2 });
  const done = workFolders(dir, 'acme/done');
  const running = workFolders(dir, 'acme/running');
  disk.ensureSpace();
  assert.ok(done.every((folder) => !existsSync(folder)), "a finished repo's folders go");
  assert.ok(running.every((folder) => existsSync(folder)), "a running repo's folders stay");
  assert.deepEqual(commands, ['npm cache clean --force', 'python3 -m pip cache purge']);
  assert.match(humanLog(log), /system low disk space \(500 MB free, MIN_FREE_MB is 900\): freed 1000 MB, 3 MB from finished repos' work folders, 997 MB from the npm and pip caches/);
  assert.equal(disk.takeShortage(), false);

  const full = setup([100]);
  assert.throws(() => full.disk.ensureSpace(), NoDiskSpaceError);
  assert.deepEqual([full.disk.takeShortage(), full.disk.takeShortage()], [true, false]);
});

test('a write that finds the disk full frees space once, tries again, and otherwise goes on with a line on stderr', (t) => {
  const stderr: string[] = [];
  t.mock.method(process.stderr, 'write', (text: string) => stderr.push(text));
  let freed = 0;
  onDiskFull(() => freed++);
  t.after(() => onDiskFull(undefined));
  const full = () => {
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  surviveDiskFull('runs/events.jsonl', full);
  surviveDiskFull('state/ledger.json', full);
  assert.equal(freed, 1, 'one try per full-disk episode');
  assert.deepEqual(stderr, [
    'cannot write runs/events.jsonl: no space left on device; going on without it\n',
    'cannot write state/ledger.json: no space left on device; going on without it\n',
  ]);
  let tries = 0;
  surviveDiskFull('x', () => {
    if (tries++ === 0) full();
  });
  assert.deepEqual([tries, freed], [2, 1], 'still the same episode: retried without freeing again');
  surviveDiskFull('x', full);
  assert.equal(freed, 2, 'a write that succeeded ended the episode');
  assert.throws(() => surviveDiskFull('x', () => { throw new Error('EACCES'); }), /EACCES/);
});

test('a repo that stops on a full disk is "skipped: no disk space", never crashes, and resumes on the next run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-disk-'));
  let short = false;
  const released: string[] = [];
  const tools = fakeTools(join(dir, 'calls.txt'));
  const deps: CrewDeps = {
    ledger: new Ledger({ dir: join(dir, 'state') }),
    log: createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' }),
    tools: {
      ...tools,
      traveller: async () => {
        short = true;
        throw new NoDiskSpaceError('no disk space: 100 MB free, MIN_FREE_MB is 900');
      },
    },
    disk: { release: (repo) => (released.push(repo), 0), takeShortage: () => [short, (short = false)][0], freeUp: () => undefined },
    now: () => new Date('2026-12-20T23:00:00Z'),
  };
  assert.equal(await runRepo(JOB, deps), 'no-disk');
  assert.deepEqual([deps.ledger.job(JOB.repo)?.status, deps.ledger.job(JOB.repo)?.detail], ['skipped', { reason: 'no disk space' }]);
  assert.match(humanLog(deps.log), /crew acme\/pki\.js: skipped: no disk space/);
  assert.deepEqual(collectReport(deps.ledger, readEvents(deps.log.eventsPath)).repos.failed, []);
  deps.tools.traveller = tools.traveller;
  assert.equal(await runRepo(JOB, deps), 'done', 'not finished: it runs again');
});

test('the watchman does not count the first crash on a full disk: it frees space and restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tbn-disk-'));
  const log = createRunLog({ dir: join(dir, 'runs'), nightDate: '2026-12-20' });
  const why: string[] = [];
  const disk = { isFull: () => true, freeUp: (reason: string) => void why.push(reason) };
  const args = ['--no-warnings', join(import.meta.dirname, 'fixtures', 'watch-child.ts'), join(dir, 'starts'), 'crash'];
  const options = { command: process.execPath, args, until: new Date(Date.now() + 4000), kills: 0, log, stateDir: join(dir, 'state'), quiet: true, maxCrashes: 2, disk };
  assert.deepEqual(await watch(options), { kills: 0, crashes: 3, exitCode: 3 });
  assert.equal(readFileSync(join(dir, 'starts'), 'utf8').length, 4, 'one more start than a disk with room');
  assert.deepEqual(why, ['the crew crashed while the disk was full']);
  assert.match(humanLog(log), /system the crew crashed on a full disk; space freed, this crash is not counted/);
});
