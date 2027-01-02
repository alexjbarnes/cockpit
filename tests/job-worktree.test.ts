// A job run's own worktree, against real git in a tmpdir: where it goes, what
// it starts from, which ignored files come with it, and when it may be taken
// away.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isCockpitWorktree, worktreesRoot } from "@/server/git-worktree";
import { buildProject, saveProject } from "@/server/issue-storage";
import {
  changedSince,
  leftInWorktree,
  planJobWorktree,
  removeJobWorktree,
  settleJobWorktree,
  worktreeRefusal,
  worktreeSupport,
} from "@/server/job-worktree";
import type { JobRunWorktree } from "@/types";

let dir: string;
let origin: string;
let repo: string;
let prevConfigDir: string | undefined;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf-8" }).trim();
}

function write(base: string, file: string, text = `${file}\n`): void {
  mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
  writeFileSync(path.join(base, file), text);
}

function commit(cwd: string, message: string): void {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}

function project(name: string, prefix: string, repoPath: string, baseBranch: string): void {
  saveProject({ ...buildProject({ name, prefix, repoPath }), baseBranch });
}

const worktrees = () => git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length ?? 0;
const branches = () => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

let runs = 0;
/** A run's worktree, made. */
async function make(job: { name?: string; cwd?: string } = {}): Promise<{ worktree: JobRunWorktree; cwd: string }> {
  const plan = await planJobWorktree(
    { id: "0f1e2d3c-job", name: job.name ?? "Nightly tidy", cwd: job.cwd ?? repo },
    `${String(++runs).padStart(8, "0")}-run`,
  );
  await plan.make();
  return plan;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "cockpit-job-worktree-")));
  prevConfigDir = process.env.COCKPIT_CONFIG_DIR;
  process.env.COCKPIT_CONFIG_DIR = path.join(dir, "config");
  origin = path.join(dir, "origin.git");
  repo = path.join(dir, "storefront");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  write(repo, "README.md");
  write(repo, "apps/web/index.ts");
  write(repo, ".gitignore", "node_modules/\n.env\n.env.*\ndata/\n*.local\n");
  commit(repo, "init");
  git(dir, "clone", "-q", "--bare", repo, origin);
  git(repo, "remote", "add", "origin", origin);
  git(repo, "fetch", "-q", "origin");
  git(repo, "remote", "set-head", "origin", "main");
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.COCKPIT_CONFIG_DIR;
  else process.env.COCKPIT_CONFIG_DIR = prevConfigDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("which folders can have one", () => {
  it("is one with something committed in a git repository", async () => {
    mkdirSync(path.join(repo, "scratch"));
    mkdirSync(path.join(dir, "plain"));
    mkdirSync(path.join(dir, "empty"));
    git(path.join(dir, "empty"), "init", "-q");

    for (const folder of [repo, path.join(repo, "apps/web")]) {
      expect(worktreeRefusal(folder), folder).toBeNull();
      expect(await worktreeSupport(folder)).toEqual({ available: true, base: "origin/main" });
    }
    const no: Array<[string, RegExp]> = [
      ["", /needs a working directory/],
      [path.join(dir, "gone"), /does not exist/],
      [path.join(dir, "plain"), /not in a git repository/],
      // Inside a repository, and no part of what it has committed.
      [path.join(repo, "scratch"), /not in a git repository, or nothing in it is committed/],
      [path.join(dir, "empty"), /nothing in it is committed/],
    ];
    for (const [folder, why] of no) {
      expect(worktreeRefusal(folder), folder).toMatch(why);
      const support = await worktreeSupport(folder);
      expect(support.available, folder).toBe(false);
      expect(support.problem).toMatch(why);
      await expect(planJobWorktree({ id: "j", name: "n", cwd: folder }, "r")).rejects.toThrow(why);
    }
  });

  it("says when the project's base branch is not there, rather than that the folder will not do", async () => {
    project("Storefront", "SF", repo, "nope");
    const support = await worktreeSupport(repo);
    expect(support.available).toBe(true);
    expect(support.base).toBeUndefined();
    expect(support.problem).toMatch(/base branch "nope" does not exist/);
  });
});

