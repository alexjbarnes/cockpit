// Running git in somebody's repository: what it says when it fails, and what
// becomes of it and of its hooks' programs when it takes too long.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { git, gitOk, gitOutput } from "@/server/git-worktree";

const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
const COMMIT = [...IDENTITY, "commit", "--allow-empty", "-m", "change"];

let repo: string;

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "cockpit-git-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
});

afterEach(() => rmSync(repo, { recursive: true, force: true }));

function hook(name: string, script: string): void {
  writeFileSync(path.join(repo, ".git", "hooks", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

const wrote = (name: string) => path.join(repo, name);
const pidIn = (name: string) => Number(readFileSync(wrote(name), "utf-8"));

/** Running, and not merely waiting for its parent to notice that it ended. */
function running(pid: number): boolean {
  try {
    return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf-8" })
      .trim()
      .startsWith("Z");
  } catch {
    return false;
  }
}

describe("a git command", () => {
  it("fails with git's own words, or with its name and exit code when it says nothing", async () => {
    await expect(git(repo, ["checkout", "nowhere"])).rejects.toThrow(/^error: pathspec 'nowhere' did not match/);
    await expect(gitOutput(repo, [...IDENTITY, "rev-parse", "--verify", "--quiet", "nowhere"])).rejects.toMatchObject({
      message: "git rev-parse failed with exit code 1",
      code: 1,
    });
    expect(await gitOk(repo, ["rev-parse", "--verify", "--quiet", "nowhere"])).toBe(false);
    hook("pre-commit", "kill -9 $PPID");
    await expect(git(repo, COMMIT)).rejects.toThrow("git commit was killed (SIGKILL)");
  });

  it("fails when there is no git to run, and stops one that prints without end", async () => {
    const before = process.env.PATH;
    process.env.PATH = "/nowhere";
    try {
      await expect(git(repo, ["status"])).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      process.env.PATH = before;
    }
    writeFileSync(wrote("big"), Buffer.alloc(65 * 1024 * 1024, "x"));
    const blob = await git(repo, ["hash-object", "-w", "big"]);
    await expect(gitOutput(repo, ["cat-file", "blob", blob])).rejects.toThrow(/^git cat-file printed too much/);
  });

  it("is given its input", async () => {
    writeFileSync(wrote(".gitignore"), "*.log\n");
    expect(await gitOutput(repo, ["check-ignore", "--stdin"], { input: "a.log\na.txt\n" })).toBe("a.log\n");
  });

  it("is stopped when it takes too long, with everything its hooks started, and says which command it was", async () => {
    // Its child neither goes at once nor holds git's output open.
    writeFileSync(wrote("child.sh"), "trap 'sleep 0.5; exit' TERM; while :; do sleep 0.1; done\n");
    hook("pre-commit", "echo checking everything >&2; sh child.sh > /dev/null 2>&1 & echo $! > child; wait");
    await expect(gitOutput(repo, COMMIT, { timeoutMs: 1000 })).rejects.toThrow(
      /^git commit was stopped after .* minutes: checking everything$/,
    );
    expect(running(pidIn("child"))).toBe(false);
    expect(existsSync(path.join(repo, ".git", "index.lock"))).toBe(false);
  });

  it("lets a hook it stops clean up, and kills one that will not stop", async () => {
    hook("pre-commit", "trap 'sleep 0.3; echo done > tidied; exit 1' TERM; echo $$ > shell; sleep 60 & wait");
    await expect(gitOutput(repo, COMMIT, { timeoutMs: 1000 })).rejects.toThrow(/was stopped/);
    expect(existsSync(wrote("tidied"))).toBe(true);

    hook("pre-commit", "trap '' TERM; echo $$ > shell; while :; do sleep 1; done");
    await expect(gitOutput(repo, COMMIT, { timeoutMs: 1000, graceMs: 300 })).rejects.toThrow(/was stopped/);
    expect(running(pidIn("shell"))).toBe(false);
  });

  it("is done when git is, though a hook left something running, which is let be", async () => {
    hook("post-commit", "sleep 60 & echo $! > child");
    await gitOutput(repo, COMMIT, { timeoutMs: 1000 });
    const child = pidIn("child");
    expect(running(child)).toBe(true);
    process.kill(child);
    expect(await git(repo, ["log", "--format=%s"])).toBe("change");
  });
});
