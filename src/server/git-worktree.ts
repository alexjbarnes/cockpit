// git, run in a person's repository to give an agent a checkout of its own.
// An issue's worktree and a job run's differ in how long they last and in what
// becomes of the work in them. What they have in common is here.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { userEnv } from "./child-env";
import { getCockpitDir } from "./paths";

/** Long enough for a fetch over a slow link; a hung git must not hold a slot for ever. */
const GIT_TIMEOUT_MS = 120_000;

/** The folder every worktree cockpit makes is in. */
export function worktreesRoot(): string {
  return join(getCockpitDir(), "worktrees");
}

/** Whether `target` is `folder` or somewhere inside it. */
export function isWithin(folder: string, target: string): boolean {
  return target === folder || target.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/** Whether `target`, there or not, is in the folder cockpit keeps worktrees in,
 *  by that folder's name or, when a link leads to it, by where it really is. */
export function isCockpitWorktree(target: string): boolean {
  const at = resolve(target);
  const holds = (root: string) => at !== root && isWithin(root, at);
  const root = worktreesRoot();
  return holds(root) || (existsSync(root) && holds(realpathSync(root)));
}

export interface Checkout {
  /** Where its .git entry is. */
  root: string;
  /** The git dir that entry names. */
  gitDir: string;
  /** Whether that entry is a file, as a linked worktree's or a submodule's is,
   *  rather than the git dir itself. */
  linked: boolean;
}

/** The checkout a directory belongs to, going by its nearest .git entry. */
export function checkoutOf(dir: string): Checkout | null {
  let at = resolve(dir);
  for (;;) {
    const entry = join(at, ".git");
    if (existsSync(entry)) {
      try {
        if (statSync(entry).isFile()) {
          const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(entry, "utf-8"));
          if (match) return { root: at, gitDir: resolve(at, match[1].trim()), linked: true };
        } else {
          return { root: at, gitDir: entry, linked: false };
        }
      } catch {
        // A .git entry that cannot be read says nothing about the checkout.
      }
      return null;
    }
    const parent = dirname(at);
    if (parent === at) return null;
    at = parent;
  }
}

/**
 * The repository's main checkout, for a linked worktree of it. Only when the
 * repository has the worktree down at the place it is, as git leaves the two:
 * a .git file can name any repository it likes.
 */
export function mainCheckoutOf({ root, gitDir }: Checkout): string | null {
  const main = /^(.+)[/\\]\.git[/\\]worktrees[/\\][^/\\]+$/.exec(gitDir)?.[1];
  if (!main) return null;
  try {
    const back = resolve(gitDir, readFileSync(join(gitDir, "gitdir"), "utf-8").trim());
    return realpathSync(back) === realpathSync(join(root, ".git")) ? main : null;
  } catch {
    return null;
  }
}

/** The end of what git said, less the advice it closes every remote error with,
 *  which would crowd out the line that says what went wrong. */
function reason(said: string): string {
  const lines = said
    .split("\n")
    .filter((line) => line.trim() && !/^(Please make sure you have the correct|and the repository exists)/.test(line));
  return lines.slice(-3).join(" ");
}

/** What git printed, untouched. Rejects with git's own words, and its exit code as `code`. */
export function gitOutput(dir: string, args: string[], input?: string): Promise<string> {
  return new Promise((done, reject) => {
    const child = execFile(
      "git",
      ["-C", dir, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        // A checkout runs the repository's own hooks, which are the user's
        // programs and not the server's. Nobody is there to be asked for a
        // password, so a remote that wants one is an error and not a wait.
        env: { ...userEnv(), GIT_TERMINAL_PROMPT: "0" } as unknown as NodeJS.ProcessEnv,
      },
      (err, stdout, stderr) => {
        if (!err) return done(stdout);
        const said = err.killed ? `git ${args[0]} was stopped after ${GIT_TIMEOUT_MS / 60_000} minutes` : stderr || err.message;
        reject(Object.assign(new Error(reason(said)), { code: err.code }));
      },
    );
    if (input === undefined) return;
    // git may end without reading it all, and says why itself.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

export function git(dir: string, args: string[]): Promise<string> {
  return gitOutput(dir, args).then((out) => out.trim());
}

/** Whether a git command succeeds, for the questions git answers by exit code. */
export function gitOk(dir: string, args: string[]): Promise<boolean> {
  return git(dir, args).then(
    () => true,
    () => false,
  );
}

/**
 * One git command tree at a time per repository. Two `worktree add`s racing in
 * one repository can each find the other's lock and fail. Kept on globalThis
 * because the server and the route handlers are built separately, and each has
 * its own copy of this file.
 */
const QUEUES_KEY = "__cockpit_git_queues__";
function queues(): Map<string, Promise<unknown>> {
  const g = globalThis as Record<string, unknown>;
  if (!g[QUEUES_KEY]) g[QUEUES_KEY] = new Map<string, Promise<unknown>>();
  return g[QUEUES_KEY] as Map<string, Promise<unknown>>;
}

export function inTurn<T>(repo: string, task: () => Promise<T>): Promise<T> {
  const waiting = queues();
  const next = (waiting.get(repo) ?? Promise.resolve()).then(task, task);
  waiting.set(
    repo,
    next.catch(() => {}),
  );
  return next;
}

/**
 * What a new branch starts from, as the repository has it now: the base branch
 * as the remote has it, else the local branch of that name; and with none
 * named, whatever the remote calls its default, or failing that the commit the
 * repository is on.
 */
export async function baseRef(repo: string, baseBranch: string | undefined): Promise<string> {
  const exists = (ref: string) => gitOk(repo, ["rev-parse", "--verify", "--quiet", ref]);
  if (baseBranch) {
    if (await exists(`refs/remotes/origin/${baseBranch}`)) return `origin/${baseBranch}`;
    if (await exists(`refs/heads/${baseBranch}`)) return baseBranch;
    throw new Error(`The base branch "${baseBranch}" does not exist in ${repo}`);
  }
  if (await hasOrigin(repo)) {
    const head = await git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "");
    if (head) return head;
    // A clone that never had its remote HEAD set: the branch the remote
    // actually has beats whatever this checkout happens to be on.
    for (const candidate of ["main", "master"]) {
      if (await exists(`refs/remotes/origin/${candidate}`)) return `origin/${candidate}`;
    }
  }
  return "HEAD";
}

function hasOrigin(repo: string): Promise<boolean> {
  return gitOk(repo, ["remote", "get-url", "origin"]);
}

/** The same, once the remote has been asked. One that cannot be fetched is an
 *  error: starting from an old copy of the base would go unnoticed. */
export async function resolveBase(repo: string, baseBranch: string | undefined): Promise<string> {
  if (await hasOrigin(repo)) {
    await git(repo, ["fetch", "origin", ...(baseBranch ? [baseBranch] : [])]).catch((err: Error) => {
      throw new Error(`Could not fetch ${baseBranch ? `"${baseBranch}" from origin` : "origin"} in ${repo}: ${err.message}`);
    });
  }
  return baseRef(repo, baseBranch);
}
