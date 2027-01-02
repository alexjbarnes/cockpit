// An issue's own checkout: a git worktree of its project's repository, on a
// branch named after the issue, that every agent on the issue works in.
//
// Several issues are worked at once, and two sessions cannot share one
// checkout: each would see the other's half-finished files and switch the
// other's branch. A worktree per issue gives each its own files while sharing
// the repository's history, and it outlives any one run, so the agent that
// validates finds what the agent that built left.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Issue, IssueWorkspace, Project } from "@/types";
import { git, gitOk, gitOutput, inTurn, resolveBase, worktreesRoot } from "./git-worktree";
import { mergeGraphFile } from "./graph-merge";

export function workspaceBranch(issueKey: string): string {
  return `issue/${issueKey.toUpperCase()}`;
}

/** Git identity flags only for the halves a machine has not configured, so a
 *  merge can finish on a fresh server or CI runner without a global identity. */
async function identityArgs(dir: string): Promise<string[]> {
  const [name, email] = await Promise.all([
    git(dir, ["config", "user.name"]).catch(() => ""),
    git(dir, ["config", "user.email"]).catch(() => ""),
  ]);
  return [...(name.trim() ? [] : ["-c", "user.name=Cockpit"]), ...(email.trim() ? [] : ["-c", "user.email=cockpit@localhost"])];
}

const words = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A path a merge stopped at, with what each side has there and what both
 *  started from, as the names git keeps them under. */
interface Conflict {
  path: string;
  base?: string;
  ours?: string;
  theirs?: string;
  /** A file, and not a link or another repository. */
  file: boolean;
}

async function conflictsIn(worktree: string): Promise<Conflict[]> {
  const found = new Map<string, Conflict>();
  for (const line of (await gitOutput(worktree, ["ls-files", "--unmerged", "-z"])).split("\0")) {
    const [, mode, name, stage, path] = /^(\d+) (\S+) ([123])\t([\s\S]+)$/.exec(line) ?? [];
    if (!path) continue;
    const conflict = found.get(path) ?? { path, file: true };
    conflict[(["base", "ours", "theirs"] as const)[Number(stage) - 1]] = name;
    conflict.file &&= mode.startsWith("100");
    found.set(path, conflict);
  }
  return [...found.values()];
}

/** Settle a conflict in the graph with everything either side wrote. */
async function settle(worktree: string, { path, base, ours, theirs, file }: Conflict): Promise<void> {
  if (!ours || !theirs) {
    // The other side removed it, or gave it another name. What is in it stays.
    if (ours) await git(worktree, ["checkout", "HEAD", "--", path]);
    else if (theirs) await git(worktree, ["checkout", "MERGE_HEAD", "--", path]);
    else await git(worktree, ["rm", "--quiet", "--ignore-unmatch", "--", path]);
    return;
  }
  if (!file) throw new Error(`${path} is not a file on both sides`);
  const read = async (name: string | undefined) => (name ? gitOutput(worktree, ["cat-file", "blob", name]) : "");
  const versions = { base: await read(base), ours: await read(ours), theirs: await read(theirs) };
  writeFileSync(join(worktree, path), await mergeGraphFile(path, versions));
  await git(worktree, ["add", "--", path]);
}

/**
 * Finish a merge that git stopped at, when nothing but the graph is in the
 * way. Graph files are notes on the code that every branch adds to, and a
 * conflict in them is no reason to hold an issue whose code merged. Anything
 * else is for a person to settle, and thrown with what it is.
 */
async function finishMerge(worktree: string, identity: string[], stopped: unknown): Promise<void> {
  const conflicts = await conflictsIn(worktree);
  if (conflicts.length === 0) throw stopped;
  const code = conflicts.map((c) => c.path).filter((path) => !path.startsWith(".graphene/"));
  if (code.length > 0) {
    const more = code.length > 5 ? ` and ${code.length - 5} more` : "";
    throw new Error(`both sides changed ${code.slice(0, 5).join(", ")}${more}`);
  }
  for (const conflict of conflicts) {
    await settle(worktree, conflict).catch((err) => {
      throw new Error(`the only conflicts are in .graphene/, and ${conflict.path} could not be settled: ${words(err)}`);
    });
  }
  await git(worktree, [...identity, "commit", "--no-edit", "--no-verify"]).catch((err) => {
    throw new Error(`the only conflicts were in .graphene/ and were settled, but git commit failed: ${words(err)}`);
  });
}

