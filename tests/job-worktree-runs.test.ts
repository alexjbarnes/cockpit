// A scheduled job's runs in worktrees of their own: the real scheduler, storage
// and git, with only the Claude session faked.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { worktreesRoot } from "@/server/git-worktree";
import { getInboxMessages } from "@/server/inbox";
import { JobScheduler } from "@/server/job-scheduler";
import { buildJob, deleteJob, getRun, loadRuns, pruneAllRuns, saveJob, saveRun } from "@/server/job-storage";
import { isDirectoryTrusted } from "@/server/workspace-trust";
import type { JobRun, ScheduledJob } from "@/types";
import { makeSessions } from "./support/run-sessions";

let dir: string;
let repo: string;
let sm: ReturnType<typeof makeSessions>;
let scheduler: JobScheduler;
let prevConfigDir: string | undefined;
let claudeConfig: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf-8" }).trim();
}

function job(over: Partial<ScheduledJob> = {}): ScheduledJob {
  const made = buildJob({
    name: "Nightly tidy",
    schedules: [{ type: "simple", frequency: "daily", time: "09:00" }],
    prompt: "Tidy up",
    cwd: repo,
    worktree: true,
    maxRetries: 0,
    ...over,
  });
  saveJob(made);
  return made;
}

/** Trigger a job, and wait for its session to have been sent its prompt. */
async function start(j: ScheduledJob): Promise<{ done: Promise<JobRun>; id: string; cwd: string }> {
  const before = sm.sessions.length;
  const done = scheduler.triggerJob(j.id);
  done.catch(() => {});
  await vi.waitFor(() => expect(sm.sessions[before]?.messages.length).toBe(1), { timeout: 10_000 });
  return { done, id: sm.sessions[before].id, cwd: sm.sessions[before].cwd };
}

/** A whole run, in which `work` is done. */
async function run(j: ScheduledJob, work: (cwd: string) => void = () => {}): Promise<JobRun> {
  const started = await start(j);
  work(started.cwd);
  sm.endTurn(started.id);
  return started.done;
}

const dirty = (cwd: string) => writeFileSync(path.join(cwd, "draft.md"), "draft\n");
const worktrees = () => git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length ?? 0;
const inbox = getInboxMessages;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "cockpit-job-runs-")));
  prevConfigDir = process.env.COCKPIT_CONFIG_DIR;
  process.env.COCKPIT_CONFIG_DIR = path.join(dir, "config");
  repo = path.join(dir, "storefront");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "main\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  // Trust is noted in Claude Code's own config, which cockpit never creates.
  claudeConfig = path.join(process.env.CLAUDE_CONFIG_DIR ?? dir, ".claude.json");
  mkdirSync(path.dirname(claudeConfig), { recursive: true });
  writeFileSync(claudeConfig, "{}");
  sm = makeSessions();
  scheduler = new JobScheduler(sm as never);
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.COCKPIT_CONFIG_DIR;
  else process.env.COCKPIT_CONFIG_DIR = prevConfigDir;
  rmSync(dir, { recursive: true, force: true });
});