describe("making one", () => {
  it("starts from the remote's latest, and has none of what is unfinished in the folder", async () => {
    // Somebody else pushes; this repository has not fetched.
    const other = path.join(dir, "other");
    git(dir, "clone", "-q", origin, other);
    write(other, "newer.txt");
    commit(other, "newer");
    git(other, "push", "-q", "origin", "main");
    // The folder is on another branch, with changes of every kind.
    git(repo, "checkout", "-q", "-b", "mine");
    write(repo, "README.md", "half done\n");
    write(repo, "staged.txt");
    git(repo, "add", "staged.txt");
    write(repo, "untracked.txt");
    const before = git(repo, "status", "--porcelain");

    const { worktree, cwd } = await make();
    expect(cwd).toBe(worktree.path);
    expect(path.dirname(worktree.path)).toBe(realpathSync(worktreesRoot()));
    expect(path.basename(worktree.path)).toBe("storefront.nightly-tidy-0f1e2d3c");
    expect(worktree).toMatchObject({ base: "origin/main", folder: repo, repo });
    expect(worktree.commit).toBe(git(other, "rev-parse", "HEAD"));
    expect(existsSync(path.join(cwd, "newer.txt"))).toBe(true);
    expect(readFileSync(path.join(cwd, "README.md"), "utf-8")).toBe("README.md\n");
    expect(existsSync(path.join(cwd, "staged.txt"))).toBe(false);
    expect(existsSync(path.join(cwd, "untracked.txt"))).toBe(false);
    expect(git(cwd, "rev-parse", "--abbrev-ref", "HEAD")).toBe(worktree.branch);
    expect(worktree.branch).toMatch(/^job\/nightly-tidy-\d{8}$/);
    // It follows no branch, or a plain push could go to the base.
    expect(git(cwd, "for-each-ref", "--format=[%(upstream)]", `refs/heads/${worktree.branch}`)).toBe("[]");

    expect(git(repo, "status", "--porcelain")).toBe(before);
    expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("mine");
  });

  it("starts from the base branch of the project the folder belongs to", async () => {
    git(repo, "checkout", "-q", "-b", "next");
    write(repo, "next.txt");
    commit(repo, "next");
    git(repo, "push", "-q", "origin", "next");
    git(repo, "checkout", "-q", "main");
    project("Elsewhere", "EL", dir, "main");
    project("Storefront", "SF", `${repo}/`, "next");

    // The project's own folder, one inside it, and another checkout of it.
    const linked = path.join(dir, "linked");
    git(repo, "worktree", "add", "-q", "-b", "side", linked);
    for (const cwd of [repo, path.join(repo, "apps/web"), linked]) {
      const made = await make({ cwd });
      expect(made.worktree.base, cwd).toBe("origin/next");
      expect(made.worktree.repo).toBe(repo);
      expect(existsSync(path.join(made.worktree.path, "next.txt"))).toBe(true);
    }
  });

  it("works in the same folder of the repository as the job names", async () => {
    const { worktree, cwd } = await make({ cwd: path.join(repo, "apps/web") });
    expect(cwd).toBe(path.join(worktree.path, "apps/web"));
    expect(existsSync(path.join(cwd, "index.ts"))).toBe(true);

    // Committed here, and not on the base.
    write(repo, "apps/admin/index.ts");
    commit(repo, "admin");
    await expect(make({ cwd: path.join(repo, "apps/admin") })).rejects.toThrow("apps/admin is not in the repository at origin/main");
    expect(worktrees()).toBe(2);
    expect(branches().filter((b) => b.startsWith("job/"))).toEqual([worktree.branch]);
  });

  it("uses the commit the folder is on in a repository with no remote", async () => {
    git(repo, "remote", "remove", "origin");
    const { worktree } = await make();
    expect(worktree.base).toBe("HEAD");
    expect(worktree.commit).toBe(git(repo, "rev-parse", "HEAD"));
  });

  it("says why when the remote cannot be fetched, and leaves nothing behind", async () => {
    rmSync(origin, { recursive: true, force: true });
    await expect(make()).rejects.toThrow(
      /Could not fetch origin in .*storefront: .*(not appear to be a git repository|access rights|repository exists)/,
    );
    expect(worktrees()).toBe(1);
    expect(branches()).toEqual(["main"]);
  });

  it("goes in the same folder each time, and in the next one while that holds work", async () => {
    const first = await make();
    write(first.cwd, "draft.md");
    const second = await make();
    expect(second.worktree.path).toBe(`${first.worktree.path}-2`);
    expect(existsSync(path.join(second.cwd, "draft.md")), "a run starts on none of another's work").toBe(false);
    await settleJobWorktree(second.worktree);
    expect((await make()).worktree.path).toBe(`${first.worktree.path}-2`);

    await removeJobWorktree(first.worktree);
    // Opening the old run's session puts an empty folder there.
    mkdirSync(first.worktree.path);
    expect((await make()).worktree.path).toBe(first.worktree.path);
  });

  it("makes a folder name of any job's name", async () => {
    for (const [name, part] of [
      ["  Fix: flagged / beans (v2)!  ", "fix-flagged-beans-v2"],
      ["日次レポート", "job"],
      ["x".repeat(80), "x".repeat(40)],
    ]) {
      const { worktree } = await make({ name });
      expect(path.basename(worktree.path)).toBe(`storefront.${part}-0f1e2d3c`);
      expect(worktree.branch.startsWith(`job/${part}-`)).toBe(true);
      await settleJobWorktree(worktree);
    }
  });
});

