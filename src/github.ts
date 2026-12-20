// Fork, push, pull request and squash merge through the gh CLI (GITHUB_TOKEN). Every side effect is
// keyed in the ledger and checked before it runs, and pull requests only ever target OUR fork.
import type { Ledger } from './ledger.ts';
import { runProcess, type ProcessRunner } from './process.ts';

export type KeyStore = Pick<Ledger, 'has' | 'get' | 'mark'>;

export interface GitHubOptions {
  ledger: KeyStore;
  run?: ProcessRunner;
  /** Fork into this organization instead of the authenticated user's account. */
  org?: string;
}

export interface PullRequest {
  number: number;
  url: string;
}

export class GitHubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubError';
  }
}

const REPO = /^[\w.-]+\/[\w.-]+$/;

function splitRepo(repo: string): [owner: string, name: string] {
  if (!REPO.test(repo)) throw new GitHubError(`not an owner/name repository: ${repo}`);
  const [owner, name] = repo.split('/');
  return [owner, name];
}

export class GitHub {
  readonly #ledger: KeyStore;
  readonly #run: ProcessRunner;
  readonly #org?: string;
  #owner?: string;

  constructor(options: GitHubOptions) {
    this.#ledger = options.ledger;
    this.#run = options.run ?? runProcess;
    this.#org = options.org;
  }

  /** The account that owns our forks. */
  async owner(): Promise<string> {
    this.#owner ??= this.#org ?? (await this.#gh(['api', 'user', '--jq', '.login'])).trim();
    return this.#owner;
  }

  async ensureFork(upstream: string): Promise<string> {
    const key = `fork:${upstream}`;
    if (this.#ledger.has(key)) return this.#ledger.get(key) as string;
    const [upstreamOwner, name] = splitRepo(upstream);
    const owner = await this.owner();
    if (upstreamOwner === owner) throw new GitHubError(`${upstream} is not an upstream repository: we own it`);
    await this.#gh(['repo', 'fork', upstream, '--clone=false', ...(this.#org ? ['--org', this.#org] : [])]);
    const fork = `${owner}/${name}`;
    this.#ledger.mark(`ours:${fork}`, upstream);
    this.#ledger.mark(key, fork);
    return fork;
  }

  /**
   * Force-push HEAD of `cwd` to `branch` on our fork; skipped when that commit is already pushed.
   * git authenticates through gh (`gh auth setup-git`).
   */
  async pushBranch(cwd: string, forkRepo: string, branch: string): Promise<string> {
    await this.#assertOurFork(forkRepo);
    const sha = (await this.#git(cwd, ['rev-parse', 'HEAD'])).trim();
    const key = `push:${forkRepo}:${branch}`;
    if (this.#ledger.get(key) === sha) return sha;
    await this.#git(cwd, ['push', '--force', `https://github.com/${forkRepo}.git`, `HEAD:refs/heads/${branch}`]);
    this.#ledger.mark(key, sha);
    return sha;
  }

  /** Open a pull request inside our fork, or return the one already recorded or open for `head`. */
  async ensurePullRequest(forkRepo: string, head: string, base: string, title: string, body: string): Promise<PullRequest> {
    await this.#assertOurFork(forkRepo);
    const key = `pr:${forkRepo}:${head}`;
    if (this.#ledger.has(key)) return this.#ledger.get(key) as PullRequest;
    const pr = (await this.#openPullRequest(forkRepo, head)) ?? (await this.#createPullRequest(forkRepo, head, base, title, body));
    this.#ledger.mark(key, pr);
    return pr;
  }

  /** Replace the body of a pull request of our fork; skipped when that body is already recorded. */
  async updatePullRequestBody(forkRepo: string, number: number, body: string): Promise<void> {
    await this.#assertOurFork(forkRepo);
    const key = `pr-body:${forkRepo}#${number}`;
    if (this.#ledger.get(key) === body) return;
    await this.#gh(['pr', 'edit', String(number), '--repo', forkRepo, '--body', body]);
    this.#ledger.mark(key, body);
  }

  /** Squash-merge a pull request of our fork; returns false when it was already merged. */
  async mergePullRequest(forkRepo: string, number: number): Promise<boolean> {
    await this.#assertOurFork(forkRepo);
    const key = `merge:${forkRepo}#${number}`;
    if (this.#ledger.has(key)) return false;
    const view = JSON.parse(await this.#gh(['pr', 'view', String(number), '--repo', forkRepo, '--json', 'state'])) as { state: string };
    const mergeNow = view.state !== 'MERGED';
    if (mergeNow) await this.#gh(['pr', 'merge', String(number), '--repo', forkRepo, '--squash']);
    this.#ledger.mark(key, true);
    return mergeNow;
  }

  /** The only guard between the crew and an upstream repository: the repo must be a fork we made. */
  async #assertOurFork(repo: string): Promise<void> {
    const [owner] = splitRepo(repo);
    if (owner !== (await this.owner()) || !this.#ledger.has(`ours:${repo}`)) {
      throw new GitHubError(`refusing to touch ${repo}: it is not our fork`);
    }
  }

  async #openPullRequest(forkRepo: string, head: string): Promise<PullRequest | undefined> {
    const list = await this.#gh(['pr', 'list', '--repo', forkRepo, '--head', head, '--state', 'open', '--json', 'number,url']);
    return (JSON.parse(list) as PullRequest[])[0];
  }

  async #createPullRequest(forkRepo: string, head: string, base: string, title: string, body: string): Promise<PullRequest> {
    const out = await this.#gh(['pr', 'create', '--repo', forkRepo, '--head', head, '--base', base, '--title', title, '--body', body]);
    const url = out.trim().split('\n').at(-1) ?? '';
    const number = Number(/\/pull\/(\d+)$/.exec(url)?.[1]);
    if (!Number.isInteger(number)) throw new GitHubError(`gh pr create printed no pull request URL: ${out}`);
    return { number, url };
  }

  #gh(args: string[]): Promise<string> {
    return this.#exec('gh', args);
  }

  #git(cwd: string, args: string[]): Promise<string> {
    return this.#exec('git', args, cwd);
  }

  async #exec(command: string, args: string[], cwd?: string): Promise<string> {
    const result = await this.#run({ command, args, cwd, keepSecrets: true });
    if (result.exitCode !== 0) throw new GitHubError(`${command} ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim()}`);
    return result.stdout;
  }
}