describe("a run in a worktree of its own", () => {
  it("is on record while the worktree is made, works in it, and takes it away", async () => {
    dirty(repo);
    const j = job();
    const done = scheduler.triggerJob(j.id);
    expect(loadRuns(j.id)).toMatchObject([{ status: "running", sessionId: "", cwd: repo }]);
    expect(scheduler.getRunningJobs().has(j.id)).toBe(true);

    await vi.waitFor(() => expect(sm.sessions[0]?.messages.length).toBe(1));
    const [session] = sm.sessions;
    const record = loadRuns(j.id)[0];
    expect(session.cwd).toBe(record.cwd);
    expect(path.dirname(session.cwd)).toBe(realpathSync(worktreesRoot()));
    expect(existsSync(path.join(session.cwd, "README.md"))).toBe(true);
    expect(existsSync(path.join(session.cwd, "draft.md"))).toBe(false);
    expect(record).toMatchObject({ status: "running", sessionId: session.id, worktree: { folder: repo, base: "HEAD" } });

    // Claude Code looks to the main checkout, so nothing is noted per worktree.
    expect(isDirectoryTrusted(session.cwd)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(claudeConfig, "utf-8")).projects)).toEqual([repo]);

    const [prompt] = session.messages;
    expect(prompt).toContain(`Working directory: ${session.cwd}`);
    expect(prompt).toContain(`on the new branch ${record.worktree?.branch}, started from the commit the folder is on`);
    expect(prompt).toContain(`It was made from ${repo}`);
    expect(prompt.endsWith("Task:\nTidy up")).toBe(true);

    sm.endTurn(session.id);
    const finished = await done;
    expect(finished.status).toBe("success");
    expect(existsSync(session.cwd)).toBe(false);
    expect(worktrees()).toBe(1);
    expect(loadRuns(j.id)).toHaveLength(1);
    expect(getRun(j.id, finished.id)?.worktree?.removedAt).toBeGreaterThan(0);
    expect(inbox()).toEqual([]);
    expect(readFileSync(path.join(repo, "draft.md"), "utf-8")).toBe("draft\n");
    expect(scheduler.getRunningJobs().size).toBe(0);

    // The same place, now that it is free.
    expect((await start(j)).cwd).toBe(session.cwd);
  });

  it("is the folder itself, with nothing said of a worktree, when the setting is off", async () => {
    const j = job({ worktree: false });
    const started = await start(j);
    expect(started.cwd).toBe(repo);
    expect(sm.get(started.id).messages[0]).not.toMatch(/worktree/i);
    dirty(started.cwd);
    sm.endTurn(started.id);
    const finished = await started.done;
    expect(finished.cwd).toBe(repo);
    expect(finished).not.toHaveProperty("worktree");
    expect(inbox()).toEqual([]);
  });

  it("does not meet another job's on the same repository", async () => {
    const a = await start(job({ name: "Tidy" }));
    const b = await start(job({ name: "Check" }));
    expect(a.cwd).not.toBe(b.cwd);
    dirty(a.cwd);
    expect(existsSync(path.join(b.cwd, "draft.md"))).toBe(false);
    expect(worktrees()).toBe(3);
    sm.endTurn(b.id);
    expect((await b.done).worktree?.removedAt).toBeGreaterThan(0);
    expect(existsSync(a.cwd)).toBe(true);
    sm.endTurn(a.id);
    await a.done;
  });
});

describe("a run that leaves work behind", () => {
  it("keeps the worktree, and says so in the run and the inbox", async () => {
    const j = job();
    const finished = await run(j, (cwd) => {
      writeFileSync(path.join(cwd, "a.txt"), "a\n");
      git(cwd, "add", ".");
      git(cwd, "commit", "-q", "-m", "a");
      dirty(cwd);
    });
    expect(finished.status).toBe("success");
    expect(getRun(j.id, finished.id)?.worktree?.left).toEqual({ files: 1, commits: 1 });
    expect(existsSync(finished.cwd)).toBe(true);
    expect(inbox()).toMatchObject([
      {
        title: "Job left work behind: Nightly tidy",
        body: `Its worktree was kept, with 1 file not committed and 1 commit not pushed. [Open the run](/jobs/${j.id}/runs/${finished.id})`,
        priority: "warning",
        runId: finished.id,
      },
    ]);
  });

  it("says so in the alert of one that failed, and nowhere when it is to be tried again", async () => {
    const j = job();
    const retried = scheduler.executeJob(j, { suppressFailureAlert: true });
    await vi.waitFor(() => expect(sm.sessions[0]?.messages.length).toBe(1));
    dirty(sm.sessions[0].cwd);
    sm.sessions[0].error?.("CLI crashed");
    const first = await retried;
    expect(first).toMatchObject({ status: "failure", worktree: { left: { files: 1, commits: 0 } } });
    expect(inbox()).toEqual([]);

    // The next attempt starts on none of it.
    const again = await start(j);
    expect(again.cwd).not.toBe(first.cwd);
    expect(existsSync(path.join(again.cwd, "draft.md"))).toBe(false);
    dirty(again.cwd);
    sm.get(again.id).error?.("CLI crashed again");
    await again.done;
    expect(inbox()).toMatchObject([{ title: "Job failed: Nightly tidy", priority: "error" }]);
    expect(inbox()[0].body).toMatch(/CLI crashed again\n\nIts worktree was kept, with 1 file not committed\. \[Open the run\]/);
  });

  it("keeps it for one stopped part way", async () => {
    const j = job();
    const started = await start(j);
    dirty(started.cwd);
    expect(scheduler.stopJob(j.id).status).toBe("stopped");
    const finished = await started.done;
    expect(getRun(j.id, finished.id)).toMatchObject({ status: "stopped", worktree: { left: { files: 1, commits: 0 } } });
    expect(inbox().map((m) => m.title)).toEqual([`Job stopped: ${j.id}`]);
  });
});

