// A git worktree for one run of a scheduled job. The folder a job names is
// usually one somebody works in, with changes half made. A run given a
// worktree neither sees those nor touches them, and two jobs on one repository
// do not meet.
//
// Every run has a new one, a retry included, so none starts on what another
// left. It is taken away when the run ends, unless something in it is nowhere
// else: then it stays, and the run says what it holds.

import { execFileSync } from "node:child_process";
import { constants, existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { cp, lstat, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { projectForCwd } from "@/lib/issue-display";
import type { WorktreeSupport } from "@/lib/run-worktree";
import type { JobRunWorktree, ScheduledJob, WorktreeLeft } from "@/types";
import { baseRef, git, gitOk, gitOutput, inTurn, isCockpitWorktree, isWithin, resolveBase, worktreesRoot } from "./git-worktree";
import { loadProjects } from "./issue-storage";

/** Succeeds in a folder that is part of a repository's current commit. A
 *  folder that is only inside one, or is ignored by it, has nothing there to
 *  make a worktree of. */
const COMMITTED = ["rev-parse", "--verify", "--quiet", "HEAD:./"];

/** The file Claude Code reads for worktrees of its own. */
const INCLUDE_FILE = ".worktreeinclude";

function refusal(folder: string, committed: boolean): string | null {
  if (!folder) return "A job needs a working directory in a git repository to run in a worktree of its own";
  if (!existsSync(folder)) return `The working directory ${folder} does not exist`;
  if (!committed) return `${folder} is not in a git repository, or nothing in it is committed, so its runs cannot have a worktree`;
  return null;
}

/** Why runs in `folder` cannot have a worktree, or null when they can. */
export function worktreeRefusal(folder: string): string | null {
  let committed = false;
  try {
    if (folder) execFileSync("git", ["-C", folder, ...COMMITTED], { stdio: "ignore", timeout: 5000 });
    committed = true;
  } catch {}
  return refusal(folder, committed);
}

/** Where a job's folder is in its repository. */
interface Place {
  /** The top of the checkout the folder is in. */
  root: string;
  /** The folder's path from there, "" at the top. */
  within: string;
  /** The repository's main checkout, which every worktree of it shares. */
  repo: string;
}

async function placeOf(folder: string): Promise<Place> {
  const refused = refusal(folder, !!folder && (await gitOk(folder, COMMITTED)));
  if (refused) throw new Error(refused);
  const [root, shared, prefix = ""] = (
    await gitOutput(folder, ["rev-parse", "--show-toplevel", "--git-common-dir", "--show-prefix"])
  ).split("\n");
  const gitDir = realpathSync(resolve(folder, shared));
  return { root, within: prefix.replace(/\/$/, ""), repo: basename(gitDir) === ".git" ? dirname(gitDir) : gitDir };
}

/** The base branch of the project whose repository this is, when one names it. */
function baseBranchFor(place: Place, folder: string): string | undefined {
  const here = loadProjects().filter((p) => {
    if (p.archived || !p.repoPath) return false;
    const repo = existsSync(p.repoPath) ? realpathSync(p.repoPath) : p.repoPath;
    return isWithin(place.root, repo) || isWithin(place.repo, repo);
  });
  return (projectForCwd(here, folder) ?? here[0])?.baseBranch;
}

/** Whether a job in `folder` can give its runs a worktree, for the job editor. */
export async function worktreeSupport(folder: string): Promise<WorktreeSupport> {
  let place: Place;
  try {
    place = await placeOf(folder);
  } catch (err) {
    return { available: false, problem: (err as Error).message };
  }
  try {
    return { available: true, base: await baseRef(place.root, baseBranchFor(place, folder)) };
  } catch (err) {
    return { available: true, problem: (err as Error).message };
  }
}

function slug(name: string): string {
  const words = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return words.replace(/^-/, "").slice(0, 40).replace(/-$/, "") || "job";
}

/**
 * The folder a run's worktree goes in: the job's own, or the next number while
 * an earlier run's work is still in that one. It is the same from run to run
 * because Claude Code files transcripts by folder, and would have a new one to
 * keep for every run. A job runs once at a time, so nothing else is choosing
 * between the same names. The dot tells it from an issue's, `<repo>-<KEY>`,
 * which is cleared away by its name.
 */
function freeFolder(place: Place, job: Pick<ScheduledJob, "id" | "name">): string {
  mkdirSync(worktreesRoot(), { recursive: true });
  const repo = basename(place.repo).replace(/[^A-Za-z0-9._-]+/g, "-");
  const folder = join(realpathSync(worktreesRoot()), `${repo}.${slug(job.name)}-${job.id.slice(0, 8)}`);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? folder : `${folder}-${n}`;
    if (!existsSync(candidate)) return candidate;
    try {
      // Takes only an empty one.
      rmdirSync(candidate);
      return candidate;
    } catch {}
  }
}

export interface PlannedWorktree {
  worktree: JobRunWorktree;
  /** The job's folder inside the worktree. */
  cwd: string;
  /** Make it. Rejects, with nothing left behind, when it cannot be made. */
  make: () => Promise<void>;
}

/** Settle where a run's worktree goes and what its branch is called. Making it
 *  is apart, so the run can be on record first. */
export async function planJobWorktree(job: Pick<ScheduledJob, "id" | "name" | "cwd">, runId: string): Promise<PlannedWorktree> {
  const place = await placeOf(job.cwd);
  const worktree: JobRunWorktree = {
    path: freeFolder(place, job),
    // Named after the run, since a branch it pushes outlives it, and the next
    // run would otherwise find that one in its way.
    branch: `job/${slug(job.name)}-${runId.slice(0, 8)}`,
    base: "",
    commit: "",
    folder: job.cwd,
    repo: place.repo,
  };
  const cwd = join(worktree.path, place.within);
  const make = async () => {
    try {
      await inTurn(place.repo, async () => {
        const base = await resolveBase(place.root, baseBranchFor(place, job.cwd));
        worktree.commit = await git(place.root, ["rev-parse", "--verify", `${base}^{commit}`]);
        worktree.base = base;
        // Started from the commit and not the base's name, or git has the new
        // branch follow the base, and a plain `git push` can go to it. Forced,
        // for a path git still has down as a worktree somebody deleted by hand,
        // and twice in case a session had locked that one.
        await git(place.root, ["worktree", "add", "--force", "--force", "-b", worktree.branch, worktree.path, worktree.commit]);
      });
      if (!existsSync(cwd)) throw new Error(`${place.within} is not in the repository at ${worktree.base}`);
      await copyIncluded(place.root, worktree.path);
    } catch (err) {
      await removeJobWorktree(worktree).catch(() => {});
      throw err;
    }
  };
  return { worktree, cwd, make };
}

/**
 * Bring in the files a fresh checkout lacks and the repository lists in its
 * .worktreeinclude, such as .env: .gitignore patterns, as Claude Code reads
 * them for worktrees of its own. Only what git ignores is copied, by the
 * worktree's rules and not the folder's, so a copy never counts as work left
 * there. A folder git ignores whole, such as node_modules, is searched only
 * when the list names it or something in it.
 */
async function copyIncluded(from: string, to: string): Promise<void> {
  const list = join(from, INCLUDE_FILE);
  if (!existsSync(list)) return;
  const untracked = async (excludes: string) =>
    entries(await gitOutput(from, ["ls-files", "--others", "--ignored", "--directory", "-z", excludes]));
  const listed = await untracked(`--exclude-from=${list}`);
  if (listed.length === 0) return;
  const hidden = await untracked("--exclude-standard");
  const ignored = new Set(await ignoredIn(to, [...listed, ...hidden]));
  const lines = readFileSync(list, "utf-8").split("\n");
  // Folders whose contents are skipped: ignored whole and not asked for, or
  // already copied whole. git lists a folder before what is in it.
  const skipped = hidden.filter(
    (entry) => entry.endsWith("/") && ignored.has(entry) && !listed.includes(entry) && !lines.some((line) => reaches(line, entry)),
  );
  for (const entry of listed) {
    if (!ignored.has(entry) || skipped.some((folder) => entry.startsWith(folder))) continue;
    await copyInto(join(from, entry), join(to, entry));
    if (entry.endsWith("/")) skipped.push(entry);
  }
}

/** Whether a line of the list asks for something inside `folder`: a path there,
 *  or a pattern whose fixed part leads to it. A bare `.env` does not. */
function reaches(line: string, folder: string): boolean {
  const pattern = line.trim().replace(/^\//, "");
  const anywhere = /^\*\*\/([^/*?[]+)\//.exec(pattern);
  if (anywhere) return folder.split("/").includes(anywhere[1]);
  if (pattern.startsWith(folder)) return true;
  const wildcard = pattern.search(/[*?[]/);
  return wildcard > 0 && pattern.includes("/") && folder.startsWith(pattern.slice(0, wildcard));
}

function entries(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

/** The paths git would ignore in `dir`, whether or not they are there. */
async function ignoredIn(dir: string, paths: string[]): Promise<string[]> {
  try {
    return entries(await gitOutput(dir, ["check-ignore", "-z", "--stdin"], { input: paths.map((p) => `${p}\0`).join("") }));
  } catch (err) {
    // How it says that none of them are.
    if ((err as { code?: unknown }).code === 1) return [];
    throw err;
  }
}

async function copyInto(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  // A link is made to where the original leads, which a relative one copied
  // as it stands would miss.
  if ((await lstat(from)).isSymbolicLink()) await symlink(await realpath(from), to);
  else await cp(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
}

/** The files changed or added in a checkout and not committed. Asked for in
 *  full, since a person's git settings can have untracked files left out. */
async function uncommitted(dir: string): Promise<string[]> {
  const out = entries(
    await gitOutput(dir, ["--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"]),
  );
  const files: string[] = [];
  for (let i = 0; i < out.length; i++) {
    files.push(out[i].slice(3));
    // A rename is followed by the name it had.
    if (/[RC]/.test(out[i].slice(0, 2))) i++;
  }
  return files;
}

/** How many commits on `tips`, or on the run's own branch, no remote has. */
async function unpushed(dir: string, worktree: JobRunWorktree, tips: string[]): Promise<number> {
  const branch = `refs/heads/${worktree.branch}`;
  const from = (await gitOk(dir, ["rev-parse", "--verify", "--quiet", branch])) ? [...tips, branch] : tips;
  if (from.length === 0) return 0;
  return Number(await git(dir, ["rev-list", "--count", ...from, "--not", worktree.commit, "--remotes", "--"]));
}

/** What a worktree has that nothing else does, or null once it is not there. */
export async function leftInWorktree(worktree: JobRunWorktree): Promise<WorktreeLeft | null> {
  if (!existsSync(join(worktree.path, ".git"))) return null;
  const files = await uncommitted(worktree.path);
  return { files: files.length, commits: await unpushed(worktree.path, worktree, ["HEAD"]) };
}

/** Whether a file that is not committed has changed since `at`, which means
 *  somebody has gone on working in the worktree. */
export async function changedSince(worktree: JobRunWorktree, at: number): Promise<boolean> {
  for (const file of await uncommitted(worktree.path)) {
    const info = await lstat(join(worktree.path, file)).catch(() => null);
    if (info && info.mtimeMs > at) return true;
  }
  return false;
}

/**
 * Take a worktree away with whatever is in it. Its branch goes too, unless it
 * has commits that are nowhere else. Rejects when the folder will not go.
 */
export function removeJobWorktree(worktree: JobRunWorktree): Promise<void> {
  return inTurn(worktree.repo, async () => {
    if (!existsSync(worktree.repo)) {
      // The repository has been moved or deleted, and only the folder is left.
      if (isCockpitWorktree(worktree.path)) await rm(worktree.path, { recursive: true, force: true });
      return;
    }
    // Forced twice, for one a session has locked. Asked for even when the
    // folder has gone, since git may still have it down.
    const there = existsSync(worktree.path);
    await git(worktree.repo, ["worktree", "remove", "--force", "--force", worktree.path]).catch((err) => {
      if (there) throw err;
    });
    const branch = `refs/heads/${worktree.branch}`;
    if (!worktree.commit || !(await gitOk(worktree.repo, ["rev-parse", "--verify", "--quiet", branch]))) return;
    if ((await unpushed(worktree.repo, worktree, [])) === 0) await gitOk(worktree.repo, ["branch", "-D", worktree.branch]);
  });
}

/** A run is over: take its worktree away if nothing would go with it, and
 *  otherwise note what is in it. Never rejects. */
export async function settleJobWorktree(worktree: JobRunWorktree): Promise<void> {
  try {
    const left = await leftInWorktree(worktree);
    if (left && (left.files > 0 || left.commits > 0)) {
      worktree.left = left;
      return;
    }
    await removeJobWorktree(worktree);
    worktree.removedAt = Date.now();
  } catch (err) {
    worktree.left = { files: 0, commits: 0, problem: (err as Error).message };
  }
}
