// An issue's own worktree, against real git in a tmpdir: made from the right
// base, kept across calls, brought back with its work, and removed.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { worktreesRoot } from "@/server/git-worktree";
import { ensureWorkspace, removeWorkspace, workspaceBranch } from "@/server/issue-workspace";
import { heldRunPorts, releaseRunPorts, reserveRunPort } from "@/server/run-ports";
import type { IssueWorkspace, Project } from "@/types";

let dir: string;
let repo: string;
let prevConfigDir: string | undefined;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf-8" }).trim();
}

function project(over: Partial<Project> = {}): Project {
  return { id: "p1", name: "Cockpit", prefix: "CK", repoPath: repo, createdAt: 0, updatedAt: 0, nextNumber: 1, ...over };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "cockpit-workspace-"));
  repo = path.join(dir, "cockpit");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "main\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  prevConfigDir = process.env.COCKPIT_CONFIG_DIR;
  process.env.COCKPIT_CONFIG_DIR = path.join(dir, "config");
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.COCKPIT_CONFIG_DIR;
  else process.env.COCKPIT_CONFIG_DIR = prevConfigDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("an issue's worktree", () => {
  it("is made on the issue's own branch, from what the repository is on", async () => {
    const ws = await ensureWorkspace(project(), { key: "ck-7" });
    expect(ws.branch).toBe("issue/CK-7");
    expect(ws.base).toBe("HEAD");
    expect(ws.path).toBe(path.join(worktreesRoot(), "cockpit-CK-7"));
    expect(git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("issue/CK-7");
    expect(existsSync(path.join(ws.path, "README.md"))).toBe(true);
    expect(workspaceBranch("ck-7")).toBe("issue/CK-7");
  });

  it("starts from the project's base branch when it names one", async () => {
    git(repo, "checkout", "-q", "-b", "next");
    writeFileSync(path.join(repo, "next.txt"), "next\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "next");
    git(repo, "checkout", "-q", "main");

    const ws = await ensureWorkspace(project({ baseBranch: "next" }), { key: "CK-1" });
    expect(ws.base).toBe("next");
    expect(existsSync(path.join(ws.path, "next.txt"))).toBe(true);
    await expect(ensureWorkspace(project({ baseBranch: "nope" }), { key: "CK-2" })).rejects.toThrow(/base branch "nope" does not exist/);
  });

  it("starts from the remote's copy of the base branch, and from its default with none named", async () => {
    const origin = path.join(dir, "origin.git");
    git(dir, "clone", "-q", "--bare", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "fetch", "-q", "origin");
    git(repo, "remote", "set-head", "origin", "main");
    // The local main moves on; the remote's has not.
    writeFileSync(path.join(repo, "local-only.txt"), "x\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "local");

    const named = await ensureWorkspace(project({ baseBranch: "main" }), { key: "CK-1" });
    expect(named.base).toBe("origin/main");
    expect(existsSync(path.join(named.path, "local-only.txt"))).toBe(false);
    const unnamed = await ensureWorkspace(project(), { key: "CK-2" });
    expect(unnamed.base).toBe("origin/main");
  });

  it("prefers origin/main when the clone has no origin/HEAD", async () => {
    const origin = path.join(dir, "origin.git");
    git(dir, "clone", "-q", "--bare", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "fetch", "-q", "origin");
    // No set-head: refs/remotes/origin/HEAD is not a symbolic ref, which is
    // the state a plain clone can be in. The remote's branch beats HEAD.

    const ws = await ensureWorkspace(project(), { key: "CK-1" });
    expect(ws.base).toBe("origin/main");
  });

  it("fails loudly when the base cannot be fetched, rather than using a stale ref", async () => {
    git(repo, "remote", "add", "origin", path.join(dir, "gone.git"));
    await expect(ensureWorkspace(project({ baseBranch: "main" }), { key: "CK-1" })).rejects.toThrow(/Could not fetch "main" from origin/);
  });

  it("brings a clean worktree up to date with the base before the next stage", async () => {
    const origin = path.join(dir, "origin.git");
    git(dir, "clone", "-q", "--bare", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "fetch", "-q", "origin");
    git(repo, "remote", "set-head", "origin", "main");

    const first = await ensureWorkspace(project({ baseBranch: "main" }), { key: "CK-1" });
    // Main moves on after the worktree was cut.
    writeFileSync(path.join(repo, "later.txt"), "later\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "later");
    git(repo, "push", "-q", origin, "main");

    const again = await ensureWorkspace(project({ baseBranch: "main" }), { key: "CK-1", workspace: first });
    expect(again.path).toBe(first.path);
    expect(existsSync(path.join(first.path, "later.txt"))).toBe(true);
  });

  it("leaves a worktree with uncommitted work alone", async () => {
    const origin = path.join(dir, "origin.git");
    git(dir, "clone", "-q", "--bare", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "fetch", "-q", "origin");
    git(repo, "remote", "set-head", "origin", "main");

    const first = await ensureWorkspace(project({ baseBranch: "main" }), { key: "CK-1" });
    writeFileSync(path.join(first.path, "draft.txt"), "draft\n");
    writeFileSync(path.join(repo, "later.txt"), "later\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "later");
    git(repo, "push", "-q", origin, "main");

    await ensureWorkspace(project({ baseBranch: "main" }), { key: "CK-1", workspace: first });
    expect(existsSync(path.join(first.path, "draft.txt"))).toBe(true);
    expect(existsSync(path.join(first.path, "later.txt"))).toBe(false);
  });

  it("is kept across calls, and several can be made at once in one repository", async () => {
    const made = await Promise.all(["CK-1", "CK-2", "CK-3"].map((key) => ensureWorkspace(project(), { key })));
    expect(new Set(made.map((w) => w.path)).size).toBe(3);
    for (const w of made) expect(existsSync(path.join(w.path, ".git"))).toBe(true);

    writeFileSync(path.join(made[0].path, "work.txt"), "work\n");
    const again = await ensureWorkspace(project(), { key: "CK-1", workspace: made[0] });
    expect(again).toBe(made[0]);
    // Known by its path even when the issue has lost the record of it.
    const found = await ensureWorkspace(project(), { key: "CK-1" });
    expect(found.path).toBe(made[0].path);
    expect(existsSync(path.join(found.path, "work.txt"))).toBe(true);
  });

  it("comes back with its committed work after being removed", async () => {
    const first = await ensureWorkspace(project(), { key: "CK-1" });
    writeFileSync(path.join(first.path, "work.txt"), "work\n");
    git(first.path, "add", ".");
    git(first.path, "commit", "-q", "-m", "work");

    await removeWorkspace(project(), first);
    expect(existsSync(first.path)).toBe(false);
    // The branch is the record of the work, and is left.
    expect(git(repo, "branch", "--list", "issue/CK-1")).toContain("issue/CK-1");

    const second = await ensureWorkspace(project(), { key: "CK-1", workspace: first });
    expect(second.path).toBe(first.path);
    expect(existsSync(path.join(second.path, "work.txt"))).toBe(true);
  });

  it("is refused for a project with no repository, or a folder that is not one", async () => {
    await expect(ensureWorkspace(project({ repoPath: undefined }), { key: "CK-1" })).rejects.toThrow(/no repository folder/);
    await expect(ensureWorkspace(project({ repoPath: path.join(dir, "gone") }), { key: "CK-1" })).rejects.toThrow(/no repository folder/);
    const plain = path.join(dir, "plain");
    mkdirSync(plain);
    await expect(ensureWorkspace(project({ repoPath: plain }), { key: "CK-1" })).rejects.toThrow(/not a git repository/);
  });

  it("is removed without complaint when there is nothing to remove", async () => {
    const ws = { path: path.join(dir, "never"), branch: "issue/CK-9", base: "HEAD", createdAt: 1 };
    await expect(removeWorkspace(project(), ws)).resolves.toBeUndefined();
    await expect(removeWorkspace(undefined, ws)).resolves.toBeUndefined();
    await expect(removeWorkspace(project({ repoPath: path.join(dir, "gone") }), ws)).resolves.toBeUndefined();
  });
});

describe("a worktree whose branch and base have both moved on", () => {
  const NODE = ".graphene/nodes/web.md";
  let origin: string;
  let ws: IssueWorkspace;
  /** What a hook that ran writes its name in. */
  let ran: string;

  /** A graph node as graphene writes one. */
  const node = (commit: string, covers: string[], notes: string[]) =>
    `---\ntype: module\ncovers:\n${covers.map((file) => `  - ${file}\n`).join("")}last_commit: ${commit}\n---\n\n${notes.join("\n")}\n`;
  const SHARED = "- Pages are rendered on the server <!-- id:aaaa -->";
  const OLD = "- The menu is a drawer <!-- id:eeee -->";
  const OURS = "- The menu closes on Escape <!-- id:bbbb -->";
  const THEIRS = "- Fonts are served locally <!-- id:cccc -->";

  /** Write and commit files there; null removes one. */
  function commit(cwd: string, files: Record<string, string | Buffer | null>): void {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(cwd, name);
      if (text === null) rmSync(file);
      else {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
    }
    git(cwd, "add", "--all");
    git(cwd, "commit", "-q", "-m", "change");
  }
  function onMain(files: Record<string, string | Buffer | null>): void {
    commit(repo, files);
    git(repo, "push", "-q", origin, "main");
  }
  /** One of the repository's hooks, which its worktrees run too. */
  function hook(name: string, script: string): void {
    writeFileSync(path.join(repo, ".git", "hooks", name), `#!/bin/sh\necho ${name} >> "${ran}"\n${script}\n`, { mode: 0o755 });
  }
  const refresh = () => ensureWorkspace(project({ baseBranch: "main" }), { key: "CK-1", workspace: ws });
  const read = (name: string) => readFileSync(path.join(ws.path, name), "utf-8");
  const head = () => git(ws.path, "rev-parse", "HEAD");
  const parents = () => git(ws.path, "log", "-1", "--format=%P").split(" ").length;

  beforeEach(async () => {
    ran = path.join(dir, "hooks-run");
    origin = path.join(dir, "origin.git");
    git(dir, "clone", "-q", "--bare", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    onMain({ [NODE]: node("aaaaaaa", ["web/"], [SHARED, OLD]), ".graphene/facts/style.md": "Small files.\n" });
    ws = await ensureWorkspace(project({ baseBranch: "main" }), { key: "CK-1" });
  });

  it("is merged when they disagree only about the graph, with what both wrote in it and without the project's checks", async () => {
    commit(ws.path, { [NODE]: node("bbbbbbb", ["web/"], [SHARED, OLD, OURS]), ".graphene/facts/style.md": "Small files, and few.\n" });
    onMain({
      [NODE]: node("ccccccc", ["web/", "fonts/"], [SHARED, THEIRS]),
      ".graphene/facts/style.md": "Small files, no cycles.\n",
      "later.txt": "later\n",
    });
    // Nobody is there to answer a check that refuses, or to wait for a slow one.
    hook("pre-commit", "exit 1");
    hook("commit-msg", "exit 1");

    // A CI runner has no git identity, and the merge needs one.
    const before = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_SYSTEM };
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_SYSTEM = "/dev/null";
    try {
      expect((await refresh()).path).toBe(ws.path);
    } finally {
      if (before.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = before.global;
      if (before.system === undefined) delete process.env.GIT_CONFIG_SYSTEM;
      else process.env.GIT_CONFIG_SYSTEM = before.system;
    }

    expect(read("later.txt")).toBe("later\n");
    expect(read(NODE)).toBe(node("bbbbbbb", ["web/", "fonts/"], [SHARED, OURS, THEIRS]));
    expect(read(".graphene/facts/style.md")).toBe("Small files, and few.\nSmall files, no cycles.\n");
    expect(parents()).toBe(2);
    expect(git(ws.path, "status", "--porcelain")).toBe("");
    expect(existsSync(ran)).toBe(false);
  });

  it("keeps a graph file one side removed and the other wrote in, and both names of one each renamed", async () => {
    const note = (text: string) => node("ddddddd", ["web/"], [SHARED, text]);
    onMain({ ".graphene/nodes/a.md": note("- A <!-- id:1111 -->"), ".graphene/nodes/b.md": note("- B <!-- id:2222 -->") });
    await refresh();
    const named = (to: string) => ({ [NODE]: null, [`.graphene/nodes/${to}.md`]: node("aaaaaaa", ["web/"], [SHARED, OLD]) });
    commit(ws.path, { ".graphene/nodes/a.md": null, ".graphene/nodes/b.md": note(OURS), ...named("web-ui") });
    onMain({ ".graphene/nodes/a.md": note(THEIRS), ".graphene/nodes/b.md": null, ...named("web-app") });

    await refresh();
    expect(read(".graphene/nodes/a.md")).toBe(note(THEIRS));
    expect(read(".graphene/nodes/b.md")).toBe(note(OURS));
    expect(git(ws.path, "ls-files", ".graphene/nodes").split("\n")).toEqual(
      ["a", "b", "web-app", "web-ui"].map((name) => `.graphene/nodes/${name}.md`),
    );
    expect(parents()).toBe(2);
    expect(git(ws.path, "status", "--porcelain")).toBe("");
  });

  it("is merged without the project's checks when nothing is in the way", async () => {
    commit(ws.path, { "ours.txt": "ours\n" });
    onMain({ "later.txt": "later\n" });
    hook("pre-merge-commit", "exit 1");
    hook("commit-msg", "exit 1");
    hook("post-merge", "");
    await refresh();
    expect(read("later.txt")).toBe("later\n");
    expect(parents()).toBe(2);
    // A hook that is not a check still runs.
    expect(readFileSync(ran, "utf-8")).toBe("post-merge\n");
  });

  it("is left as it was by a conflict in the code, which names the files to settle", async () => {
    commit(ws.path, { "README.md": "branch\n", [NODE]: node("bbbbbbb", ["web/"], [SHARED, OURS]) });
    onMain({ "README.md": "main side\n", [NODE]: node("ccccccc", ["web/"], [SHARED, THEIRS]) });
    const before = head();
    const says = `Could not bring ${ws.path} up to date with origin/main: both sides changed README.md`;
    await expect(refresh()).rejects.toThrow(new RegExp(`${says}$`));
    expect(head()).toBe(before);
    expect(git(ws.path, "status", "--porcelain")).toBe("");

    const files = (text: string) => Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((name) => [`${name}.txt`, text]));
    commit(ws.path, files("branch\n"));
    onMain(files("main side\n"));
    await expect(refresh()).rejects.toThrow(/both sides changed README\.md, a\.txt, b\.txt, c\.txt, d\.txt and 2 more$/);
  });

  it("is left as it was when the merge cannot be committed, and says that is what failed", async () => {
    commit(ws.path, { "ours.txt": "ours\n" });
    onMain({ "later.txt": "later\n" });
    hook("prepare-commit-msg", 'echo "no ticket number" >&2; exit 1');
    const before = head();
    await expect(refresh()).rejects.toThrow(/up to date with origin\/main: no ticket number/);
    expect(head()).toBe(before);
    expect(git(ws.path, "status", "--porcelain")).toBe("");

    const hooks = path.join(repo, ".git", "hooks");
    rmSync(path.join(hooks, "prepare-commit-msg"));
    commit(ws.path, { [NODE]: node("bbbbbbb", ["web/"], [SHARED, OURS]) });
    onMain({ [NODE]: node("ccccccc", ["web/"], [SHARED, THEIRS]) });
    hook("prepare-commit-msg", 'echo "no ticket number" >&2; exit 1');
    const then = head();
    await expect(refresh()).rejects.toThrow(/origin\/main: .*\.graphene\/ and were settled, but git commit failed: no ticket number/);
    expect(head()).toBe(then);
    expect(git(ws.path, "status", "--porcelain")).toBe("");
  });

  it("is left as it was by a graph file with no lines to put together, and names it", async () => {
    commit(ws.path, { ".graphene/index.bin": Buffer.from([0, 1]) });
    onMain({ ".graphene/index.bin": Buffer.from([0, 2]) });
    await expect(refresh()).rejects.toThrow(/origin\/main: .*\.graphene\/index\.bin could not be settled: .*binary/);
    expect(git(ws.path, "status", "--porcelain")).toBe("");

    // A link is not written through to the file it leads to.
    git(ws.path, "reset", "-q", "--hard", "HEAD~1");
    const outside = path.join(dir, "outside.txt");
    writeFileSync(outside, "not the graph's\n");
    onMain({ ".graphene/index.bin": null });
    symlinkSync(outside, path.join(ws.path, ".graphene", "latest"));
    commit(ws.path, {});
    symlinkSync("nodes", path.join(repo, ".graphene", "latest"));
    onMain({});
    await expect(refresh()).rejects.toThrow(/\.graphene\/latest could not be settled: .*not a file on both sides/);
    expect(readFileSync(outside, "utf-8")).toBe("not the graph's\n");
  });
});

describe("a run's port", () => {
  it("is different for every run that holds one, and free again once given back", () => {
    const before = heldRunPorts();
    const a = reserveRunPort("run-a");
    const b = reserveRunPort("run-b");
    const c = reserveRunPort("run-a");
    expect(new Set([a, b, c]).size).toBe(3);
    for (const port of [a, b, c]) {
      expect(port).toBeGreaterThanOrEqual(42_000);
      expect(port).toBeLessThanOrEqual(42_999);
    }
    expect(heldRunPorts()).toBe(before + 3);
    releaseRunPorts("run-a");
    expect(heldRunPorts()).toBe(before + 1);
    releaseRunPorts("run-b");
    releaseRunPorts("run-nobody");
    expect(heldRunPorts()).toBe(before);
  });

  it("wraps round the range, skips what is held and says when none is left", () => {
    const holders: string[] = [];
    const seen = new Set<number>();
    for (let i = 0; i < 1000; i++) {
      holders.push(`h${i}`);
      seen.add(reserveRunPort(`h${i}`));
    }
    expect(seen.size).toBe(1000);
    expect(() => reserveRunPort("one-too-many")).toThrow(/No port is free/);
    releaseRunPorts("h500");
    expect(seen.has(reserveRunPort("late"))).toBe(true);
    releaseRunPorts("late");
    for (const h of holders) releaseRunPorts(h);
    expect(heldRunPorts()).toBe(0);
  });
});