describe("the ignored files that come with it", () => {
  beforeEach(() => {
    write(repo, ".env", "KEY=1\n");
    write(repo, "apps/web/.env.local", "WEB=1\n");
    write(repo, "node_modules/lib/index.js");
    write(repo, "node_modules/lib/.env", "not ours\n");
    write(repo, "data/seed/users.sql");
    write(repo, "data/big.bin");
    write(repo, "naïve.local", "accented\n");
    write(repo, "notes.txt");
  });
  const has = (cwd: string, file: string) => existsSync(path.join(cwd, file));

  it("is none of them without a list", async () => {
    const { cwd } = await make();
    for (const file of [".env", "apps/web/.env.local", "node_modules", "data"]) expect(has(cwd, file), file).toBe(false);
  });

  it("is the ones the list names, and only what git ignores", async () => {
    write(repo, ".worktreeinclude", "# for a run\n.env\n.env.local\n*.local\nnotes.txt\nREADME.md\n/data/seed/\n");
    write(repo, "README.md", "half done\n");
    const { cwd, worktree } = await make();
    expect(readFileSync(path.join(cwd, ".env"), "utf-8")).toBe("KEY=1\n");
    expect(readFileSync(path.join(cwd, "apps/web/.env.local"), "utf-8")).toBe("WEB=1\n");
    expect(has(cwd, "naïve.local")).toBe(true);
    expect(has(cwd, "data/seed/users.sql")).toBe(true);
    expect(has(cwd, "data/big.bin")).toBe(false);
    // `.env` asks for no search of a folder git ignores whole.
    expect(has(cwd, "node_modules")).toBe(false);
    // Neither an untracked file nor a changed one is git's to ignore.
    expect(has(cwd, "notes.txt")).toBe(false);
    expect(readFileSync(path.join(cwd, "README.md"), "utf-8")).toBe("README.md\n");
    // What was brought in does not count as work left there.
    expect(await leftInWorktree(worktree)).toEqual({ files: 0, commits: 0 });
  });

  it("can be a whole folder, or what a pattern reaches inside one", async () => {
    symlinkSync("index.js", path.join(repo, "node_modules/lib/main.js"));
    write(repo, ".worktreeinclude", "node_modules/\ndata/**/*.sql\n");
    const first = await make();
    expect(has(first.cwd, "node_modules/lib/index.js")).toBe(true);
    expect(has(first.cwd, "node_modules/lib/.env")).toBe(true);
    const link = path.join(first.cwd, "node_modules/lib/main.js");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link), "a link inside the folder stays inside its copy").toBe(path.join(first.cwd, "node_modules/lib/index.js"));
    expect(has(first.cwd, "data/seed/users.sql")).toBe(true);
    expect(has(first.cwd, "data/big.bin")).toBe(false);

    write(repo, ".worktreeinclude", "**/lib/*.js\n**/seed/users.sql\n");
    const second = await make();
    expect(has(second.cwd, "node_modules")).toBe(false);
    expect(has(second.cwd, "data")).toBe(false);
    write(repo, ".worktreeinclude", "**/node_modules/lib/index.js\n**/data/seed/*.sql\n");
    const third = await make();
    expect(has(third.cwd, "node_modules/lib/index.js")).toBe(true);
    expect(has(third.cwd, "node_modules/lib/.env")).toBe(false);
    expect(has(third.cwd, "data/seed/users.sql")).toBe(true);
  });

  it("judges by the worktree's own rules, which may be older than the folder's", async () => {
    write(repo, ".gitignore", "node_modules/\n.env\n.env.*\ndata/\n*.local\nsecrets.json\n");
    write(repo, "secrets.json");
    write(repo, ".worktreeinclude", "secrets.json\n.env\n");
    const { cwd, worktree } = await make();
    expect(has(cwd, ".env")).toBe(true);
    expect(has(cwd, "secrets.json"), "it would count as an uncommitted file there").toBe(false);
    expect(await leftInWorktree(worktree)).toEqual({ files: 0, commits: 0 });
  });

  it("follows a link to where the original leads", async () => {
    write(dir, "shared/env", "SHARED=1\n");
    rmSync(path.join(repo, ".env"));
    symlinkSync("../shared/env", path.join(repo, ".env"));
    write(repo, ".worktreeinclude", ".env\n");
    const { cwd } = await make();
    expect(readFileSync(path.join(cwd, ".env"), "utf-8")).toBe("SHARED=1\n");
  });
});