describe("a run whose worktree cannot be made", () => {
  it("fails, saying why, with no session and nothing left behind", async () => {
    const j = job();
    git(repo, "remote", "add", "origin", path.join(dir, "gone.git"));
    const finished = await scheduler.triggerJob(j.id);
    expect(sm.sessions).toEqual([]);
    expect(finished.status).toBe("failure");
    expect(finished.error).toMatch(/^Its worktree could not be made: Could not fetch origin in/);
    expect(finished.cwd).toBe(repo);
    expect(getRun(j.id, finished.id)).not.toHaveProperty("worktree");
    expect(worktrees()).toBe(1);
    expect(inbox()).toMatchObject([{ title: "Job failed: Nightly tidy", priority: "error" }]);

    // It holds nothing that would stop the next one.
    git(repo, "remote", "remove", "origin");
    expect((await run(j)).status).toBe("success");
  });

  it("fails when an MCP server it needs is only in the folder", async () => {
    writeFileSync(path.join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { stock: { command: "stock" } } }));
    const j = job({ mcpServers: ["stock"] });
    const finished = await scheduler.triggerJob(j.id);
    expect(finished.status).toBe("failure");
    expect(finished.error).toMatch(/not in its worktree: stock\. The \.mcp\.json that has them is not committed on HEAD/);
    expect(sm.sessions).toEqual([]);
    expect(worktrees()).toBe(1);

    git(repo, "add", ".mcp.json");
    git(repo, "commit", "-q", "-m", "servers");
    expect((await run(j)).status).toBe("success");
  });

  it("can be stopped while it is being made", async () => {
    const j = job();
    const done = scheduler.triggerJob(j.id);
    const stopped = scheduler.stopJob(j.id);
    expect(stopped.status).toBe("stopped");
    // Still git's until it has finished, so nothing else may start.
    await expect(scheduler.executeJob(j)).rejects.toThrow(/job lock/);
    expect((await done).status).toBe("stopped");
    expect(sm.sessions).toEqual([]);
    expect(worktrees()).toBe(1);
    expect(getRun(j.id, stopped.id)).not.toHaveProperty("worktree");
    expect((await run(j)).status).toBe("success");
  });
});

