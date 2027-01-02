// What a job run's own worktree means to the pages and messages that show it.

import type { JobRun, JobRunWorktree, WorktreeLeft } from "@/types";

/** Whether the runs of a job in some folder can have a worktree. */
export interface WorktreeSupport {
  available: boolean;
  /** What one would start from. */
  base?: string;
  /** What stands in the way. */
  problem?: string;
}

/** Whether the run is over and its worktree is still there. */
export function isWorktreeKept(worktree: JobRunWorktree | undefined): boolean {
  return !!worktree?.left && !worktree.removedAt;
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** What is in a worktree and nowhere else, or "" when nothing is. */
export function describeLeft(left: WorktreeLeft): string {
  const parts: string[] = [];
  if (left.files > 0) parts.push(`${count(left.files, "file", "files")} not committed`);
  if (left.commits > 0) parts.push(`${count(left.commits, "commit", "commits")} not pushed`);
  return parts.join(" and ");
}

/** What a worktree starts from, for a sentence. A repository with no remote and
 *  no base branch set starts one from wherever it is. */
export function describeBase(base: string): string {
  return base === "HEAD" ? "the commit the folder is on" : base;
}

/** The folder a run's session can be opened in: the one it ran in, or its
 *  job's own once the worktree has gone. */
export function runSessionFolder(run: Pick<JobRun, "cwd" | "worktree">): string {
  return run.worktree?.removedAt ? run.worktree.folder : run.cwd;
}

/** What deleting a job takes with it besides its history, for the question
 *  that asks whether to. */
export function keptWorktreesToo(kept: number): string {
  if (kept === 0) return "";
  return `, with the ${kept === 1 ? "worktree one of its runs" : `${kept} worktrees its runs`} left work in`;
}
