// A full disk (ENOSPC) never crashes the crew: a write of the run log, the events or the ledger that hits it frees
// space once (the handler src/disk.ts registers), tries again, and when the disk is still full says so on stderr
// and goes on without that write.

let freeSpace: (() => void) | undefined;
/** True once space was freed for the current full-disk episode: one try per episode, not one per write. */
let triedThisEpisode = false;

/** Register what frees space when a write finds the disk full (undefined: nothing to free). */
export function onDiskFull(handler: (() => void) | undefined): void {
  freeSpace = handler;
  triedThisEpisode = false;
}

export const isDiskFull = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC';

/** Run `write`; on ENOSPC free space once and try again; other errors are thrown as they are. */
export function surviveDiskFull(what: string, write: () => void): void {
  try {
    write();
    triedThisEpisode = false;
    return;
  } catch (error) {
    if (!isDiskFull(error)) throw error;
  }
  if (!triedThisEpisode) {
    triedThisEpisode = true;
    freeSpace?.();
  }
  try {
    write();
    triedThisEpisode = false;
  } catch (error) {
    if (!isDiskFull(error)) throw error;
    process.stderr.write(`cannot write ${what}: no space left on device; going on without it\n`);
  }
}