describe("after a restart", () => {
  /** A run the server went down on, with its worktree as `work` left it. */
  async function interrupted(
    work: (cwd: string) => void,
    change: (run: JobRun) => void = () => {},
  ): Promise<{ j: ScheduledJob; id: string }> {
    const j = job();
    const started = await start(j);
    work(started.cwd);
    const [record] = loadRuns(j.id);
    change(record);
    saveRun(record);
    return { j, id: record.id };
  }

  async function restart(j: ScheduledJob, id: string): Promise<JobRun> {
    const next = new JobScheduler(makeSessions() as never);
    next.start();
    next.stop();
    await vi.waitFor(() => {
      const worktree = getRun(j.id, id)?.worktree;
      expect(worktree?.left ?? worktree?.removedAt).toBeTruthy();
    });
    return getRun(j.id, id) as JobRun;
  }

  it("clears away a worktree with nothing in it, and keeps one with work", async () => {
    const clean = await interrupted(() => {});
    const after = await restart(clean.j, clean.id);
    expect(after).toMatchObject({ status: "failure", error: "Server restarted while job was running" });
    expect(after.worktree?.left).toBeUndefined();

    const busy = await interrupted(dirty);
    expect((await restart(busy.j, busy.id)).worktree).toMatchObject({ left: { files: 1, commits: 0 } });
  });

  it("clears away one it was still making", async () => {
    // Half a checkout looks like deleted files, which are nobody's work.
    const { j, id } = await interrupted(
      (cwd) => rmSync(path.join(cwd, "README.md")),
      (record) => Object.assign(record.worktree ?? {}, { base: "", commit: "" }),
    );
    const after = await restart(j, id);
    expect(after.worktree?.left).toBeUndefined();
    expect(existsSync(after.worktree?.path ?? "")).toBe(false);
  });

  it("sees to one whose run had ended", async () => {
    const { j, id } = await interrupted(dirty, (record) => Object.assign(record, { status: "success", completedAt: Date.now() }));
    const after = await restart(j, id);
    expect(after.status).toBe("success");
    expect(after.worktree?.left).toEqual({ files: 1, commits: 0 });
  });
});

