// How a run's own worktree is put into words, and where its session opens.

import { describe, expect, it } from "vitest";
import { describeBase, describeLeft, isWorktreeKept, keptWorktreesToo, runSessionFolder } from "@/lib/run-worktree";
import type { JobRunWorktree } from "@/types";

const worktree: JobRunWorktree = { path: "/w", branch: "job/x-1", base: "origin/main", commit: "abc", folder: "/repo", repo: "/repo" };

describe("a run's worktree", () => {
  it("is kept once the run is over and until it is removed", () => {
    expect(isWorktreeKept(undefined)).toBe(false);
    expect(isWorktreeKept(worktree)).toBe(false);
    const kept = { ...worktree, left: { files: 0, commits: 0 } };
    expect(isWorktreeKept(kept)).toBe(true);
    expect(isWorktreeKept({ ...kept, removedAt: 1 })).toBe(false);
  });

  it("opens its session in the job's folder once it has gone", () => {
    expect(runSessionFolder({ cwd: "/plain" })).toBe("/plain");
    expect(runSessionFolder({ cwd: "/w/apps/web", worktree })).toBe("/w/apps/web");
    expect(runSessionFolder({ cwd: "/w", worktree: { ...worktree, removedAt: 1 } })).toBe("/repo");
  });

  it("is described in words", () => {
    expect(describeLeft({ files: 0, commits: 0 })).toBe("");
    expect(describeLeft({ files: 1, commits: 0 })).toBe("1 file not committed");
    expect(describeLeft({ files: 2, commits: 1 })).toBe("2 files not committed and 1 commit not pushed");
    expect(describeLeft({ files: 0, commits: 3 })).toBe("3 commits not pushed");
    expect(describeBase("origin/main")).toBe("origin/main");
    expect(describeBase("HEAD")).toBe("the commit the folder is on");
    expect(keptWorktreesToo(0)).toBe("");
    expect(`history${keptWorktreesToo(1)}?`).toBe("history, with the worktree one of its runs left work in?");
    expect(`history${keptWorktreesToo(3)}?`).toBe("history, with the 3 worktrees its runs left work in?");
  });
});