describe("when the run is over", () => {
  it("goes, with its branch, when nothing would be lost", async () => {
    const { worktree, cwd } = await make();
    write(cwd, ".env", "made by the run\n");
    await settleJobWorktree(worktree);
    expect(worktree.removedAt).toBeGreaterThan(0);
    expect(worktree.left).toBeUndefined();
    expect(existsSync(worktree.path)).toBe(false);
    expect(worktrees()).toBe(1);
    expect(branches()).toEqual(["main"]);
  });

  it("goes when its commits have been pushed, whatever they were pushed as", async () => {
    const toBase = await make();
    write(toBase.cwd, "fix.txt");
    commit(toBase.cwd, "fix");
    expect(await leftInWorktree(toBase.worktree)).toEqual({ files: 0, commits: 1 });
    git(toBase.cwd, "push", "-q", "origin", "HEAD:main");
    await settleJobWorktree(toBase.worktree);
    expect(toBase.worktree.removedAt).toBeGreaterThan(0);

    // On a branch of the run's own making, which is left in the repository.
    const toOwn = await make();
    git(toOwn.cwd, "checkout", "-q", "-b", "deps");
    write(toOwn.cwd, "deps.txt");
    commit(toOwn.cwd, "deps");
    git(toOwn.cwd, "push", "-q", "origin", "deps");
    await settleJobWorktree(toOwn.worktree);
    expect(toOwn.worktree.removedAt).toBeGreaterThan(0);
    expect(branches()).toEqual(["deps", "main"]);
  });

  const leaves: Array<[string, (cwd: string) => void, { files: number; commits: number }]> = [
    ["a changed file", (cwd) => write(cwd, "README.md", "changed\n"), { files: 1, commits: 0 }],
    [
      "a staged one",
      (cwd) => {
        write(cwd, "new.txt");
        git(cwd, "add", "new.txt");
      },
      { files: 1, commits: 0 },
    ],
    ["a deleted one", (cwd) => rmSync(path.join(cwd, "README.md")), { files: 1, commits: 0 }],
    ["one renamed", (cwd) => git(cwd, "mv", "README.md", "READ.md"), { files: 1, commits: 0 }],
    ["a new folder, by the file", (cwd) => ["out/a", "out/b", "out/c/d"].map((f) => write(cwd, f)), { files: 3, commits: 0 }],
    [
      "a commit",
      (cwd) => {
        write(cwd, "a.txt");
        commit(cwd, "a");
      },
      { files: 0, commits: 1 },
    ],
    [
      "a commit on no branch",
      (cwd) => {
        git(cwd, "checkout", "-q", "--detach");
        write(cwd, "a.txt");
        commit(cwd, "a");
      },
      { files: 0, commits: 1 },
    ],
    [
      "a commit on its first branch, once it is on another",
      (cwd) => {
        write(cwd, "a.txt");
        commit(cwd, "a");
        git(cwd, "checkout", "-q", "-b", "elsewhere", "origin/main");
      },
      { files: 0, commits: 1 },
    ],
    [
      "both, beside a file called HEAD",
      (cwd) => {
        write(cwd, "a.txt");
        commit(cwd, "a");
        write(cwd, "HEAD");
      },
      { files: 1, commits: 1 },
    ],
  ];
  it.each(leaves)("stays when the run leaves %s", async (_what, work, left) => {
    const { worktree, cwd } = await make();
    work(cwd);
    await settleJobWorktree(worktree);
    expect(worktree.left).toEqual(left);
    expect(worktree.removedAt).toBeUndefined();
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("sees an untracked file that the user's git settings leave out", async () => {
    git(repo, "config", "status.showUntrackedFiles", "no");
    const { worktree, cwd } = await make();
    write(cwd, "report.md");
    expect(git(cwd, "status", "--porcelain")).toBe("");
    await settleJobWorktree(worktree);
    expect(worktree.left).toEqual({ files: 1, commits: 0 });
  });

  it("stays, saying why, when it cannot be looked at", async () => {
    const { worktree, cwd } = await make();
    writeFileSync(path.join(cwd, ".git"), "gitdir: /nowhere\n");
    await settleJobWorktree(worktree);
    expect(worktree.removedAt).toBeUndefined();
    expect(worktree.left).toMatchObject({ files: 0, commits: 0 });
    expect(worktree.left?.problem).toMatch(/not a git repository/);
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("is over with when it has gone already, however it went", async () => {
    // Somebody's own, on a disk that is not there just now.
    const theirs = path.join(dir, "theirs");
    git(repo, "worktree", "add", "-q", "-b", "theirs", theirs);
    renameSync(theirs, `${theirs}-unplugged`);

    for (const remove of [(p: string) => git(repo, "worktree", "remove", p), (p: string) => rmSync(p, { recursive: true })]) {
      const { worktree } = await make();
      remove(worktree.path);
      expect(await leftInWorktree(worktree)).toBeNull();
      await settleJobWorktree(worktree);
      expect(worktree.removedAt).toBeGreaterThan(0);
      expect(branches()).toEqual(["main", "theirs"]);
      expect(git(repo, "worktree", "list")).not.toContain(worktree.path);
    }
    expect(git(repo, "worktree", "list"), "git still knows of theirs").toContain(theirs);
  });

  it("does not stand in the way of the next when it was deleted by hand", async () => {
    const first = await make();
    git(repo, "worktree", "lock", first.worktree.path);
    rmSync(first.worktree.path, { recursive: true });
    const second = await make();
    expect(second.worktree.path).toBe(first.worktree.path);
    expect(existsSync(path.join(second.cwd, "README.md"))).toBe(true);
  });
});

describe("removing one that was kept", () => {
  it("takes what is not committed and leaves the branch that has commits", async () => {
    const { worktree, cwd } = await make();
    write(cwd, "a.txt");
    commit(cwd, "a");
    write(cwd, "b.txt");
    // A session working in a worktree can lock it.
    git(repo, "worktree", "lock", worktree.path);
    await removeJobWorktree(worktree);
    expect(existsSync(worktree.path)).toBe(false);
    expect(worktrees()).toBe(1);
    expect(git(repo, "show", `${worktree.branch}:a.txt`)).toBe("a.txt");
  });

  it("clears the folder away when the repository has gone", async () => {
    const { worktree, cwd } = await make();
    write(cwd, "a.txt");
    rmSync(repo, { recursive: true, force: true });
    await removeJobWorktree(worktree);
    expect(existsSync(worktree.path)).toBe(false);
  });

  it("knows its own by name, and through a link to where they are kept", () => {
    const real = path.join(dir, "elsewhere");
    mkdirSync(path.join(real, "worktrees"), { recursive: true });
    const config = process.env.COCKPIT_CONFIG_DIR as string;
    expect(isCockpitWorktree(path.join(config, "worktrees/a")), "with none there yet").toBe(true);
    expect(isCockpitWorktree(path.join(real, "worktrees/a"))).toBe(false);
    symlinkSync(real, config);
    for (const base of [config, real]) {
      expect(isCockpitWorktree(path.join(base, "worktrees/a"))).toBe(true);
      for (const not of ["worktrees", "worktrees/", "worktrees-old/a", "worktrees/../jobs"]) {
        expect(isCockpitWorktree(`${base}/${not}`), not).toBe(false);
      }
    }
  });

  it("never clears away a folder that is not one of cockpit's", async () => {
    const { worktree } = await make();
    write(dir, "precious/file.txt");
    rmSync(repo, { recursive: true, force: true });
    await removeJobWorktree({ ...worktree, path: path.join(dir, "precious") });
    expect(existsSync(path.join(dir, "precious/file.txt"))).toBe(true);
  });

  it("tells one that somebody has worked in since from one nobody has", async () => {
    const { worktree, cwd } = await make();
    write(cwd, "a.txt");
    const now = Date.now();
    utimesSync(path.join(cwd, "a.txt"), new Date(now - 60_000), new Date(now - 60_000));
    rmSync(path.join(cwd, "README.md"));
    expect(await changedSince(worktree, now - 30_000)).toBe(false);
    write(cwd, "apps/web/index.ts", "carried on\n");
    expect(await changedSince(worktree, now - 30_000)).toBe(true);
  });
});