describe("what is kept", () => {
  /** Runs that each left work, oldest first, as though they ended an hour ago. */
  async function leave(j: ScheduledJob, times: number): Promise<JobRun[]> {
    const runs: JobRun[] = [];
    for (let i = 0; i < times; i++) {
      const finished = await run(j, dirty);
      const record = getRun(j.id, finished.id) as JobRun;
      record.startedAt = Date.now() - 7_200_000 + i;
      saveRun(record);
      runs.push(record);
    }
    return runs;
  }
  /** Which of the runs still have theirs. A folder on its own says nothing: a
   *  later run takes one that has been cleared away. */
  const there = (runs: JobRun[]) =>
    runs.map((r) => {
      const worktree = getRun(r.jobId, r.id)?.worktree;
      return !!worktree && !worktree.removedAt && existsSync(worktree.path);
    });

  it("is the last five of a job", async () => {
    const j = job();
    const runs = await leave(j, 5);
    expect(new Set(runs.map((r) => r.cwd)).size).toBe(5);
    expect(there(runs)).toEqual([true, true, true, true, true]);
    // A clean run in between makes no difference.
    await run(j);
    expect(there(runs)).toEqual([true, true, true, true, true]);

    await run(j, dirty);
    expect(there(runs)).toEqual([false, true, true, true, true]);
    const gone = getRun(j.id, runs[0].id)?.worktree;
    expect(gone?.removedAt).toBeGreaterThan(0);
    expect(gone?.left, "the run still says what it had left").toEqual({ files: 1, commits: 0 });
  });

  it("never clears away one that somebody has gone on working in", async () => {
    const j = job();
    const runs = await leave(j, 5);
    const settle = (r: JobRun, completedAt: number) => saveRun({ ...(getRun(j.id, r.id) as JobRun), completedAt });
    // The oldest was changed long after its run ended, and the next has a session open.
    settle(runs[0], Date.now() - 3_600_000);
    sm.listActiveSessions.mockReturnValue([{ id: "x", cwd: repo, worktreeCwd: runs[1].cwd }]);
    const sixth = await run(j, dirty);
    const seventh = await run(j, dirty);
    expect(there([...runs, sixth, seventh])).toEqual([true, true, true, true, true, true, true]);

    sm.listActiveSessions.mockReturnValue([]);
    await run(j, dirty);
    expect(there([...runs, sixth, seventh])).toEqual([true, false, false, true, true, true, true]);
  });

  it("stays on record past its job's retention, for as long as it is there", async () => {
    const j = job({ retentionDays: 1 });
    const [kept] = await leave(j, 1);
    const clean = await run(j);
    for (const id of [kept.id, clean.id]) saveRun({ ...(getRun(j.id, id) as JobRun), startedAt: Date.now() - 3 * 86_400_000 });
    pruneAllRuns();
    expect(loadRuns(j.id).map((r) => r.id)).toEqual([kept.id]);

    await scheduler.removeRunWorktree(j.id, kept.id);
    pruneAllRuns();
    expect(loadRuns(j.id)).toEqual([]);
  });

  it("is looked at again when the run is", async () => {
    const j = job();
    const finished = await run(j, dirty);
    git(finished.cwd, "add", ".");
    git(finished.cwd, "commit", "-q", "-m", "finished by hand");
    expect((await scheduler.currentRun(j.id, finished.id))?.worktree?.left).toEqual({ files: 0, commits: 1 });
    expect(getRun(j.id, finished.id)?.worktree?.left).toEqual({ files: 0, commits: 1 });

    git(repo, "worktree", "remove", finished.cwd);
    expect((await scheduler.currentRun(j.id, finished.id))?.worktree?.removedAt).toBeGreaterThan(0);

    const clean = await run(j);
    expect(await scheduler.currentRun(j.id, clean.id)).toEqual(clean);
    expect(await scheduler.currentRun(j.id, "nope")).toBeUndefined();
  });

  it("goes when the user says so, unless Claude is at work in it", async () => {
    const j = job();
    const started = await start(j);
    const runId = loadRuns(j.id)[0].id;
    await expect(scheduler.removeRunWorktree(j.id, runId)).rejects.toThrow("The run is still working in its worktree");
    dirty(started.cwd);
    sm.endTurn(started.id);
    await started.done;

    sm.listActiveSessions.mockReturnValue([
      { id: "elsewhere", cwd: repo },
      { id: "inside", cwd: path.join(started.cwd, "src") },
    ]);
    sm.hibernateSession.mockReturnValueOnce({ ok: false, reason: "Session is still working." });
    await expect(scheduler.removeRunWorktree(j.id, runId)).rejects.toThrow("A session is open in the worktree. Session is still working.");
    expect(existsSync(started.cwd)).toBe(true);

    const after = await scheduler.removeRunWorktree(j.id, runId);
    expect(sm.hibernateSession).toHaveBeenLastCalledWith("inside", { manual: true });
    expect(after.worktree?.removedAt).toBeGreaterThan(0);
    expect(existsSync(started.cwd)).toBe(false);
    expect((await scheduler.removeRunWorktree(j.id, runId)).worktree?.removedAt, "asking twice does no harm").toBe(
      after.worktree?.removedAt,
    );

    const plain = await run(job({ name: "Plain", worktree: false }));
    await expect(scheduler.removeRunWorktree(plain.jobId, plain.id)).rejects.toThrow("This run has no worktree");
  });

  it("goes with the job, and so does one a run was still using", async () => {
    const j = job();
    const kept = await run(j, dirty);
    const started = await start(j);
    dirty(started.cwd);
    deleteJob(j.id);
    await vi.waitFor(() => expect(existsSync(kept.cwd)).toBe(false));
    expect(existsSync(started.cwd), "not from under the run").toBe(true);
    sm.endTurn(started.id);
    await started.done;
    expect(existsSync(started.cwd)).toBe(false);
    expect(worktrees()).toBe(1);
  });
});

describe("saving the setting", () => {
  it("needs a folder in a git repository, asked about when either changes", () => {
    const plain = path.join(dir, "plain");
    mkdirSync(plain);
    expect(() => job({ cwd: plain })).toThrow(/not in a git repository/);
    expect(() => job({ cwd: "" })).toThrow(/needs a working directory/);
    expect(() => job({ worktree: "yes" as never })).toThrow("worktree must be true or false");
    expect(job({ cwd: plain, worktree: false }).worktree).toBe(false);
    expect(job({ cwd: plain, worktree: null as never }).worktree, "left out, as some models do it").toBe(false);

    const j = job();
    expect(() => saveJob({ ...j, cwd: plain })).toThrow(/not in a git repository/);
    // The folder has gone since. The job can still be disabled.
    rmSync(repo, { recursive: true, force: true });
    expect(() => saveJob({ ...j, enabled: false })).not.toThrow();
  });
});