/**
 * Bring a clean issue worktree up to date with the base before a new stage
 * works in it. The worktree is cut once and would otherwise stay on the base
 * as it was that day; a dirty one is someone's unfinished work and is left
 * alone. A merge that cannot be finished is aborted and reported rather than
 * leaving the worktree half-merged.
 *
 * The project's checks are left out (`--no-verify`): they were there for each
 * commit when it was made, and here nobody can answer one that refuses, or
 * wait for one that takes its time.
 */
async function refreshWorkspace(worktree: string, base: string): Promise<void> {
  const dirty = await git(worktree, ["status", "--porcelain"]).catch(() => "unreadable");
  if (dirty) return;
  const behind = await git(worktree, ["rev-list", "--count", `HEAD..${base}`]).catch(() => "0");
  if (Number(behind) === 0) return;
  const identity = await identityArgs(worktree);
  try {
    await git(worktree, [...identity, "merge", "--no-edit", "--no-verify", base]).catch((err) => finishMerge(worktree, identity, err));
  } catch (err) {
    await gitOk(worktree, ["merge", "--abort"]);
    throw new Error(`Could not bring ${worktree} up to date with ${base}: ${words(err)}`);
  }
}

/**
 * The issue's worktree, made if it is not there. An issue that already has
 * one keeps it; a branch that already exists (the worktree was removed, the
 * work was not) is checked out again rather than started over.
 */
export function ensureWorkspace(project: Project, issue: Pick<Issue, "key" | "workspace">): Promise<IssueWorkspace> {
  const repo = project.repoPath;
  if (!repo || !existsSync(repo)) return Promise.reject(new Error(`Project "${project.name}" has no repository folder`));
  return inTurn(repo, async () => {
    if (!(await gitOk(repo, ["rev-parse", "--git-dir"]))) throw new Error(`${repo} is not a git repository`);
    const existing = issue.workspace;
    if (existing && existsSync(join(existing.path, ".git"))) {
      // The base moves on while the issue is open, and the worktree is cut
      // once. Bring a clean one up to date before the next stage reads it.
      await refreshWorkspace(existing.path, await resolveBase(repo, project.baseBranch));
      return existing;
    }

    const branch = workspaceBranch(issue.key);
    const path = join(worktreesRoot(), `${basename(repo)}-${issue.key.toUpperCase()}`);
    mkdirSync(worktreesRoot(), { recursive: true });
    // Forget worktrees whose folders are gone, or git refuses the path as taken.
    await gitOk(repo, ["worktree", "prune"]);
    if (existsSync(join(path, ".git"))) {
      await refreshWorkspace(path, await resolveBase(repo, project.baseBranch));
      return { path, branch, base: existing?.base ?? "", createdAt: existing?.createdAt ?? Date.now() };
    }

    if (await gitOk(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])) {
      await git(repo, ["worktree", "add", path, branch]);
      await refreshWorkspace(path, await resolveBase(repo, project.baseBranch));
      return { path, branch, base: existing?.base ?? "", createdAt: Date.now() };
    }
    const base = await resolveBase(repo, project.baseBranch);
    await git(repo, ["worktree", "add", path, "-b", branch, base]);
    return { path, branch, base, createdAt: Date.now() };
  });
}

/**
 * Take an issue's worktree away. The branch is left: it is the record of the
 * work, and a merged one is the repository's to delete. Never throws: a
 * worktree that will not go is a folder to clear by hand, not a reason to
 * fail what the issue was doing.
 */
export function removeWorkspace(project: Project | undefined, workspace: IssueWorkspace): Promise<void> {
  const repo = project?.repoPath;
  if (!repo || !existsSync(repo)) return Promise.resolve();
  return inTurn(repo, async () => {
    if (existsSync(workspace.path)) await gitOk(repo, ["worktree", "remove", "--force", workspace.path]);
    await gitOk(repo, ["worktree", "prune"]);
  });
}
