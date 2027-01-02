// The job routes that know about worktrees, called directly against real
// storage and git, with the scheduler the server would have.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobScheduler } from "@/server/job-scheduler";
import { buildJob, getRun, saveJob, saveRun } from "@/server/job-storage";
import { planJobWorktree } from "@/server/job-worktree";
import { setJobScheduler } from "@/server/singleton";
import type { JobRun, ScheduledJob } from "@/types";
import { makeSessions } from "./support/run-sessions";

const auth = vi.hoisted(() => ({ ok: true }));
vi.mock("@/server/auth", () => ({ validateSession: () => auth.ok }));

let dir: string;
let repo: string;
let prevConfigDir: string | undefined;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd });
}

const req = (url: string, method = "GET", body?: unknown) =>
  new NextRequest(`http://localhost${url}`, {
    method,
    headers: { cookie: "cockpit_session=valid" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  auth.ok = true;
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "cockpit-job-routes-")));
  prevConfigDir = process.env.COCKPIT_CONFIG_DIR;
  process.env.COCKPIT_CONFIG_DIR = path.join(dir, "config");
  repo = path.join(dir, "storefront");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "main\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  setJobScheduler(new JobScheduler(makeSessions() as never));
});

afterEach(() => {
  setJobScheduler(null as never);
  if (prevConfigDir === undefined) delete process.env.COCKPIT_CONFIG_DIR;
  else process.env.COCKPIT_CONFIG_DIR = prevConfigDir;
  rmSync(dir, { recursive: true, force: true });
});

/** A job with a run whose worktree still has a file that was never committed. */
async function jobWithKeptWorktree(): Promise<{ job: ScheduledJob; run: JobRun }> {
  const job = buildJob({ name: "Tidy", schedules: [{ type: "simple", frequency: "daily" }], prompt: "p", cwd: repo, worktree: true });
  saveJob(job);
  const plan = await planJobWorktree(job, "0123abcd-run");
  await plan.make();
  writeFileSync(path.join(plan.cwd, "draft.md"), "draft\n");
  const run: JobRun = {
    id: "r1",
    jobId: job.id,
    sessionId: "s1",
    status: "success",
    startedAt: Date.now(),
    toolsUsed: [],
    messageCount: 0,
    prompt: "p",
    cwd: plan.cwd,
    worktree: { ...plan.worktree, left: { files: 9, commits: 0 } },
  };
  saveRun(run);
  return { job, run };
}

describe("GET /api/jobs/worktree", () => {
  it("says whether a folder's runs can have one, and what it would start from", async () => {
    const { GET } = await import("@/app/api/jobs/worktree/route");
    const ask = async (cwd: string) => (await GET(req(`/api/jobs/worktree?cwd=${encodeURIComponent(cwd)}`))).json();
    expect(await ask(repo)).toEqual({ available: true, base: "HEAD" });
    expect(await ask(dir)).toMatchObject({ available: false, problem: expect.stringContaining("not in a git repository") });
    expect((await GET(req("/api/jobs/worktree"))).status).toBe(200);
    auth.ok = false;
    expect((await GET(req("/api/jobs/worktree"))).status).toBe(401);
  });
});

describe("a run's kept worktree over the API", () => {
  it("is described as it is now, counted on its job, and removed when asked", async () => {
    const { job, run } = await jobWithKeptWorktree();
    const runRoute = await import("@/app/api/jobs/[id]/runs/[runId]/route");
    const worktreeRoute = await import("@/app/api/jobs/[id]/runs/[runId]/worktree/route");
    const jobRoute = await import("@/app/api/jobs/[id]/route");
    const jobsRoute = await import("@/app/api/jobs/route");
    const at = { params: Promise.resolve({ id: job.id, runId: run.id }) };

    // Nine files were recorded, and there is one.
    const shown = await (await runRoute.GET(req("/"), at)).json();
    expect(shown.run.worktree.left).toEqual({ files: 1, commits: 0 });
    expect(await (await jobRoute.GET(req("/"), at)).json()).toMatchObject({ job: { id: job.id }, keptWorktrees: 1 });
    expect((await (await jobsRoute.GET(req("/"))).json()).jobs[0]).toMatchObject({ lastRunStatus: "success", keptWorktrees: 1 });

    const removed = await worktreeRoute.DELETE(req("/", "DELETE"), at);
    expect(removed.status).toBe(200);
    expect((await removed.json()).run.worktree.removedAt).toBeGreaterThan(0);
    expect(existsSync(run.cwd)).toBe(false);
    expect(getRun(job.id, run.id)?.worktree?.removedAt).toBeGreaterThan(0);
    expect((await (await jobsRoute.GET(req("/"))).json()).jobs[0].keptWorktrees).toBe(0);
  });

  it("answers for a run without one, without a scheduler, and without a login", async () => {
    const { job } = await jobWithKeptWorktree();
    const { DELETE } = await import("@/app/api/jobs/[id]/runs/[runId]/worktree/route");
    const { GET } = await import("@/app/api/jobs/[id]/runs/[runId]/route");
    const at = (runId: string) => ({ params: Promise.resolve({ id: job.id, runId }) });
    const none = await DELETE(req("/", "DELETE"), at("nope"));
    expect(none.status).toBe(409);
    expect((await none.json()).error).toBe("This run has no worktree");
    expect((await GET(req("/"), at("nope"))).status).toBe(404);

    setJobScheduler(null as never);
    expect((await DELETE(req("/", "DELETE"), at("r1"))).status).toBe(503);
    expect((await (await GET(req("/"), at("r1"))).json()).run.worktree.left.files).toBe(9);
    auth.ok = false;
    expect((await DELETE(req("/", "DELETE"), at("r1"))).status).toBe(401);
  });
});

describe("saving a job with a worktree", () => {
  it("is refused with the reason for a folder that cannot have one", async () => {
    const { POST } = await import("@/app/api/jobs/route");
    const { PUT } = await import("@/app/api/jobs/[id]/route");
    const body = { name: "Tidy", prompt: "p", schedules: [{ type: "simple", frequency: "daily" }], cwd: dir, worktree: true };
    const refused = await POST(req("/api/jobs", "POST", body));
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toMatch(/not in a git repository/);

    const made = await POST(req("/api/jobs", "POST", { ...body, cwd: repo }));
    expect(made.status).toBe(201);
    const { job } = await made.json();
    expect(job.worktree).toBe(true);
    const at = { params: Promise.resolve({ id: job.id }) };
    expect((await PUT(req("/", "PUT", { cwd: dir }), at)).status).toBe(400);
    const off = await PUT(req("/", "PUT", { cwd: dir, worktree: false }), at);
    expect((await off.json()).job).toMatchObject({ cwd: dir, worktree: false });
  });
});
