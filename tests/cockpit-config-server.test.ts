import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

process.env.COCKPIT_CONFIG_DIR = mkdtempSync(join(tmpdir(), "cockpit-test-"));
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "claude-test-"));

vi.mock("@/server/singleton", () => ({
  getJobScheduler: vi.fn(),
  // update_settings wakes the workflow engine; there is none in these tests.
  getWorkflowEngine: vi.fn(() => null),
  // mcp-discovery's runtime-servers source; get_job_options reaches it.
  getSessionManager: vi.fn(() => ({ getKnownMcpServers: () => ["runtime-seen-server"] })),
}));

import { setDefaults } from "@/server/defaults";
import { getInboxMessages } from "@/server/inbox";
import { readIssuePlan } from "@/server/issue-plan";
import {
  answerIssueQuestions,
  buildProject,
  getIssue,
  getProject,
  loadIssues,
  loadProjects,
  saveIssue,
  saveProject,
} from "@/server/issue-storage";
import { saveRun } from "@/server/job-storage";
import { CockpitMcpServer } from "@/server/mcp/cockpit-config-server";
import { writeMcpConfigFile } from "@/server/mcp/config-file";
import {
  clearToken,
  registerAuthToken,
  registerRunContext,
  registerSessionContext,
  registerWorkflowRunContext,
  registerWorkingDir,
} from "@/server/mcp/run-context";
import { setNotificationSettings } from "@/server/notification-settings";
import { getJobScheduler } from "@/server/singleton";
import { setProjectWorkflow, workflowForProject } from "@/server/workflow-storage";
import type { Issue, Project } from "@/types";
import { ISSUE_STATUSES } from "@/types";

/** A git repository with something committed. */
function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "cockpit-test-repo-"));
  writeFileSync(join(repo, "README.md"), "hello\n");
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "."],
    ["commit", "-q", "-m", "init"],
  ]) {
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo });
  }
  return repo;
}

const HOST = "127.0.0.1";
let server: CockpitMcpServer;
let baseUrl: string;
let token: string;

beforeAll(async () => {
  server = new CockpitMcpServer();
  await server.start(HOST, 0);
  baseUrl = server.getUrl(HOST);
  token = "test-token-abc123";
  registerAuthToken(token);
  // issuesEnabled defaults to false (see defaults.ts); the rest of this file
  // predates the toggle and exercises the issue tools assuming they're on, so
  // this turns it on for the whole suite. The "issuesEnabled gate" describe
  // block below is the one place that flips it off, and restores it after.
  setDefaults({ issuesEnabled: true });
});

afterAll(async () => {
  await server.stop();
});

async function mcpPost(body: unknown, authToken = token): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    const match = text.match(/^data: (.+)$/m);
    if (match) {
      try {
        parsed = JSON.parse(match[1]);
      } catch {
        parsed = text;
      }
    }
  }
  return { status: res.status, body: parsed };
}

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const res = await mcpPost({
    jsonrpc: "2.0",
    id: Math.floor(Math.random() * 10000),
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(res.status).toBe(200);
  return (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text;
}

async function callToolParsed(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const text = await callTool(name, args);
  return JSON.parse(text as string);
}

/** Like callToolParsed, but as an explicit caller other than the default
 *  assistant token — for proving job/session callers reach the same tools. */
async function callToolAsParsed(authToken: string, name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  const res = await mcpPost(
    { jsonrpc: "2.0", id: Math.floor(Math.random() * 100000), method: "tools/call", params: { name, arguments: args } },
    authToken,
  );
  const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
  return JSON.parse(text as string);
}

describe("cockpit-config MCP server (in-process HTTP)", () => {
  it("rejects request with no token", async () => {
    const res = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, "");
    expect(res.status).toBe(401);
  });

  it("rejects request with invalid token", async () => {
    const res = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, "invalid-token-xyz");
    expect(res.status).toBe(401);
  });

  // The file holds the session's token, so it goes as soon as the CLI it was
  // written for has read it and connected, and not because anybody else called.
  it("removes a session's config file on its first request", async () => {
    const owner = "c0ffee00c0ffee00-first-request";
    registerSessionContext(owner, "session-first-request", "First Request");
    const file = writeMcpConfigFile(baseUrl, owner);
    try {
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
      expect((await mcpPost(list)).status).toBe(200);
      expect((await mcpPost(list, "c0ffee00c0ffee00-somebody-else")).status).toBe(401);
      expect(existsSync(file)).toBe(true);

      expect((await mcpPost(list, owner)).status).toBe(200);
      expect(existsSync(file)).toBe(false);
      // The token itself still works: the CLI goes on using it.
      expect((await mcpPost(list, owner)).status).toBe(200);
    } finally {
      rmSync(file, { force: true });
      clearToken(owner);
    }
  });

  it("returns 404 for non-/mcp paths", async () => {
    const res = await fetch(`${baseUrl}/other`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(404);
  });

  it("returns 404 for GET requests", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(404);
  });

  it("responds to initialize", async () => {
    const res = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
    });
    expect(res.status).toBe(200);
    const body = res.body as { result?: { serverInfo?: { name?: string } } };
    expect(body.result?.serverInfo?.name).toBe("cockpit-config");
  });

  it("tools/list returns all expected tool names", async () => {
    const res = await mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(res.status).toBe(200);
    const body = res.body as { result?: { tools: { name: string }[] } };
    const names = (body.result?.tools ?? []).map((t) => t.name).sort();
    for (const name of [
      "list_jobs",
      "get_job",
      "create_job",
      "update_job",
      "delete_job",
      "get_settings",
      "update_settings",
      "list_providers",
      "add_provider",
      "update_provider",
      "delete_provider",
      "list_mcp_servers",
      "get_mcp_server",
      "save_mcp_server",
      "delete_mcp_server",
      "get_notification_settings",
      "update_notification_settings",
      "list_notification_providers",
      "add_notification_provider",
      "update_notification_provider",
      "delete_notification_provider",
      "run_job",
      "stop_job",
      "list_running_jobs",
      "get_job_transcript",
      // Phase 2.3: the native issue tracker, scoped to assistant/job/session
      // alike (unlike add_inbox_message below), so the assistant sees these too.
      "list_projects",
      "create_project",
      "list_issues",
      "get_issue",
      "create_issue",
      "update_issue",
      "reorder_issue",
      "reorder_issue_statuses",
      "add_issue_comment",
      "add_issue_questions",
      "add_issue_attachment",
      "set_issue_plan",
      "get_issue_plan",
      "list_workflows",
      "get_workflow",
      "update_workflow",
    ]) {
      expect(names).toContain(name);
    }
    // The job/session-only tools are the mirror image: the assistant must not
    // see them, proven directly rather than merely absent-from-the-list-above.
    expect(names).not.toContain("add_inbox_message");
    expect(names).not.toContain("list_notify_targets");
    // No delete-shaped tool exists for issues or projects, anywhere in the
    // advertised list — Cancelled is a status, and deleting a project stays
    // UI-only (see issue-storage.ts's deleteProject comment).
    expect(names).not.toContain("delete_issue");
    expect(names).not.toContain("delete_project");
  });

  describe("jobs", () => {
    it("list_jobs returns empty array initially", async () => {
      const result = await callToolParsed("list_jobs");
      expect(Array.isArray(result)).toBe(true);
    });

    it("create_job writes via job-storage", async () => {
      const result = (await callToolParsed("create_job", {
        name: "test-job",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "run tests",
        cwd: "/tmp",
      })) as { created: { name: string; id: string } };
      expect(result.created.name).toBe("test-job");
      expect(result.created.id).toBeDefined();
    });

    it("create_job stores the pty runtime when none is given, and keeps one that is", async () => {
      const base = { schedules: [{ type: "simple", frequency: "hourly" }], prompt: "p", cwd: "/tmp" };
      const plain = (await callToolParsed("create_job", { ...base, name: "runtime-default" })) as { created: { runtime?: string } };
      const stream = (await callToolParsed("create_job", { ...base, name: "runtime-stream", runtime: "stream" })) as {
        created: { runtime?: string };
      };

      expect(plain.created.runtime).toBe("pty");
      expect(stream.created.runtime).toBe("stream");
    });

    it("create_job and update_job set up one job waiting on another, and refuse a loop", async () => {
      const base = { schedules: [{ type: "simple", frequency: "hourly" }], prompt: "p", cwd: "/tmp" };
      const first = (await callToolParsed("create_job", { ...base, name: "chain-first" })) as { created: { id: string } };
      const second = (await callToolParsed("create_job", {
        ...base,
        name: "chain-second",
        schedules: [{ type: "afterJobs", jobIds: [first.created.id] }],
      })) as { created: { id: string; schedules: unknown } };
      expect(second.created.schedules).toEqual([{ type: "afterJobs", jobIds: [first.created.id] }]);

      const loop = (await callToolParsed("update_job", {
        id: first.created.id,
        schedules: [{ type: "afterJobs", jobIds: [second.created.id] }],
      })) as { error?: string };
      expect(loop.error).toMatch(/loop/);
      const kept = (await callToolParsed("get_job", { id: first.created.id })) as { schedules: unknown };
      expect(kept.schedules).toEqual(base.schedules);
    });

    it("list_jobs returns the created job", async () => {
      const result = (await callToolParsed("list_jobs")) as { name: string }[];
      expect(Array.isArray(result)).toBe(true);
      expect(result.some((j) => j.name === "test-job")).toBe(true);
    });

    it("get_job returns job by id", async () => {
      const jobs = (await callToolParsed("list_jobs")) as { id: string; name: string }[];
      const job = jobs.find((j) => j.name === "test-job")!;
      const result = (await callToolParsed("get_job", { id: job.id })) as { name: string };
      expect(result.name).toBe("test-job");
    });

    it("get_job returns error for unknown id", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "get_job", arguments: { id: "nonexistent" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("not found");
    });

    it("update_job modifies the job", async () => {
      const jobs = (await callToolParsed("list_jobs")) as { id: string; name: string }[];
      const job = jobs.find((j) => j.name === "test-job")!;
      const result = (await callToolParsed("update_job", { id: job.id, name: "updated-job" })) as { after: { name: string } };
      expect(result.after.name).toBe("updated-job");
    });

    it("update_job replaces schedules", async () => {
      const jobs = (await callToolParsed("list_jobs")) as { id: string; name: string }[];
      const job = jobs.find((j) => j.name === "updated-job")!;
      const result = (await callToolParsed("update_job", {
        id: job.id,
        schedules: [{ type: "simple", frequency: "daily", time: "05:00" }],
      })) as { after: { schedules: { time?: string }[] } };
      expect(result.after.schedules?.[0]?.time).toBe("05:00");
    });

    it("update_job returns error for unknown id", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "update_job", arguments: { id: "nonexistent" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("not found");
    });

    it("create_job persists every field its schema advertises", async () => {
      // The regression this guards: create_job documented nineteen fields and
      // assigned five, so a job the assistant made came out with no tool
      // access, no inbox output and no notification providers, silently. The
      // list is read off tools/list rather than hardcoded, so a field added to
      // the schema and forgotten in the handler fails here.
      const listed = await mcpPost({ jsonrpc: "2.0", id: 42, method: "tools/list", params: {} });
      const schema = (
        (listed.body as { result?: { tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[] } })?.result?.tools ??
        []
      ).find((t) => t.name === "create_job");
      const advertised = Object.keys(schema?.inputSchema.properties ?? {});
      expect(advertised.length).toBeGreaterThan(15);

      const sent: Record<string, unknown> = {
        name: "fully-specified",
        schedules: [{ type: "simple", frequency: "daily", time: "17:00" }],
        prompt: "Scrape the forecast.",
        cwd: makeRepo(),
        enabled: false,
        model: "claude-opus-5",
        contextSize: "1m",
        thinkingLevel: "max",
        bypassPermissions: true,
        sandbox: true,
        worktree: true,
        maxDurationMinutes: 45,
        maxRetries: 3,
        retentionDays: 30,
        skipIfMissed: true,
        inboxOutput: true,
        runtime: "pty",
        allowedTools: ["WebFetch"],
        mcpServers: ["graphene"],
        mcpToolFilters: { graphene: ["status"] },
        notifyProviders: ["ntfy-provider-id"],
      };
      // Every advertised field must be exercised, or the test would pass while
      // ignoring the one that regressed.
      expect(Object.keys(sent).sort()).toEqual(advertised.sort());

      const created = (await callToolParsed("create_job", sent)) as { created: Record<string, unknown> };
      const id = created.created.id as string;
      const stored = (await callToolParsed("get_job", { id })) as Record<string, unknown>;

      for (const [key, value] of Object.entries(sent)) {
        expect(stored[key], `create_job dropped "${key}"`).toEqual(value);
      }

      await callToolParsed("delete_job", { id });
    });

    it("create_job applies the same safety defaults as the REST route", async () => {
      const created = (await callToolParsed("create_job", {
        name: "bare-minimum",
        schedules: [{ type: "simple", frequency: "daily", time: "09:00" }],
        prompt: "Do a thing.",
      })) as { created: Record<string, unknown> };

      // An unbounded job is the dangerous default; the others just match the UI.
      expect(created.created.maxDurationMinutes).toBe(30);
      expect(created.created.retentionDays).toBe(90);
      expect(created.created.bypassPermissions).toBe(false);
      expect(created.created.sandbox).toBe(false);
      expect(created.created.worktree).toBe(false);
      expect(created.created.inboxOutput).toBe(false);
      expect(created.created.skipIfMissed).toBe(false);
      expect(created.created.enabled).toBe(true);

      await callToolParsed("delete_job", { id: created.created.id as string });
    });

    it("create_job rejects a malformed schedule with a readable error instead of storing a never-firing job", async () => {
      const cases = [{ type: "cron", expression: "banana * * * *" }, { type: "simple", frequency: "fortnightly" }, { type: "yearly" }];
      for (const schedule of cases) {
        const result = (await callToolParsed("create_job", {
          name: "bad-schedule-job",
          schedules: [schedule],
          prompt: "p",
          cwd: "/tmp",
        })) as { error?: string };
        expect(result.error, JSON.stringify(schedule)).toBeTruthy();
      }
      const jobs = (await callToolParsed("list_jobs")) as { name: string }[];
      expect(jobs.some((j) => j.name === "bad-schedule-job")).toBe(false);
    });

    it("gives a job's runs a worktree only where one can be made, and says why not", async () => {
      const repo = makeRepo();
      const plain = mkdtempSync(join(tmpdir(), "cockpit-test-plain-"));
      const base = { name: "tidy", schedules: [{ type: "simple", frequency: "daily" }], prompt: "p" };

      const options = async (cwd?: string) => (await callToolParsed("get_job_options", cwd ? { cwd } : {})) as Record<string, unknown>;
      expect((await options(repo)).worktree).toEqual({ available: true, base: "HEAD" });
      expect((await options(plain)).worktree).toMatchObject({ available: false });
      expect(await options()).not.toHaveProperty("worktree");
      expect((await options()).defaults).toMatchObject({ worktree: false });

      const refused = (await callToolParsed("create_job", { ...base, cwd: plain, worktree: true })) as { error?: string };
      expect(refused.error).toMatch(/not in a git repository/);

      const { created } = (await callToolParsed("create_job", { ...base, cwd: plain })) as { created: { id: string } };
      const alone = (await callToolParsed("update_job", { id: created.id, worktree: true })) as { error?: string };
      expect(alone.error).toMatch(/not in a git repository/);
      const both = (await callToolParsed("update_job", { id: created.id, worktree: true, cwd: repo })) as {
        after: Record<string, unknown>;
      };
      expect(both.after).toMatchObject({ worktree: true, cwd: repo });
      await callToolParsed("delete_job", { id: created.id });
    });

    it("create_job refuses to make a job with no name, schedule or prompt", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: { name: "create_job", arguments: { cwd: "/tmp" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      const parsed = JSON.parse(text);
      expect(parsed.error).toContain("Missing required field");
      expect(parsed.error).toContain("name");
      expect(parsed.error).toContain("schedules");
      expect(parsed.error).toContain("prompt");
    });

    it("update_job discards fields outside its schema", async () => {
      const jobs = (await callToolParsed("list_jobs")) as { id: string; name: string }[];
      const job = jobs.find((j) => j.name === "updated-job")!;
      const result = (await callToolParsed("update_job", {
        id: job.id,
        prompt: "kept",
        // Both have been seen invented by the agent alongside the real fields.
        // A wholesale spread of args wrote them onto the job.
        schedule: JSON.stringify({ type: "simple", frequency: "weekly" }),
        cron: "0 7 * * 5",
      })) as { after: Record<string, unknown> };
      expect(result.after.prompt).toBe("kept");
      expect(result.after).not.toHaveProperty("schedule");
      expect(result.after).not.toHaveProperty("cron");
      expect(result.after.id).toBe(job.id);

      // normalizeJob strips a legacy singular `schedule` on read, so `schedule`
      // alone cannot tell a dropped write from a masked one. `cron` is not a
      // field it knows about, so its absence after a reload proves the write
      // path discarded it.
      const reloaded = (await callToolParsed("get_job", { id: job.id })) as Record<string, unknown>;
      expect(reloaded).not.toHaveProperty("cron");
      expect(reloaded.prompt).toBe("kept");
    });

    it("delete_job removes the job", async () => {
      const jobs = (await callToolParsed("list_jobs")) as { id: string; name: string }[];
      const job = jobs.find((j) => j.name === "updated-job")!;
      const result = (await callToolParsed("delete_job", { id: job.id })) as { deleted: { name: string } };
      expect(result.deleted.name).toBe("updated-job");
      const after = (await callToolParsed("list_jobs")) as { name: string }[];
      expect(after.some((j) => j.name === "updated-job")).toBe(false);
    });

    it("delete_job returns error for unknown id", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "delete_job", arguments: { id: "nonexistent" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("not found");
    });
  });

  describe("job tools (run_job / list_running_jobs / batch)", () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("run_job started", async () => {
      const stubScheduler = {
        getRunningJobs: () => new Map(),
        triggerJob: vi.fn(() => new Promise(() => {})),
      };
      vi.mocked(getJobScheduler).mockReturnValue(stubScheduler as never);

      const created = (await callToolParsed("create_job", {
        name: "run-test-job",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "echo hello",
        cwd: "/tmp",
      })) as { created: { id: string; name: string } };

      const result = (await callToolParsed("run_job", { id: created.created.id })) as { results: { id: string; status: string }[] };
      expect(result.results[0].status).toBe("started");
      expect(stubScheduler.triggerJob).toHaveBeenCalledWith(created.created.id);
    });

    it("run_job not_found", async () => {
      vi.mocked(getJobScheduler).mockReturnValue({
        getRunningJobs: () => new Map(),
        triggerJob: vi.fn(),
      } as never);

      const result = (await callToolParsed("run_job", { id: "nonexistent-id" })) as { results: { id: string; status: string }[] };
      expect(result.results[0].status).toBe("not_found");
    });

    it("run_job already_running", async () => {
      const runningMap = new Map();
      runningMap.set("running-job-id", { jobId: "running-job-id" });
      vi.mocked(getJobScheduler).mockReturnValue({
        getRunningJobs: () => runningMap,
        triggerJob: vi.fn(),
      } as never);

      const created = (await callToolParsed("create_job", {
        name: "already-running-test",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "echo hello",
        cwd: "/tmp",
      })) as { created: { id: string; name: string } };
      runningMap.set(created.created.id, { jobId: created.created.id });

      const result = (await callToolParsed("run_job", { id: created.created.id })) as { results: { id: string; status: string }[] };
      expect(result.results[0].status).toBe("already_running");
    });

    it("run_job no scheduler", async () => {
      vi.mocked(getJobScheduler).mockReturnValue(null as never);

      const result = (await callToolParsed("run_job", { id: "any-id" })) as { results: { id: string; status: string }[] };
      expect(result.results[0].status).toBe("scheduler not available");
    });

    it("run_job batch ids", async () => {
      const stubScheduler = {
        getRunningJobs: () => new Map(),
        triggerJob: vi.fn(() => new Promise(() => {})),
      };
      vi.mocked(getJobScheduler).mockReturnValue(stubScheduler as never);

      const a = (await callToolParsed("create_job", {
        name: "batch-run-a",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "echo a",
        cwd: "/tmp",
      })) as { created: { id: string } };
      const b = (await callToolParsed("create_job", {
        name: "batch-run-b",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "echo b",
        cwd: "/tmp",
      })) as { created: { id: string } };

      const result = (await callToolParsed("run_job", { ids: [a.created.id, "nonexistent", b.created.id] })) as {
        results: { id: string; status: string }[];
      };
      expect(result.results).toHaveLength(3);
      expect(result.results[0].status).toBe("started");
      expect(result.results[1].status).toBe("not_found");
      expect(result.results[2].status).toBe("started");
    });

    it("run_job no id provided", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "run_job", arguments: {} },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("no job id provided");
    });

    it("list_running_jobs empty", async () => {
      vi.mocked(getJobScheduler).mockReturnValue({
        getRunningJobs: () => new Map(),
      } as never);

      const result = (await callToolParsed("list_running_jobs")) as { running: unknown[]; count: number };
      expect(result.running).toHaveLength(0);
      expect(result.count).toBe(0);
    });

    it("list_running_jobs populated", async () => {
      vi.mocked(getJobScheduler).mockReturnValue({
        getRunningJobs: () =>
          new Map([
            [
              "job-1",
              {
                id: "run-1",
                jobId: "job-1",
                sessionId: "session-1",
                status: "running",
                startedAt: Date.now() - 5000,
                toolsUsed: [{ name: "Read" }],
                messageCount: 3,
              },
            ],
          ]),
      } as never);

      const result = (await callToolParsed("list_running_jobs")) as {
        running: { jobId: string; name: string; runId: string; sessionId: string; elapsedMs: number }[];
        count: number;
      };
      expect(result.count).toBe(1);
      expect(result.running[0].runId).toBe("run-1");
      expect(result.running[0].sessionId).toBe("session-1");
      expect(result.running[0].elapsedMs).toBeGreaterThanOrEqual(0);
    });

    it("list_running_jobs no scheduler", async () => {
      vi.mocked(getJobScheduler).mockReturnValue(null as never);

      const result = (await callToolParsed("list_running_jobs")) as { running: unknown[]; count: number; note: string };
      expect(result.running).toHaveLength(0);
      expect(result.count).toBe(0);
      expect(result.note).toContain("scheduler not available");
    });

    it("stop_job returns stopped record for a running job", async () => {
      const stopJob = vi.fn(() => ({
        jobId: "job-1",
        id: "run-1",
        status: "stopped",
        startedAt: Date.now() - 5000,
        durationMs: 5000,
        messageCount: 3,
        toolsUsed: [{ name: "Read" }],
      }));
      vi.mocked(getJobScheduler).mockReturnValue({
        stopJob,
      } as never);

      const result = (await callToolParsed("stop_job", { id: "job-1" })) as {
        status: string;
        jobId: string;
        runId: string;
      };
      expect(result.status).toBe("stopped");
      expect(result.jobId).toBe("job-1");
      expect(result.runId).toBe("run-1");
    });

    it("stop_job returns error when job is not running", async () => {
      vi.mocked(getJobScheduler).mockReturnValue({
        stopJob: vi.fn(() => {
          throw new Error("Job is not currently running");
        }),
      } as never);

      const result = (await callToolParsed("stop_job", { id: "not-running" })) as { error: string };
      expect(result.error).toContain("Job is not currently running");
    });

    it("stop_job returns error for missing id", async () => {
      const result = (await callToolParsed("stop_job", {})) as { error: string };
      expect(result.error).toContain("no job id provided");
    });

    it("stop_job returns error when no scheduler", async () => {
      vi.mocked(getJobScheduler).mockReturnValue(null as never);

      const result = (await callToolParsed("stop_job", { id: "any" })) as { error: string };
      expect(result.error).toContain("scheduler not available");
    });

    it("delete_job batch", async () => {
      const a = (await callToolParsed("create_job", {
        name: "batch-del-a",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "echo a",
        cwd: "/tmp",
      })) as { created: { id: string } };
      const b = (await callToolParsed("create_job", {
        name: "batch-del-b",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "echo b",
        cwd: "/tmp",
      })) as { created: { id: string } };

      const result = (await callToolParsed("delete_job", { ids: [a.created.id, "nonexistent", b.created.id] })) as {
        results: { id: string; deleted?: boolean; error?: string }[];
      };
      expect(result.results).toHaveLength(3);
      expect(result.results[0].deleted).toBe(true);
      expect(result.results[1].error).toContain("not found");
      expect(result.results[2].deleted).toBe(true);
    });

    it("update_job batch", async () => {
      const a = (await callToolParsed("create_job", {
        name: "batch-upd-a",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "echo a",
        cwd: "/tmp",
      })) as { created: { id: string } };
      const b = (await callToolParsed("create_job", {
        name: "batch-upd-b",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "echo b",
        cwd: "/tmp",
      })) as { created: { id: string } };

      const result = (await callToolParsed("update_job", {
        updates: [
          { id: a.created.id, enabled: false },
          { id: "nonexistent", name: "x" },
          { id: b.created.id, name: "renamed-b" },
        ],
      })) as { results: { id: string; before?: Record<string, unknown>; after?: Record<string, unknown>; error?: string }[] };
      expect(result.results).toHaveLength(3);
      expect(result.results[0].after).toBeDefined();
      expect((result.results[0].after as { enabled: boolean }).enabled).toBe(false);
      expect(result.results[1].error).toContain("not found");
      expect((result.results[2].after as { name: string }).name).toBe("renamed-b");
    });

    it("update_job batch discards fields outside its schema", async () => {
      const a = (await callToolParsed("create_job", {
        name: "batch-strip-a",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "echo a",
        cwd: "/tmp",
      })) as { created: { id: string } };

      const result = (await callToolParsed("update_job", {
        updates: [{ id: a.created.id, name: "batch-strip-renamed", cron: "0 7 * * 5", schedule: "{}" }],
      })) as { results: { after?: Record<string, unknown> }[] };
      const after = result.results[0].after as Record<string, unknown>;
      expect(after.name).toBe("batch-strip-renamed");
      expect(after).not.toHaveProperty("cron");
      expect(after).not.toHaveProperty("schedule");

      const reloaded = (await callToolParsed("get_job", { id: a.created.id })) as Record<string, unknown>;
      expect(reloaded).not.toHaveProperty("cron");
    });
  });

  describe("scheduled-job confinement", () => {
    const RUN_TOKEN = "run-token-for-job-xyz";

    beforeAll(() => {
      registerRunContext(RUN_TOKEN, { jobId: "job-xyz", jobName: "Tech roundup", runId: "run-1" });
    });

    async function asJob(name: string, args: Record<string, unknown> = {}) {
      const res = await mcpPost({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, RUN_TOKEN);
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      return JSON.parse(text);
    }

    it("shows a job its scoped tools (add_inbox_message, list_notify_targets, and the issue tools), and hides them from everyone else", async () => {
      const jobList = await mcpPost({ jsonrpc: "2.0", id: 8, method: "tools/list", params: {} }, RUN_TOKEN);
      const jobTools = ((jobList.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name);
      expect(jobTools).toEqual([
        "add_inbox_message",
        "list_notify_targets",
        "list_projects",
        "create_project",
        "list_issues",
        "get_issue",
        "create_issue",
        "update_issue",
        "reorder_issue",
        "reorder_issue_statuses",
        "add_issue_comment",
        "add_issue_questions",
        "add_issue_attachment",
        "set_issue_plan",
        "get_issue_plan",
      ]);

      const adminList = await mcpPost({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} });
      const adminTools = ((adminList.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name);
      expect(adminTools).toContain("delete_job");
      expect(adminTools).not.toContain("add_inbox_message");
      expect(adminTools).not.toContain("list_notify_targets");
    });

    it("refuses a config tool even though the job named it directly", async () => {
      // The filtered list is not the boundary: a model can name a tool it was
      // never shown, so the call itself has to be refused too, through the
      // same scope map (TOOL_SCOPES) that filtered tools/list.
      for (const tool of ["delete_job", "list_providers", "update_settings", "get_job_transcript"]) {
        const out = await asJob(tool, { id: "job-xyz" });
        expect(out.error).toContain("only available to: assistant");
      }
      expect(vi.mocked(getJobScheduler)).not.toHaveBeenCalled();
    });

    it("delivers a message attributed to the job that called it", async () => {
      const out = await asJob("add_inbox_message", { title: "Roundup", body: "# Findings\n\nLots of them.", priority: "warning" });
      expect(out.delivered).toBe(true);
      expect(typeof out.id).toBe("string");
      // No provider configured for this run and no explicit notifyProviders,
      // so nothing is attempted — but the response shape still reports it,
      // which is the whole point of 1.6 (report what was actually sent).
      expect(out.notified).toEqual([]);
      expect(out.skipped).toBeUndefined();

      const delivered = getInboxMessages().find((m) => m.title === "Roundup");
      expect(delivered?.jobId).toBe("job-xyz");
      expect(delivered?.jobName).toBe("Tech roundup");
      expect(delivered?.runId).toBe("run-1");
      expect(delivered?.sessionId).toBeUndefined();
    });

    it("returns a readable error the model can retry on, rather than dropping the report", async () => {
      const out = await asJob("add_inbox_message", { title: "  ", body: "text" });
      expect(out.error).toContain("title and body");
    });

    it("refuses the inbox tool (and list_notify_targets) when the caller is the assistant, not a job or session", async () => {
      for (const name of ["add_inbox_message", "list_notify_targets"]) {
        const res = await mcpPost({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name, arguments: { title: "t", body: "b" } },
        });
        const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
        expect(JSON.parse(text).error).toBe(`${name} is only available to: job, session, workflow`);
      }
    });
  });

  describe("session confinement", () => {
    const SESSION_TOKEN = "session-token-for-my-session";
    const SESSION_ID = "session-abc-123";
    const SESSION_NAME = "My Working Session";

    beforeAll(() => {
      registerSessionContext(SESSION_TOKEN, SESSION_ID, SESSION_NAME);
    });

    // dispatchNotification fires a real (fire-and-forget, uncounted) fetch to
    // 127.0.0.1:1 for any enabled provider below, which fails fast (nothing
    // listens there) without being awaited — deliberately not stubbed, because
    // globalThis.fetch is also what mcpPost uses to reach the MCP server under
    // test, so mocking it here would intercept the test's own HTTP calls, not
    // just dispatchNotification's. The "notified"/"skipped" outcome the tool
    // reports is computed synchronously before that fetch even starts, so it
    // is unaffected either way.

    async function asSession(name: string, args: Record<string, unknown> = {}) {
      const res = await mcpPost({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name, arguments: args } }, SESSION_TOKEN);
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      return JSON.parse(text);
    }

    it("shows a session its scoped tools — inbox, the job suite (user decision 2026-08-08), and the issue tools", async () => {
      const sessionList = await mcpPost({ jsonrpc: "2.0", id: 22, method: "tools/list", params: {} }, SESSION_TOKEN);
      const sessionTools = ((sessionList.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name);
      expect(sessionTools).toEqual([
        "list_jobs",
        "get_job",
        "get_job_options",
        "create_job",
        "update_job",
        "delete_job",
        "run_job",
        "stop_job",
        "list_running_jobs",
        "add_inbox_message",
        "list_notify_targets",
        "get_job_transcript",
        "list_projects",
        "create_project",
        "list_issues",
        "get_issue",
        "create_issue",
        "update_issue",
        "reorder_issue",
        "reorder_issue_statuses",
        "add_issue_comment",
        "add_issue_questions",
        "add_issue_attachment",
        "set_issue_plan",
        "get_issue_plan",
        "list_workflows",
        "get_workflow",
        "update_workflow",
        "delete_workflow",
        "list_reusable_workflows",
        "get_reusable_workflow",
        "update_reusable_workflow",
        "delete_reusable_workflow",
      ]);
    });

    it("refuses config tools (providers, settings, mcp-servers), both by absence and by call", async () => {
      const list = await mcpPost({ jsonrpc: "2.0", id: 23, method: "tools/list", params: {} }, SESSION_TOKEN);
      const names = ((list.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name);
      for (const tool of ["list_providers", "update_settings", "save_mcp_server", "delete_provider"]) {
        expect(names).not.toContain(tool);
        const out = await asSession(tool, { id: "whatever" });
        expect(out.error).toBe(`${tool} is only available to: assistant`);
      }
      expect(vi.mocked(getJobScheduler)).not.toHaveBeenCalled();
    });

    it("get_job_options gives a session the full job-editor menu without leaking secrets", async () => {
      const { writeFileSync: writeFs } = await import("node:fs");
      const { join: joinPath } = await import("node:path");
      writeFs(
        joinPath(process.env.COCKPIT_CONFIG_DIR!, "providers.json"),
        JSON.stringify([
          {
            id: "zen",
            name: "OpenCode Zen",
            isBuiltin: true,
            envVars: { OPENCODE_API_KEY: "zk-super-secret" },
            models: [
              { modelId: "kimi-k3", displayName: "Kimi K3", effortLevels: ["max"], contextSizes: [], contextLength: 1_048_576 },
              { modelId: "hidden-model", displayName: "Hidden", effortLevels: [], contextSizes: [] },
            ],
            enabledModels: ["kimi-k3"],
          },
          {
            id: "zen-go",
            name: "OpenCode Go",
            isBuiltin: true,
            envVars: {},
            models: [{ modelId: "unconnected-model", displayName: "Unconnected", effortLevels: [], contextSizes: [] }],
            enabledModels: ["unconnected-model"],
          },
        ]),
      );
      setNotificationSettings({
        providers: [
          {
            id: "ntfy-1",
            type: "ntfy",
            name: "Phone",
            enabled: true,
            config: { serverUrl: "http://127.0.0.1:1", topic: "secret-topic" },
          },
        ],
      });

      const options = (await asSession("get_job_options")) as {
        models: { model: string; provider: string; thinkingLevels?: string[] }[];
        mcpServers: string[];
        notifyTargets: { id: string; name: string }[];
        runtimes: string[];
        defaults: { runtime: string };
      };

      // Anthropic models are pickable and bare; connected zen offers only its
      // curated enabled model, provider-prefixed; the unconnected builtin is
      // absent entirely.
      expect(options.models.some((m) => m.provider === "Anthropic" && !m.model.includes(":"))).toBe(true);
      const zenModels = options.models.filter((m) => m.model.startsWith("zen:"));
      expect(zenModels).toEqual([{ model: "zen:kimi-k3", name: "Kimi K3", provider: "OpenCode Zen", thinkingLevels: ["max"] }]);
      expect(options.models.some((m) => m.model.includes("unconnected-model"))).toBe(false);

      expect(options.mcpServers).toContain("runtime-seen-server");
      expect(options.notifyTargets).toEqual([{ id: "ntfy-1", name: "Phone", type: "ntfy", enabled: true }]);
      expect(options.defaults.runtime).toBe("pty");

      // The one hard boundary: nothing secret-bearing may appear anywhere.
      const raw = JSON.stringify(options);
      expect(raw).not.toContain("zk-super-secret");
      expect(raw).not.toContain("secret-topic");
      expect(raw).not.toContain("envVars");
    });

    it("a session can create, inspect, update, run and delete a scheduled job", async () => {
      const stubScheduler = {
        getRunningJobs: () => new Map(),
        triggerJob: vi.fn(() => new Promise(() => {})),
      };
      vi.mocked(getJobScheduler).mockReturnValue(stubScheduler as never);

      const created = (await asSession("create_job", {
        name: "session-made-job",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "summarise the inbox",
        cwd: "/tmp",
      })) as { created: { id: string; name: string } };
      expect(created.created.name).toBe("session-made-job");

      const listed = (await asSession("list_jobs")) as { id: string }[];
      expect(listed.some((j) => j.id === created.created.id)).toBe(true);

      const updated = (await asSession("update_job", { id: created.created.id, name: "session-renamed-job" })) as {
        after: { name: string };
      };
      expect(updated.after.name).toBe("session-renamed-job");

      const run = (await asSession("run_job", { id: created.created.id })) as { results: { status: string }[] };
      expect(run.results[0].status).toBe("started");
      expect(stubScheduler.triggerJob).toHaveBeenCalledWith(created.created.id);

      const deleted = (await asSession("delete_job", { id: created.created.id })) as { deleted: { id: string } };
      expect(deleted.deleted.id).toBe(created.created.id);
      const after = (await asSession("list_jobs")) as { id: string }[];
      expect(after.some((j) => j.id === created.created.id)).toBe(false);
    });

    it("a job caller still cannot reach the job tools — a scheduled job minting jobs stays closed", async () => {
      const JOB_TOKEN_FOR_JOBS = "run-token-for-job-self-replication";
      registerRunContext(JOB_TOKEN_FOR_JOBS, { jobId: "job-self", jobName: "Self", runId: "run-self" });
      const list = await mcpPost({ jsonrpc: "2.0", id: 24, method: "tools/list", params: {} }, JOB_TOKEN_FOR_JOBS);
      const names = ((list.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name);
      for (const tool of ["create_job", "update_job", "delete_job", "run_job"]) {
        expect(names).not.toContain(tool);
        const res = await mcpPost(
          { jsonrpc: "2.0", id: 25, method: "tools/call", params: { name: tool, arguments: { id: "x" } } },
          JOB_TOKEN_FOR_JOBS,
        );
        const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
        expect(JSON.parse(text).error).toBe(`${tool} is only available to: assistant, session`);
      }
    });

    it("delivers a message attributed to the session, not a job", async () => {
      const out = await asSession("add_inbox_message", { title: "Session report", body: "Body text" });
      expect(out.delivered).toBe(true);

      const delivered = getInboxMessages().find((m) => m.title === "Session report");
      expect(delivered?.sessionId).toBe(SESSION_ID);
      expect(delivered?.sessionName).toBe(SESSION_NAME);
      expect(delivered?.jobId).toBeUndefined();
      expect(delivered?.jobName).toBeUndefined();
    });

    it("with no notifyProviders, nothing is pushed even though a live provider is configured", async () => {
      setNotificationSettings({
        providers: [
          { id: "quiet-1", type: "ntfy", name: "Quiet Ntfy", enabled: true, config: { serverUrl: "http://127.0.0.1:1", topic: "t" } },
        ],
      });
      const out = await asSession("add_inbox_message", { title: "Quiet report", body: "b" });
      expect(out.notified).toEqual([]);
      expect(out.skipped).toBeUndefined();
    });

    it("with notifyProviders naming a live provider, the result reports it in notified", async () => {
      setNotificationSettings({
        providers: [
          { id: "live-1", type: "ntfy", name: "Live Ntfy", enabled: true, config: { serverUrl: "http://127.0.0.1:1", topic: "t" } },
        ],
      });
      const out = await asSession("add_inbox_message", { title: "Live report", body: "b", notifyProviders: ["live-1"] });
      expect(out.notified).toEqual(["Live Ntfy"]);
      expect(out.skipped).toBeUndefined();
    });

    it("with a disabled provider named, notified is empty and skipped explains why", async () => {
      setNotificationSettings({
        providers: [
          { id: "dead-1", type: "ntfy", name: "Dead Ntfy", enabled: false, config: { serverUrl: "http://127.0.0.1:1", topic: "t" } },
        ],
      });
      const out = await asSession("add_inbox_message", { title: "Dead report", body: "b", notifyProviders: ["dead-1"] });
      expect(out.notified).toEqual([]);
      expect(out.skipped).toEqual(["Dead Ntfy: disabled"]);
    });

    it("with an unknown provider id named, skipped reports it as unknown", async () => {
      setNotificationSettings({ providers: [] });
      const out = await asSession("add_inbox_message", { title: "Unknown-target report", body: "b", notifyProviders: ["no-such-id"] });
      expect(out.notified).toEqual([]);
      expect(out.skipped).toEqual(["no-such-id: unknown"]);
    });

    it("list_notify_targets returns only id/name/type/enabled, not filter or credentials", async () => {
      setNotificationSettings({
        providers: [
          {
            id: "target-1",
            type: "telegram",
            name: "Telegram (personal)",
            enabled: true,
            config: { botToken: "secret-token", chatId: "12345" },
            filter: { priorities: ["error"] },
          },
        ],
      });
      const targets = (await asSession("list_notify_targets")) as Record<string, unknown>[];
      expect(targets).toEqual([{ id: "target-1", name: "Telegram (personal)", type: "telegram", enabled: true }]);
      const serialised = JSON.stringify(targets);
      expect(serialised).not.toContain("secret-token");
      expect(serialised).not.toContain("chatId");
      expect(serialised).not.toContain("filter");
    });
  });

  describe("session push rate limit", () => {
    const RATE_TOKEN = "session-token-for-rate-limit";
    const RATE_SESSION_ID = "session-rate-limit-1";

    beforeAll(() => {
      registerSessionContext(RATE_TOKEN, RATE_SESSION_ID, "Rate Limited Session");
      setNotificationSettings({
        providers: [{ id: "rl-1", type: "ntfy", name: "RL Ntfy", enabled: true, config: { serverUrl: "http://127.0.0.1:1", topic: "t" } }],
      });
    });

    // See the comment in "session confinement" above: fetch is deliberately
    // left unmocked here too, for the same reason (mcpPost needs the real one).

    async function pushAsRateLimitedSession(title: string): Promise<{ body: Record<string, unknown>; isError: boolean }> {
      const res = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 30,
          method: "tools/call",
          params: { name: "add_inbox_message", arguments: { title, body: "b", notifyProviders: ["rl-1"] } },
        },
        RATE_TOKEN,
      );
      const result = (res.body as { result?: { content: { text: string }[]; isError?: boolean } })?.result;
      return { body: JSON.parse(result?.content?.[0]?.text ?? "{}"), isError: result?.isError ?? false };
    }

    it("allows 10 pushes per hour, then refuses the 11th while still saving to the inbox", async () => {
      for (let i = 0; i < 10; i++) {
        const { body, isError } = await pushAsRateLimitedSession(`Push ${i}`);
        expect(isError).toBe(false);
        expect(body.notified).toEqual(["RL Ntfy"]);
      }

      const { body, isError } = await pushAsRateLimitedSession("Push 10 (over the cap)");
      expect(isError).toBe(true);
      expect(body.error).toContain("capped at 10 per hour");
      expect(body.delivered).toBe(true);
      expect(typeof body.id).toBe("string");

      // The inbox write is not rate limited — the 11th report still landed.
      const delivered = getInboxMessages().find((m) => m.title === "Push 10 (over the cap)");
      expect(delivered).toBeTruthy();
      expect(delivered?.sessionId).toBe(RATE_SESSION_ID);
    });
  });

  describe("get_job_transcript", () => {
    const CWD = "/tmp";

    function writeTranscript(sessionId: string, lines: Record<string, unknown>[]): void {
      // Mirrors getTranscriptPath: the project key is the cwd with / and . replaced by -.
      const dir = join(process.env.CLAUDE_CONFIG_DIR as string, "projects", CWD.replace(/[/.]/g, "-"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${sessionId}.jsonl`), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    }

    async function jobWithRun(name: string, sessionId: string, status: string): Promise<string> {
      const created = (await callToolParsed("create_job", {
        name,
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "find things to do",
        cwd: CWD,
      })) as { created: { id: string } };
      saveRun({
        id: `run-${sessionId}`,
        jobId: created.created.id,
        sessionId,
        status: status as "running" | "success",
        startedAt: Date.now(),
        toolsUsed: [],
        messageCount: 2,
        prompt: "find things to do",
        cwd: CWD,
      });
      return created.created.id;
    }

    it("returns the latest run's transcript, including while the run is still going", async () => {
      const sessionId = "sess-live-1";
      writeTranscript(sessionId, [
        { type: "user", message: { id: "u1", content: "find things to do" }, timestamp: "2026-07-25T09:00:00Z", cwd: CWD },
        {
          type: "assistant",
          message: { id: "a1", content: [{ type: "text", text: "found three farms" }] },
          timestamp: "2026-07-25T09:00:05Z",
          cwd: CWD,
        },
      ]);
      const jobId = await jobWithRun("transcript-live", sessionId, "running");

      const result = (await callToolParsed("get_job_transcript", { id: jobId })) as {
        job: string;
        status: string;
        totalMessages: number;
        messages: { role: string; text: string }[];
      };
      expect(result.job).toBe("transcript-live");
      // A run is persisted as "running" before it finishes, which is what makes
      // this readable mid-flight rather than only after completion.
      expect(result.status).toBe("running");
      expect(result.totalMessages).toBe(2);
      expect(result.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(result.messages[1].text).toContain("found three farms");
    });

    it("says what a run left in its worktree", async () => {
      const jobId = await jobWithRun("transcript-worktree", "sess-worktree-1", "success");
      const plain = (await callToolParsed("get_job_transcript", { id: jobId })) as Record<string, unknown>;
      expect(plain).not.toHaveProperty("worktree");

      const worktree = {
        path: "/w",
        branch: "job/x-1",
        base: "origin/main",
        commit: "abc",
        folder: CWD,
        repo: CWD,
        left: { files: 2, commits: 0 },
      };
      const run = { id: "run-w", jobId, sessionId: "sess-worktree-1", status: "success" as const, startedAt: Date.now() + 1000 };
      saveRun({ ...run, toolsUsed: [], messageCount: 0, prompt: "p", cwd: "/w", worktree });
      const result = (await callToolParsed("get_job_transcript", { id: jobId })) as Record<string, unknown>;
      expect(result.worktree).toEqual(worktree);
    });

    it("honours tailMessages and reports how many it held back", async () => {
      const sessionId = "sess-tail-1";
      writeTranscript(
        sessionId,
        Array.from({ length: 5 }, (_, i) => ({
          type: "user",
          message: { id: `u${i}`, content: `message ${i}` },
          timestamp: `2026-07-25T09:0${i}:00Z`,
          cwd: CWD,
        })),
      );
      const jobId = await jobWithRun("transcript-tail", sessionId, "success");

      const result = (await callToolParsed("get_job_transcript", { id: jobId, tailMessages: 2 })) as {
        totalMessages: number;
        returnedMessages: number;
        messages: { text: string }[];
      };
      expect(result.totalMessages).toBe(5);
      expect(result.returnedMessages).toBe(2);
      expect(result.messages[1].text).toContain("message 4");
    });

    it("errors for an unknown job", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "get_job_transcript", arguments: { id: "nonexistent" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("not found");
    });

    it("errors when the job has never run", async () => {
      const created = (await callToolParsed("create_job", {
        name: "never-run",
        schedules: [{ type: "simple", frequency: "hourly" }],
        prompt: "idle",
        cwd: CWD,
      })) as { created: { id: string } };
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "get_job_transcript", arguments: { id: created.created.id } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("No runs recorded");
    });

    it("errors for a run id that does not belong to the job", async () => {
      const jobId = await jobWithRun("transcript-badrun", "sess-badrun-1", "success");
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "get_job_transcript", arguments: { id: jobId, runId: "run-does-not-exist" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("Run not found");
    });
  });

  describe("settings", () => {
    it("get_settings returns defaults", async () => {
      const result = (await callToolParsed("get_settings")) as Record<string, unknown>;
      expect(result).toHaveProperty("thinkingLevel");
      expect(result).toHaveProperty("diffStyle");
    });

    it("update_settings changes thinkingLevel", async () => {
      const result = (await callToolParsed("update_settings", { thinkingLevel: "low" })) as {
        before: unknown;
        after: { thinkingLevel: string };
      };
      expect(result.after.thinkingLevel).toBe("low");
    });

    it("update_settings sets the default sandbox", async () => {
      await callTool("update_settings", { sandbox: { enabled: true, allowedDomains: ["github.com"] } });
      const settings = (await callToolParsed("get_settings")) as { sandbox?: unknown };
      expect(settings.sandbox).toEqual({ enabled: true, allowedDomains: ["github.com"] });
    });

    it("update_settings sets the default permission mode", async () => {
      await callTool("update_settings", { permissionMode: "auto" });
      const settings = (await callToolParsed("get_settings")) as { permissionMode?: string };
      expect(settings.permissionMode).toBe("auto");
    });

    it("update_settings allows issuesEnabled", async () => {
      await callTool("update_settings", { issuesEnabled: false });
      try {
        const settings = (await callToolParsed("get_settings")) as { issuesEnabled?: boolean };
        expect(settings.issuesEnabled).toBe(false);
      } finally {
        await callTool("update_settings", { issuesEnabled: true }); // restore for the rest of the suite
      }
    });

    it("update_settings allows modalPagesEnabled", async () => {
      await callTool("update_settings", { modalPagesEnabled: true });
      const settings = (await callToolParsed("get_settings")) as { modalPagesEnabled?: boolean };
      expect(settings.modalPagesEnabled).toBe(true);
    });

    it("update_settings allows streamRuntimeEnabled", async () => {
      await callTool("update_settings", { streamRuntimeEnabled: true });
      try {
        const settings = (await callToolParsed("get_settings")) as { streamRuntimeEnabled?: boolean };
        expect(settings.streamRuntimeEnabled).toBe(true);
      } finally {
        await callTool("update_settings", { streamRuntimeEnabled: false }); // restore the default
      }
    });

    it("update_settings allows ignoredSessionFolders and cleans the list", async () => {
      await callTool("update_settings", {
        ignoredSessionFolders: [" /tmp/archive/ ", "/tmp/archive", "relative", "/tmp/reviews"],
      });
      try {
        const settings = (await callToolParsed("get_settings")) as { ignoredSessionFolders?: string[] };
        expect(settings.ignoredSessionFolders).toEqual(["/tmp/archive", "/tmp/reviews"]);
      } finally {
        await callTool("update_settings", { ignoredSessionFolders: [] }); // restore for the rest of the suite
      }
    });

    it("update_settings allows modelSlots", async () => {
      const modelSlots = { main: "claude-opus-4-5-20251101", mainContext: "1m" };
      await callTool("update_settings", { modelSlots });
      const settings = (await callToolParsed("get_settings")) as { modelSlots?: Record<string, string> };
      expect(settings.modelSlots?.main).toBe("claude-opus-4-5-20251101");
      expect(settings.modelSlots?.mainContext).toBe("1m");
    });
  });

  describe("providers", () => {
    it("list_providers returns empty array initially", async () => {
      const result = await callToolParsed("list_providers");
      expect(Array.isArray(result)).toBe(true);
    });

    it("add_provider creates a provider", async () => {
      const result = (await callToolParsed("add_provider", {
        name: "test-provider",
        envVars: { API_KEY: "test-key" },
      })) as { created: { name: string; id: string } };
      expect(result.created.name).toBe("test-provider");
      expect(result.created.id).toBeDefined();
    });

    it("list_providers returns created provider", async () => {
      const result = (await callToolParsed("list_providers")) as { name: string }[];
      expect(result.some((p) => p.name === "test-provider")).toBe(true);
    });

    it("update_provider modifies provider", async () => {
      const providers = (await callToolParsed("list_providers")) as { id: string; name: string }[];
      const p = providers.find((p) => p.name === "test-provider")!;
      const result = (await callToolParsed("update_provider", { id: p.id, name: "renamed-provider" })) as { after: { name: string } };
      expect(result.after.name).toBe("renamed-provider");
    });

    it("update_provider returns error for unknown id", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "update_provider", arguments: { id: "nonexistent" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("not found");
    });

    it("never returns a stored secret to the caller", async () => {
      const created = (await callToolParsed("add_provider", {
        name: "secret-provider",
        envVars: { OPENROUTER_API_KEY: "sk-or-v1-realsecret", ANTHROPIC_BASE_URL: "https://example.test", ANTHROPIC_API_KEY: "" },
      })) as { created: { id: string; envVars: Record<string, string> } };

      // The key is masked, the non-secret URL is not, and a deliberately empty
      // value stays empty so the assistant can still tell configured from not.
      expect(created.created.envVars.OPENROUTER_API_KEY).toBe("<redacted>");
      expect(created.created.envVars.ANTHROPIC_BASE_URL).toBe("https://example.test");
      expect(created.created.envVars.ANTHROPIC_API_KEY).toBe("");

      const listed = (await callToolParsed("list_providers")) as { name: string; envVars: Record<string, string> }[];
      const found = listed.find((p) => p.name === "secret-provider")!;
      expect(found.envVars.OPENROUTER_API_KEY).toBe("<redacted>");
      expect(JSON.stringify(listed)).not.toContain("sk-or-v1-realsecret");

      await callToolParsed("delete_provider", { id: created.created.id });
    });

    it("does not overwrite a real secret when the caller echoes the placeholder back", async () => {
      const created = (await callToolParsed("add_provider", {
        name: "roundtrip-provider",
        envVars: { OPENROUTER_API_KEY: "sk-or-v1-keepme" },
      })) as { created: { id: string } };
      const id = created.created.id;

      // Exactly what an assistant does after reading: echo the shape back with
      // one field changed. The masked key must survive.
      const updated = (await callToolParsed("update_provider", {
        id,
        name: "roundtrip-renamed",
        envVars: { OPENROUTER_API_KEY: "<redacted>", EXTRA: "added" },
      })) as { after: { name: string; envVars: Record<string, string> } };

      expect(updated.after.name).toBe("roundtrip-renamed");
      expect(updated.after.envVars.OPENROUTER_API_KEY).toBe("<redacted>");
      expect(updated.after.envVars.EXTRA).toBe("added");

      // Read the raw store, since every tool response is redacted by design.
      const stored = JSON.parse(readFileSync(join(process.env.COCKPIT_CONFIG_DIR as string, "providers.json"), "utf-8"));
      const raw = (Array.isArray(stored) ? stored : (stored.providers ?? [])).find((p: { id: string }) => p.id === id);
      expect(raw.envVars.OPENROUTER_API_KEY).toBe("sk-or-v1-keepme");

      await callToolParsed("delete_provider", { id });
    });

    it("masks an mcp server's env values too", async () => {
      await callToolParsed("save_mcp_server", {
        name: "secret-mcp",
        command: "node",
        args: ["server.js"],
        env: { GITHUB_TOKEN: "ghp_realtoken", LOG_LEVEL: "debug" },
      });
      const got = (await callToolParsed("get_mcp_server", { name: "secret-mcp" })) as { env: Record<string, string> };
      expect(got.env.GITHUB_TOKEN).toBe("<redacted>");
      expect(got.env.LOG_LEVEL).toBe("debug");

      // And the placeholder round trip leaves the stored token intact.
      await callToolParsed("save_mcp_server", {
        name: "secret-mcp",
        command: "node",
        args: ["server.js", "--verbose"],
        env: { GITHUB_TOKEN: "<redacted>", LOG_LEVEL: "info" },
      });
      const config = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR as string, ".claude.json"), "utf-8"));
      expect(config.mcpServers["secret-mcp"].env.GITHUB_TOKEN).toBe("ghp_realtoken");
      expect(config.mcpServers["secret-mcp"].env.LOG_LEVEL).toBe("info");

      await callToolParsed("delete_mcp_server", { name: "secret-mcp" });
    });

    it("delete_provider removes provider", async () => {
      const providers = (await callToolParsed("list_providers")) as { id: string; name: string }[];
      const p = providers.find((p) => p.name === "renamed-provider")!;
      const result = (await callToolParsed("delete_provider", { id: p.id })) as { deleted: { name: string } };
      expect(result.deleted.name).toBe("renamed-provider");
    });

    it("delete_provider returns error for unknown id", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "delete_provider", arguments: { id: "nonexistent" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("not found");
    });
  });

  describe("mcp-servers", () => {
    it("list_mcp_servers returns empty initially", async () => {
      const result = await callToolParsed("list_mcp_servers");
      expect(Array.isArray(result)).toBe(true);
    });

    it("save_mcp_server creates an entry", async () => {
      const result = (await callToolParsed("save_mcp_server", {
        name: "test-mcp",
        command: "node",
        args: ["/path/to/server.js"],
      })) as { after: { command: string } };
      expect(result.after.command).toBe("node");
    });

    it("get_mcp_server retrieves the entry", async () => {
      const result = (await callToolParsed("get_mcp_server", { name: "test-mcp" })) as { command: string };
      expect(result.command).toBe("node");
    });

    it("get_mcp_server returns error for unknown name", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "get_mcp_server", arguments: { name: "nonexistent" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("not found");
    });

    it("delete_mcp_server removes the entry", async () => {
      const result = (await callToolParsed("delete_mcp_server", { name: "test-mcp" })) as { deleted: { command: string } };
      expect(result.deleted.command).toBe("node");
    });

    it("delete_mcp_server returns error for unknown name", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "delete_mcp_server", arguments: { name: "nonexistent" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("not found");
    });
  });

  describe("notification settings", () => {
    it("get_notification_settings returns settings", async () => {
      const result = (await callToolParsed("get_notification_settings")) as Record<string, unknown>;
      expect(result).toHaveProperty("providers");
    });

    it("update_notification_settings changes baseUrl", async () => {
      const result = (await callToolParsed("update_notification_settings", { baseUrl: "https://example.com/hook" })) as {
        after: { baseUrl?: string };
      };
      expect(result.after.baseUrl).toBe("https://example.com/hook");
    });

    it("add/update/delete notification provider round-trip", async () => {
      const empty = (await callToolParsed("list_notification_providers")) as unknown[];
      expect(Array.isArray(empty)).toBe(true);

      // add
      const added = (await callToolParsed("add_notification_provider", {
        type: "telegram",
        name: "My Bot",
        config: { botToken: "123:ABC", chatId: "-1001" },
      })) as { created: { id: string; name: string; type: string } };
      expect(added.created.name).toBe("My Bot");
      expect(added.created.type).toBe("telegram");
      const id = added.created.id;

      // update
      const updated = (await callToolParsed("update_notification_provider", { id, name: "Renamed Bot", enabled: false })) as {
        after: { name: string; enabled: boolean };
      };
      expect(updated.after.name).toBe("Renamed Bot");
      expect(updated.after.enabled).toBe(false);

      // delete
      const deleted = (await callToolParsed("delete_notification_provider", { id })) as { deleted: { id: string } };
      expect(deleted.deleted.id).toBe(id);

      const afterDel = (await callToolParsed("list_notification_providers")) as { id: string }[];
      expect(afterDel.find((p) => p.id === id)).toBeUndefined();
    });

    it("update_notification_provider returns error for unknown id", async () => {
      const res = await mcpPost({
        jsonrpc: "2.0",
        id: 90,
        method: "tools/call",
        params: { name: "update_notification_provider", arguments: { id: "nonexistent-id" } },
      });
      const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
      expect(JSON.parse(text).error).toContain("not found");
    });
  });

  describe("issues and projects", () => {
    const ISSUE_JOB_TOKEN = "job-token-for-issues";
    const ISSUE_SESSION_TOKEN = "session-token-for-issues";
    const ISSUE_SESSION_ID = "session-issues-1";
    const ISSUE_SESSION_NAME = "Issue Session";

    let projectA: { id: string; prefix: string };
    let projectB: { id: string; prefix: string };

    /** The issue as it is kept, which a write's reply does not repeat. */
    function stored(key: string): Issue {
      const issue = getIssue(key);
      if (!issue) throw new Error(`no such issue: ${key}`);
      return issue;
    }

    beforeAll(() => {
      registerRunContext(ISSUE_JOB_TOKEN, { jobId: "job-issues-1", jobName: "Issue Job", runId: "run-issues-1" });
      registerSessionContext(ISSUE_SESSION_TOKEN, ISSUE_SESSION_ID, ISSUE_SESSION_NAME);

      const a = buildProject({ name: "Cockpit", prefix: "ISSA", repoPath: "/repo/issues-a" });
      saveProject(a);
      projectA = a;

      const b = buildProject({ name: "Rover", prefix: "ISSB" });
      saveProject(b);
      projectB = b;
    });

    it("list_projects returns id, name, prefix, repoPath and archived for every project", async () => {
      const result = (await callToolParsed("list_projects")) as {
        id: string;
        name: string;
        prefix: string;
        repoPath?: string;
        archived?: boolean;
      }[];
      const a = result.find((p) => p.id === projectA.id);
      expect(a).toBeDefined();
      expect(a?.name).toBe("Cockpit");
      expect(a?.prefix).toBe("ISSA");
      expect(a?.repoPath).toBe("/repo/issues-a");
      expect(a?.archived).toBe(false);

      const b = result.find((p) => p.id === projectB.id);
      expect(b?.prefix).toBe("ISSB");
      expect(b?.repoPath).toBeUndefined();
    });

    describe("create_project", () => {
      it("creates a project, normalises its prefix and ignores caller-supplied ids and counters", async () => {
        const result = (await callToolParsed("create_project", {
          name: "New Tracker",
          prefix: " newp ",
          description: "A tracker made over MCP",
          repoPath: "/repo/newp",
          id: "fake-id",
          nextNumber: 99,
        })) as { created: { id: string; name: string; prefix: string; repoPath?: string; archived?: boolean } };
        expect(result.created.name).toBe("New Tracker");
        expect(result.created.prefix).toBe("NEWP");
        expect(result.created.repoPath).toBe("/repo/newp");
        expect(result.created.id).not.toBe("fake-id");

        const projects = (await callToolParsed("list_projects")) as { id: string; prefix: string; repoPath?: string }[];
        const saved = projects.find((p) => p.id === result.created.id);
        expect(saved).toBeDefined();
        expect(saved?.prefix).toBe("NEWP");
        expect(saved?.repoPath).toBe("/repo/newp");
      });

      it("lets a session caller create a project over the same HTTP path", async () => {
        const result = (await callToolAsParsed(ISSUE_SESSION_TOKEN, "create_project", {
          name: "Session Project",
          prefix: "SESS",
        })) as { created: { id: string; name: string; prefix: string } };
        expect(result.created.prefix).toBe("SESS");

        const projects = (await callToolParsed("list_projects")) as { id: string; prefix: string }[];
        expect(projects.some((p) => p.id === result.created.id)).toBe(true);
      });

      it("refuses a prefix another project already uses", async () => {
        const result = (await callToolParsed("create_project", { name: "Duplicate", prefix: "issb" })) as { error: string };
        expect(result.error).toContain("already used");
      });

      it("refuses a missing name or prefix", async () => {
        const noName = (await callToolParsed("create_project", { prefix: "ZZZ" })) as { error: string };
        expect(noName.error).toContain("required");
        const noPrefix = (await callToolParsed("create_project", { name: "No prefix" })) as { error: string };
        expect(noPrefix.error).toContain("required");
      });

      it("refuses a non-string description or repoPath", async () => {
        const description = (await callToolParsed("create_project", { name: "Bad description", prefix: "BAD1", description: 42 })) as {
          error: string;
        };
        expect(description.error).toContain("description");
        const repoPath = (await callToolParsed("create_project", { name: "Bad repo", prefix: "BAD2", repoPath: 42 })) as {
          error: string;
        };
        expect(repoPath.error).toContain("repoPath");
      });
    });

    describe("create_issue", () => {
      it("assigns the key and starts at Backlog, never honouring a caller-supplied key/id/activity", async () => {
        const result = (await callToolParsed("create_issue", {
          project: "ISSA",
          title: "First bug",
          description: "Steps to reproduce",
          // None of these exist in the schema; buildIssue's IssueInput type
          // has no key/id/createdAt/activity field at all (see
          // issue-storage.ts), so a caller has no way to make these stick.
          key: "ISSA-999",
          id: "fake-uuid",
          createdAt: 1,
          activity: [{ id: "x", createdAt: 1, actor: { kind: "user" }, kind: "created" }],
        })) as { created: { key: string; id: string; status: string; createdAt: number } };
        expect(result.created.key).toBe("ISSA-1");
        expect(result.created.status).toBe("Backlog");
        expect(result.created.id).not.toBe("fake-uuid");
        expect(result.created.createdAt).not.toBe(1);
        const { activity } = stored("ISSA-1");
        expect(activity).toHaveLength(1);
        expect(activity[0]).toMatchObject({ kind: "created", actor: { kind: "assistant" } });
      });

      it("answers with a summary of the issue, and not the description it was given", async () => {
        const result = (await callToolParsed("create_issue", {
          project: "ISSA",
          title: "Summarised",
          description: "The caller wrote this.",
          status: "Refine Ready",
          labels: ["chore"],
        })) as { created: { key: string } };
        const { id, projectId, createdAt, updatedAt, description } = stored(result.created.key);
        expect(result).toEqual({
          created: {
            id,
            key: result.created.key,
            projectId,
            title: "Summarised",
            status: "Refine Ready",
            labels: ["chore"],
            order: null,
            createdAt,
            updatedAt,
            commentCount: 0,
            attachmentCount: 0,
          },
        });
        expect(description).toBe("The caller wrote this.");
      });

      it("stores title, description and comment text literally, with no HTML escaping", async () => {
        const result = (await callToolParsed("create_issue", {
          project: "ISSA",
          title: "Onboard Smith & Sons <beta>",
          description: "A & B < C",
        })) as { created: { key: string; title: string } };
        expect(result.created.title).toBe("Onboard Smith & Sons <beta>");

        await callToolParsed("add_issue_comment", { key: result.created.key, body: "x & y <z>" });
        const issue = stored(result.created.key);
        expect(issue.title).toBe("Onboard Smith & Sons <beta>");
        expect(issue.description).toBe("A & B < C");
        expect(issue.comments[0].body).toBe("x & y <z>");
      });

      it("can start at a status the project has, and refuses one it does not", async () => {
        const started = (await callToolParsed("create_issue", {
          project: "ISSA",
          title: "Ready to refine",
          status: "Refine Ready",
        })) as { created: { status: string } };
        expect(started.created.status).toBe("Refine Ready");

        const refused = (await callToolParsed("create_issue", {
          project: "ISSA",
          title: "Not a real column",
          status: "Nope",
        })) as { error: string };
        expect(refused.error).toMatch(/status/i);
      });

      it("accepts a project by its uuid id as well as its prefix", async () => {
        const result = (await callToolParsed("create_issue", { project: projectB.id, title: "Second project issue" })) as {
          created: { key: string; projectId: string };
        };
        expect(result.created.key).toBe("ISSB-1");
        expect(result.created.projectId).toBe(projectB.id);
      });

      it("threads priority and labels through to the created issue", async () => {
        const result = (await callToolParsed("create_issue", {
          project: "ISSA",
          title: "Priority and labels test",
          priority: 3,
          labels: ["chore", "backend"],
        })) as { created: { priority: number; labels: string[] } };
        expect(result.created.priority).toBe(3);
        expect(result.created.labels).toEqual(["chore", "backend"]);
      });

      it("refuses an unknown project", async () => {
        const result = (await callToolParsed("create_issue", { project: "NOSUCHPROJECT", title: "x" })) as { error: string };
        expect(result.error).toContain("Unknown project");
      });

      it("refuses a missing title", async () => {
        const result = (await callToolParsed("create_issue", { project: "ISSA" })) as { error: string };
        expect(result.error).toContain("required");
      });

      it("refuses a missing project", async () => {
        const result = (await callToolParsed("create_issue", { title: "x" })) as { error: string };
        expect(result.error).toContain("required");
      });

      it("refuses an invalid priority", async () => {
        const result = (await callToolParsed("create_issue", { project: "ISSA", title: "Bad priority", priority: 9 })) as {
          error: string;
        };
        expect(result.error).toContain("priority");
      });

      it("refuses labels that aren't an array of strings", async () => {
        const result = (await callToolParsed("create_issue", { project: "ISSA", title: "Bad labels", labels: "not-an-array" })) as {
          error: string;
        };
        expect(result.error).toContain("labels");
      });

      it("attributes a job-created issue to the job, never to an author/actor argument the job supplies", async () => {
        const result = (await callToolAsParsed(ISSUE_JOB_TOKEN, "create_issue", {
          project: "ISSA",
          title: "Filed by a job",
          author: { kind: "user" },
          actor: { kind: "assistant" },
        })) as { created: { key: string } };
        expect(stored(result.created.key).activity[0].actor).toEqual({
          kind: "job",
          jobId: "job-issues-1",
          jobName: "Issue Job",
          runId: "run-issues-1",
        });
      });

      it("attributes a session-created issue to the session, never to an author/actor argument the session supplies", async () => {
        const result = (await callToolAsParsed(ISSUE_SESSION_TOKEN, "create_issue", {
          project: "ISSA",
          title: "Filed by a session",
          author: { kind: "assistant" },
        })) as { created: { key: string } };
        expect(stored(result.created.key).activity[0].actor).toEqual({
          kind: "session",
          sessionId: ISSUE_SESSION_ID,
          sessionName: ISSUE_SESSION_NAME,
        });
      });
    });

    describe("get_issue", () => {
      it("returns the full issue, including description, comments and activity", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Detail test", description: "Body text" })) as {
          created: { key: string };
        };
        const got = (await callToolParsed("get_issue", { key: created.created.key })) as {
          key: string;
          description: string;
          comments: unknown[];
          activity: unknown[];
        };
        expect(got.key).toBe(created.created.key);
        expect(got.description).toBe("Body text");
        expect(Array.isArray(got.comments)).toBe(true);
        expect(Array.isArray(got.activity)).toBe(true);
      });

      it("is case-insensitive on the key", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Case test" })) as { created: { key: string } };
        const lower = (await callToolParsed("get_issue", { key: created.created.key.toLowerCase() })) as { key: string };
        expect(lower.key).toBe(created.created.key);
      });

      it("errors for an unknown key", async () => {
        const result = (await callToolParsed("get_issue", { key: "ISSA-99999" })) as { error: string };
        expect(result.error).toContain("not found");
      });

      it("requires a key", async () => {
        const result = (await callToolParsed("get_issue", {})) as { error: string };
        expect(result.error).toContain("required");
      });
    });

    describe("update_issue", () => {
      it("changes only the fields given, appends one activity entry for each, and answers with what each was and is", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Original", description: "d" })) as {
          created: { key: string };
        };
        const key = created.created.key;
        const beforeCount = stored(key).activity.length;

        const result = await callToolParsed("update_issue", {
          key: key.toLowerCase(),
          title: "Updated title",
          status: "Refine Ready",
          priority: 0,
          labels: ["bug", "urgent"],
        });

        expect(result).toEqual({
          key,
          changed: {
            title: { from: "Original", to: "Updated title" },
            status: { from: "Backlog", to: "Refine Ready" },
            priority: { from: null, to: 0 },
            labels: { from: null, to: ["bug", "urgent"] },
          },
        });
        const issue = stored(key);
        expect(issue).toMatchObject({
          title: "Updated title",
          status: "Refine Ready",
          priority: 0,
          labels: ["bug", "urgent"],
          description: "d",
        });
        // title + status + priority + labels changed = 4 new activity entries.
        expect(issue.activity.length).toBe(beforeCount + 4);

        // Only this call's own change, not the ones the log already holds.
        expect(await callToolParsed("update_issue", { key, title: "Updated title", priority: 3, labels: [] })).toEqual({
          key,
          changed: { priority: { from: 0, to: 3 }, labels: { from: ["bug", "urgent"], to: [] } },
        });
      });

      it("updates the description, and says only that it changed", async () => {
        const created = (await callToolParsed("create_issue", {
          project: "ISSA",
          title: "Description update test",
          description: "old",
        })) as { created: { key: string } };
        const key = created.created.key;
        expect(await callToolParsed("update_issue", { key, description: "new" })).toEqual({ key, changed: { description: true } });
        expect(stored(key).description).toBe("new");
      });

      it("says so when nothing changed, and adds no activity noise", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "No-op test", description: "d" })) as {
          created: { key: string };
        };
        const key = created.created.key;
        const before = stored(key);

        expect(await callToolParsed("update_issue", { key, status: "Backlog", title: "No-op test", description: "d" })).toEqual({
          key,
          changed: {},
          note: "The issue already had what was given, so nothing changed.",
        });
        // A field under a name it does not have is not a value already there.
        expect(await callToolParsed("update_issue", { key, state: "Refine Ready" })).toEqual({
          key,
          changed: {},
          note: "No field to change was given, so nothing changed.",
        });
        expect(stored(key)).toEqual(before);
      });

      it("refuses an invalid status rather than silently corrupting the issue", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Bad status test" })) as {
          created: { key: string };
        };
        const result = (await callToolParsed("update_issue", { key: created.created.key, status: "Todo" })) as { error: string };
        expect(result.error).toContain("Unknown status");
        expect(result.error).toContain("Backlog");

        const reloaded = (await callToolParsed("get_issue", { key: created.created.key })) as { status: string };
        expect(reloaded.status).toBe("Backlog");
      });

      it("refuses an invalid priority", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Bad priority update" })) as {
          created: { key: string };
        };
        const result = (await callToolParsed("update_issue", { key: created.created.key, priority: 7 })) as { error: string };
        expect(result.error).toContain("priority");
      });

      it("refuses labels that aren't an array of strings", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Bad labels update" })) as {
          created: { key: string };
        };
        const result = (await callToolParsed("update_issue", { key: created.created.key, labels: [1, 2, 3] })) as { error: string };
        expect(result.error).toContain("labels");
      });

      it("refuses a non-string description", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Bad description update" })) as {
          created: { key: string };
        };
        const result = (await callToolParsed("update_issue", { key: created.created.key, description: 123 })) as { error: string };
        expect(result.error).toContain("description");
      });

      it("refuses an empty title", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Blank title update" })) as {
          created: { key: string };
        };
        const result = (await callToolParsed("update_issue", { key: created.created.key, title: "   " })) as { error: string };
        expect(result.error).toContain("title");
      });

      it("errors for an unknown key", async () => {
        const result = (await callToolParsed("update_issue", { key: "NOPE-1", title: "x" })) as { error: string };
        expect(result.error).toContain("not found");
      });

      it("requires a key", async () => {
        const result = (await callToolParsed("update_issue", { title: "x" })) as { error: string };
        expect(result.error).toContain("required");
      });

      it("attributes the change to the actual caller, not anything the args claim", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Attribution test" })) as {
          created: { key: string };
        };
        await callToolAsParsed(ISSUE_SESSION_TOKEN, "update_issue", {
          key: created.created.key,
          title: "Changed by session",
          actor: { kind: "assistant" },
        });
        expect(stored(created.created.key).activity.at(-1)).toMatchObject({
          field: "title",
          actor: { kind: "session", sessionId: ISSUE_SESSION_ID, sessionName: ISSUE_SESSION_NAME },
        });
      });
    });

    describe("reorder_issue", () => {
      it("places an issue before another and list_issues follows the new order", async () => {
        const created: string[] = [];
        for (const title of ["Move first", "Move second", "Move third"]) {
          const r = (await callToolParsed("create_issue", { project: "ISSA", title })) as { created: { key: string } };
          created.push(r.created.key);
        }
        const [a, b, c] = created;

        const moved = (await callToolParsed("reorder_issue", { key: c, beforeKey: a })) as {
          key: string;
          status: string;
          order: number;
        };
        expect(moved).toMatchObject({ key: c, status: "Backlog" });
        expect(moved.order).toBeGreaterThan(0);

        const list = (await callToolParsed("list_issues", { project: "ISSA", status: "Backlog" })) as Array<{
          key: string;
          order: number | null;
        }>;
        const ours = list.filter((i) => [a, b, c].includes(i.key)).map((i) => i.key);
        expect(ours).toEqual([c, a, b]);
        // The manual position is visible, so a caller can plan its next move.
        expect(list.find((i) => i.key === c)?.order).toBeGreaterThan(0);
      });

      it("moves an issue to another status, to the end when no neighbour is given", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Change section" })) as {
          created: { key: string };
        };
        const moved = (await callToolParsed("reorder_issue", { key: created.created.key, status: "Needs Detail" })) as {
          status: string;
        };
        expect(moved.status).toBe("Needs Detail");
        const fetched = (await callToolParsed("get_issue", { key: created.created.key })) as { status: string };
        expect(fetched.status).toBe("Needs Detail");
      });

      it("refuses a neighbour in another status, both neighbours, an unknown status and a missing key", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Neighbour rules" })) as {
          created: { key: string };
        };
        const other = (await callToolParsed("create_issue", { project: "ISSA", title: "Elsewhere" })) as {
          created: { key: string };
        };
        await callToolParsed("update_issue", { key: other.created.key, status: "Needs Detail" });

        const wrongStatus = (await callToolParsed("reorder_issue", {
          key: created.created.key,
          status: "Backlog",
          beforeKey: other.created.key,
        })) as { error: string };
        expect(wrongStatus.error).toContain("not the target status");

        const both = (await callToolParsed("reorder_issue", {
          key: created.created.key,
          beforeKey: other.created.key,
          afterKey: other.created.key,
        })) as { error: string };
        expect(both.error).toContain("not both");

        const badStatus = (await callToolParsed("reorder_issue", {
          key: created.created.key,
          status: "Nope",
        })) as { error: string };
        expect(badStatus.error).toContain("Unknown status");

        const noKey = (await callToolParsed("reorder_issue", {})) as { error: string };
        expect(noKey.error).toContain("required");
      });
    });

    describe("reorder_issue_statuses", () => {
      it("stores a project's section order, returns the effective sequence, and clears it", async () => {
        const project = buildProject({ name: "Order project", prefix: "ORDP", customStatuses: [{ name: "Blocked" }] });
        saveProject(project);

        const reordered = (await callToolParsed("reorder_issue_statuses", {
          project: "ORDP",
          order: ["Blocked", "Backlog", "Accepted"],
        })) as { project: string; statuses: string[] };
        expect(reordered.project).toBe(project.id);
        expect(reordered.statuses.slice(0, 3)).toEqual(["Blocked", "Backlog", "Accepted"]);
        expect(getProject(project.id)?.statusOrder).toEqual(["Blocked", "Backlog", "Accepted"]);

        // Clearing restores the canonical built-ins, then the custom status.
        const cleared = (await callToolParsed("reorder_issue_statuses", { project: "ORDP", order: [] })) as {
          statuses: string[];
        };
        expect(cleared.statuses).toEqual([...ISSUE_STATUSES, "Blocked"]);
      });

      it("refuses unknown and duplicate names, and a missing project", async () => {
        const unknown = (await callToolParsed("reorder_issue_statuses", {
          project: "ISSA",
          order: ["Nope"],
        })) as { error: string };
        expect(unknown.error).toContain("Unknown status");

        const duplicate = (await callToolParsed("reorder_issue_statuses", {
          project: "ISSA",
          order: ["Backlog", "Backlog"],
        })) as { error: string };
        expect(duplicate.error).toContain("more than once");

        const missing = (await callToolParsed("reorder_issue_statuses", {})) as { error: string };
        expect(missing.error).toContain("project is required");
      });
    });

    describe("add_issue_comment", () => {
      it("attributes the comment to the token, with no author field to spoof", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Comment test" })) as {
          created: { key: string };
        };
        const key = created.created.key;
        const result = await callToolAsParsed(ISSUE_JOB_TOKEN, "add_issue_comment", {
          key,
          body: "Investigated, looks like a race.",
          author: { kind: "user" },
        });
        const [comment, ...more] = stored(key).comments;
        expect(more).toEqual([]);
        expect(comment).toMatchObject({
          body: "Investigated, looks like a race.",
          author: { kind: "job", jobId: "job-issues-1", jobName: "Issue Job", runId: "run-issues-1" },
        });
        // The comment's id, and not the text the caller wrote.
        expect(result).toEqual({ key, added: { comment: comment.id, pictures: 0 } });
      });

      it("shows a picture named by its file in the comment, and gives an agent the stored file back", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Picture comment test" })) as {
          created: { key: string };
        };
        const key = created.created.key;
        const src = join(process.env.COCKPIT_CONFIG_DIR as string, "comment-shot.png");
        writeFileSync(src, "png bytes");

        const result = await callToolParsed("add_issue_comment", { key, body: `Done.\n\n![Phone width](${src})` });
        const issue = stored(key);
        const [attachment] = issue.attachments;
        expect(attachment).toMatchObject({ title: "Phone width", inline: true });
        expect(issue.comments[0].body).toBe(`Done.\n\n![Phone width](/api/issues/${key}/attachments/${attachment.id})`);
        expect(issue.activity.map((a) => a.kind)).toEqual(["created", "commented"]);
        expect(result).toEqual({ key, added: { comment: issue.comments[0].id, pictures: 1 } });
        rmSync(src);
        expect(readFileSync(attachment.url, "utf-8")).toBe("png bytes");

        const read = (await callToolParsed("get_issue", { key })) as { comments: Array<{ body: string }> };
        expect(read.comments[0].body).toBe(`Done.\n\n![Phone width](${attachment.url})`);

        // Shown again by the next comment: nothing more is stored, and the
        // agent is still told its picture is there.
        const again = await callToolParsed("add_issue_comment", { key, body: `As above: ![Phone width](${attachment.url})` });
        expect(stored(key).attachments).toHaveLength(1);
        expect(again).toEqual({ key, added: { comment: stored(key).comments[1].id, pictures: 1 } });
      });

      it("refuses a comment whose picture is missing, and adds nothing", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Missing picture test" })) as {
          created: { key: string };
        };
        const key = created.created.key;
        const result = (await callToolParsed("add_issue_comment", { key, body: "![x](/tmp/cockpit-no-such-shot.png)" })) as {
          error: string;
        };
        expect(result.error).toContain("does not exist");
        const read = (await callToolParsed("get_issue", { key })) as { comments: unknown[]; attachments: unknown[] };
        expect(read.comments).toHaveLength(0);
        expect(read.attachments).toHaveLength(0);
      });

      it("keeps a plan's pictures, reads them back as files, and makes no new version of the same plan", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Picture plan test" })) as {
          created: { key: string };
        };
        const key = created.created.key;
        const a = join(process.env.COCKPIT_CONFIG_DIR as string, "option-a.png");
        const b = join(process.env.COCKPIT_CONFIG_DIR as string, "option-b.png");
        writeFileSync(a, "design a");
        writeFileSync(b, "design b");
        const content = `# Picture plan\n\n![Option A](${a})\n\n![Option B](${b})`;

        const first = (await callToolParsed("set_issue_plan", { key, content })) as { written: { version: number } };
        expect(first.written.version).toBe(1);

        const issue = (await callToolParsed("get_issue", { key })) as {
          attachments: Array<{ id: string; url: string; inline?: boolean }>;
          plan: { content: string };
        };
        expect(issue.attachments).toHaveLength(2);
        expect(issue.attachments.every((x) => x.inline)).toBe(true);
        const forAgent = `# Picture plan\n\n![Option A](${issue.attachments[0].url})\n\n![Option B](${issue.attachments[1].url})`;
        expect(issue.plan.content).toBe(forAgent);
        const plan = (await callToolParsed("get_issue_plan", { key })) as { plan: { content: string } };
        expect(plan.plan.content).toBe(forAgent);

        // The same files again, and the text as it was read back: both are the
        // plan already stored.
        for (const again of [content, forAgent]) {
          const repeat = (await callToolParsed("set_issue_plan", { key, content: again })) as { unchanged: { version: number } };
          expect(repeat.unchanged.version).toBe(1);
        }
        expect(((await callToolParsed("get_issue", { key })) as { attachments: unknown[] }).attachments).toHaveLength(2);
      });

      it("refuses an empty body", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Empty comment test" })) as {
          created: { key: string };
        };
        const result = (await callToolParsed("add_issue_comment", { key: created.created.key, body: "   " })) as { error: string };
        expect(result.error).toContain("required");
      });

      it("errors for an unknown key", async () => {
        const result = (await callToolParsed("add_issue_comment", { key: "NOPE-1", body: "x" })) as { error: string };
        expect(result.error).toContain("not found");
      });

      it("requires a key and a body", async () => {
        const result = (await callToolParsed("add_issue_comment", {})) as { error: string };
        expect(result.error).toContain("required");
      });
    });

    describe("add_issue_questions", () => {
      const QUESTIONS = [
        {
          question: "Which database?",
          header: "Storage",
          options: [
            { label: "SQLite", description: "One file" },
            { label: "Postgres", description: "A server" },
          ],
        },
        { question: "Ship it now?", options: [{ label: "Yes" }, { label: "No" }] },
      ];

      it("stores the questions on a comment attributed to the token, and an agent reads the answers back", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Questions test" })) as {
          created: { key: string };
        };
        const key = created.created.key;

        const src = join(process.env.COCKPIT_CONFIG_DIR as string, "schema.png");
        writeFileSync(src, "png bytes");

        const result = await callToolAsParsed(ISSUE_JOB_TOKEN, "add_issue_questions", {
          key,
          body: `Some decisions:\n\n![The schema](${src})`,
          questions: QUESTIONS,
        });
        const asked = stored(key);
        const [comment] = asked.comments;
        expect(comment).toMatchObject({
          body: `Some decisions:\n\n![The schema](/api/issues/${key}/attachments/${asked.attachments[0].id})`,
          author: { kind: "job", jobId: "job-issues-1", jobName: "Issue Job", runId: "run-issues-1" },
        });
        expect(comment.questions).toEqual(QUESTIONS);
        expect(asked.activity.map((a) => a.kind)).toEqual(["created", "questions_asked"]);
        // The comment's id and counts, and not the questions the caller wrote.
        expect(result).toEqual({ key, added: { comment: comment.id, questions: 2, pictures: 1 } });

        // The reader answers through the UI; the agent sees it with get_issue.
        saveIssue(answerIssueQuestions(asked, comment.id, { "Which database?": "SQLite", "Ship it now?": "Yes" }, { kind: "user" }));
        const read = (await callToolParsed("get_issue", { key })) as {
          comments: Array<{ answers?: Record<string, string>; answeredAt?: number }>;
          activity: Array<{ kind: string }>;
        };
        expect(read.comments[0].answers).toEqual({ "Which database?": "SQLite", "Ship it now?": "Yes" });
        expect(read.comments[0].answeredAt).toBeTypeOf("number");
        expect(read.activity.map((a) => a.kind)).toEqual(["created", "questions_asked", "questions_answered"]);

        const more = await callToolParsed("add_issue_questions", { key, questions: QUESTIONS.slice(1) });
        expect(more).toEqual({ key, added: { comment: stored(key).comments[1].id, questions: 1, pictures: 0 } });
      });

      it("requires a key and a non-empty question set", async () => {
        const missingKey = (await callToolParsed("add_issue_questions", { questions: QUESTIONS })) as { error: string };
        expect(missingKey.error).toContain("key is required");

        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Bad questions test" })) as {
          created: { key: string };
        };
        const empty = (await callToolParsed("add_issue_questions", { key: created.created.key, questions: [] })) as { error: string };
        expect(empty.error).toContain("non-empty");

        const oneOption = (await callToolParsed("add_issue_questions", {
          key: created.created.key,
          questions: [{ question: "Which?", options: [{ label: "Only" }] }],
        })) as { error: string };
        expect(oneOption.error).toContain("at least two options");
      });

      it("errors for an unknown key", async () => {
        const result = (await callToolParsed("add_issue_questions", { key: "NOPE-1", questions: QUESTIONS })) as { error: string };
        expect(result.error).toContain("not found");
      });
    });

    describe("a workflow's run", () => {
      const STAGE_TOKEN = "stage-token-for-issues";
      let own: string;
      let other: string;
      let projectId: string;

      beforeAll(async () => {
        const issa = loadProjects().find((p) => p.prefix === "ISSA") as Project;
        projectId = issa.id;
        setProjectWorkflow(issa, {
          statuses: {
            Refining: { kind: "agent", skill: "plan-issue", next: ["Plan Review", "Needs Detail"] },
          },
        });
        own = ((await callToolParsed("create_issue", { project: "ISSA", title: "The stage's issue" })) as { created: { key: string } })
          .created.key;
        other = ((await callToolParsed("create_issue", { project: "ISSA", title: "Somebody else's" })) as { created: { key: string } })
          .created.key;
        await callToolParsed("update_issue", { key: own, status: "Refining" });
        registerWorkflowRunContext(STAGE_TOKEN, {
          projectId,
          workStatus: "Refining",
          skill: "plan-issue",
          runId: "stage-run-1",
          issueKey: own,
          sessionId: "stage-session-1",
          notifyProviders: ["phone"],
        });
      });

      it("is offered the issue and plan tools, and none that manage jobs, projects or a board's order", async () => {
        const list = await mcpPost({ jsonrpc: "2.0", id: 71, method: "tools/list", params: {} }, STAGE_TOKEN);
        const tools = ((list.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name);
        expect(tools).toEqual([
          "add_inbox_message",
          "list_notify_targets",
          "list_projects",
          "list_issues",
          "get_issue",
          "create_issue",
          "update_issue",
          "add_issue_comment",
          "add_issue_questions",
          "add_issue_attachment",
          "set_issue_plan",
          "get_issue_plan",
        ]);
        for (const refused of ["create_job", "create_project", "reorder_issue", "reorder_issue_statuses", "update_settings"]) {
          const result = (await callToolAsParsed(STAGE_TOKEN, refused, {})) as { error: string };
          expect(result.error, refused).toMatch(/only available to/);
        }
      });

      it("writes as the skill it runs, with a link back to its session", async () => {
        await callToolAsParsed(STAGE_TOKEN, "add_issue_comment", { key: own, body: "Looked into it." });
        expect(stored(own).comments[0].author).toEqual({
          kind: "workflow",
          workStatus: "Refining",
          skill: "plan-issue",
          runId: "stage-run-1",
          sessionId: "stage-session-1",
        });
        const planned = (await callToolAsParsed(STAGE_TOKEN, "set_issue_plan", { key: own, content: "# The stage's issue\n\nDo it." })) as {
          written: { version: number };
        };
        expect(planned.written.version).toBe(1);
      });

      it("can move its own issue only where its workflow says, and is told where that is", async () => {
        const refused = (await callToolAsParsed(STAGE_TOKEN, "update_issue", { key: own, status: "Done" })) as { error: string };
        expect(refused.error).toContain("cannot move");
        expect(refused.error).toContain('It can move it to: "Plan Review", "Needs Detail".');
        expect(((await callToolParsed("get_issue", { key: own })) as { status: string }).status).toBe("Refining");

        // Other fields are its to change, and a status it already has is no move.
        expect(await callToolAsParsed(STAGE_TOKEN, "update_issue", { key: own, title: "Retitled", status: "Refining" })).toEqual({
          key: own,
          changed: { title: { from: "The stage's issue", to: "Retitled" } },
        });
        expect(stored(own)).toMatchObject({ title: "Retitled", status: "Refining" });

        // The move that ends its work, which the reply shows has landed.
        expect(await callToolAsParsed(STAGE_TOKEN, "update_issue", { key: own, status: "Plan Review" })).toEqual({
          key: own,
          changed: { status: { from: "Refining", to: "Plan Review" } },
        });
        expect(stored(own).status).toBe("Plan Review");
        expect(stored(own).activity.at(-1)?.actor.kind).toBe("workflow");
      });

      it("cannot move any other issue, though it can comment on one", async () => {
        const refused = (await callToolAsParsed(STAGE_TOKEN, "update_issue", { key: other, status: "Done" })) as { error: string };
        expect(refused.error).toContain(`can only change that issue's status`);
        expect(((await callToolParsed("get_issue", { key: other })) as { status: string }).status).toBe("Backlog");
        await callToolAsParsed(STAGE_TOKEN, "add_issue_comment", { key: other, body: "Related." });
        expect(stored(other).comments.map((c) => c.body)).toEqual(["Related."]);
      });

      it("has nothing to move to when no agent works in its status any more", async () => {
        registerWorkflowRunContext("stage-token-orphan", {
          projectId,
          workStatus: "Gone",
          skill: "gone",
          runId: "r",
          issueKey: other,
          sessionId: "s",
        });
        const refused = (await callToolAsParsed("stage-token-orphan", "update_issue", { key: other, status: "Done" })) as { error: string };
        expect(refused.error).toContain("It can move it to: nothing.");
      });

      it("reports to the inbox as itself, with its rule's own targets", async () => {
        const result = (await callToolAsParsed(STAGE_TOKEN, "add_inbox_message", { title: "Stage report", body: "All planned." })) as {
          id?: string;
        };
        expect(result).toBeTruthy();
        const message = getInboxMessages().find((m) => m.title === "Stage report");
        expect(message).toMatchObject({ sessionId: "stage-session-1", sessionName: `${own} plan-issue` });
        expect(message?.jobId).toBeUndefined();
      });

      it("does not push when its status names no targets, even with a provider enabled", async () => {
        setNotificationSettings({
          providers: [
            { id: "stage-live", type: "ntfy", name: "Stage Ntfy", enabled: true, config: { serverUrl: "http://127.0.0.1:1", topic: "t" } },
          ],
        });
        registerWorkflowRunContext("stage-token-quiet", {
          projectId,
          workStatus: "Refining",
          skill: "plan-issue",
          runId: "quiet-run",
          issueKey: other,
          sessionId: "quiet-session",
        });
        const out = (await callToolAsParsed("stage-token-quiet", "add_inbox_message", { title: "Quiet stage", body: "b" })) as {
          notified?: string[];
        };
        expect(out.notified).toEqual([]);
        setNotificationSettings({ providers: [] });
      });
    });

    describe("workflows", () => {
      const rover = () => loadProjects().find((p) => p.prefix === "ISSB") as Project;

      it("are built from nothing, read back and changed by the assistant or a session", async () => {
        const before = (await callToolParsed("list_workflows")) as { project: string; hasWorkflow: boolean }[];
        expect(before.find((w) => w.project === "ISSB")).toMatchObject({ name: "Rover", hasWorkflow: false });
        const empty = (await callToolAsParsed(ISSUE_SESSION_TOKEN, "get_workflow", { project: "ISSB" })) as {
          workflow: unknown;
          statuses: string[];
          skills: unknown[];
          problems: string[];
        };
        expect(empty.workflow).toBeNull();
        expect(empty.statuses.slice(0, 3)).toEqual(["Backlog", "Needs Detail", "Refine Ready"]);
        expect(empty.skills).toEqual([]);
        expect(empty.problems[0]).toContain("no repo path");

        // A session sets the whole thing up, with a status the project does not have yet.
        const made = (await callToolAsParsed(ISSUE_SESSION_TOKEN, "update_workflow", {
          project: "issb",
          maxParallel: 4,
          statuses: {
            Refining: { kind: "agent", skill: "plan-issue", next: ["Plan Review"], model: "opus" },
            "Plan Review": {
              kind: "human",
              review: "plan",
              next: [
                { status: "Implementation Ready", label: "Approve", role: "approve" },
                { status: "Refine Ready", label: "Send back", role: "sendBack" },
              ],
            },
            "Implementation Ready": { kind: "agent", skill: "implement-issue", next: ["Validation"] },
          },
          // Not a field of a workflow: it must not be stored.
          createdAt: 1,
        })) as {
          workflow: {
            enabled: boolean;
            maxParallel: number;
            createdAt: number;
            statuses: Record<string, { skill?: string; permission?: string }>;
          };
          addedStatuses: string[];
        };
        expect(made.workflow).toMatchObject({ enabled: true, maxParallel: 4 });
        expect(made.workflow.createdAt).not.toBe(1);
        expect(made.workflow.statuses.Refining).toMatchObject({ skill: "plan-issue", model: "opus", permission: "bypass" });
        expect(made.addedStatuses).toEqual(["Validation"]);
        expect(rover().customStatuses).toEqual([{ name: "Validation" }]);

        const listed = (await callToolParsed("list_workflows")) as { project: string; statuses?: Record<string, string> }[];
        expect(listed.find((w) => w.project === "ISSB")?.statuses).toEqual({
          Refining: "agent runs plan-issue, then Plan Review",
          "Plan Review": "waits for the user (plan review)",
          "Implementation Ready": "agent runs implement-issue, then Validation",
        });

        // Only what is named changes; null clears a status.
        const changed = (await callToolParsed("update_workflow", {
          project: "ISSB",
          enabled: false,
          statuses: { "Implementation Ready": null },
        })) as { workflow: { enabled: boolean; statuses: Record<string, unknown> } };
        expect(changed.workflow.enabled).toBe(false);
        expect(Object.keys(changed.workflow.statuses)).toEqual(["Refining", "Plan Review"]);

        const replaced = (await callToolParsed("update_workflow", {
          project: "ISSB",
          replace: true,
          statuses: { "Code Review": { kind: "human", next: ["Accepted"] } },
        })) as { workflow: { statuses: Record<string, unknown> } };
        expect(Object.keys(replaced.workflow.statuses)).toEqual(["Code Review"]);
      });

      it("refuse what is not a workflow, and a project that is not there", async () => {
        const refused = (await callToolParsed("update_workflow", {
          project: "ISSB",
          statuses: { Refining: { kind: "agent", skill: "plan-issue", next: [] } },
        })) as { error: string };
        expect(refused.error).toMatch(/at least one status/);
        for (const name of ["get_workflow", "update_workflow", "delete_workflow"]) {
          expect(((await callToolParsed(name, { project: "NOPE" })) as { error: string }).error, name).toMatch(/Project not found: NOPE/);
          expect(((await callToolParsed(name, {})) as { error: string }).error, name).toMatch(/Project not found/);
        }
      });

      it("are removed, and are never a job's to change", async () => {
        const denied = (await callToolAsParsed(ISSUE_JOB_TOKEN, "update_workflow", { project: "ISSB", enabled: true })) as {
          error: string;
        };
        expect(denied.error).toBe("update_workflow is only available to: assistant, session");
        const gone = (await callToolAsParsed(ISSUE_JOB_TOKEN, "delete_workflow", { project: "ISSB" })) as { error: string };
        expect(gone.error).toBe("delete_workflow is only available to: assistant, session");

        expect(await callToolParsed("delete_workflow", { project: "ISSB" })).toEqual({ deleted: true });
        expect(workflowForProject(rover())).toBeUndefined();
        expect(await callToolParsed("delete_workflow", { project: "ISSB" })).toEqual({ deleted: false });
      });

      it("has reusable workflows a project can select, read and leave", async () => {
        const created = (await callToolParsed("update_reusable_workflow", {
          name: "Frontend",
          maxParallel: 3,
          statuses: {
            Refining: { kind: "agent", skill: "plan-issue", next: ["Plan Review"] },
          },
        })) as { workflow: { id: string; name: string } };
        const reusableId = created.workflow.id;
        expect(created.workflow.name).toBe("Frontend");

        const listed = (await callToolParsed("list_reusable_workflows")) as { id: string; name: string; usedBy: string[] }[];
        expect(listed.find((w) => w.id === reusableId)).toMatchObject({ name: "Frontend", usedBy: [] });

        const read = (await callToolParsed("get_reusable_workflow", { reusable: "frontend" })) as {
          workflow: { id: string };
          usedBy: unknown[];
          statuses: string[];
        };
        expect(read.workflow.id).toBe(reusableId);
        expect(read.usedBy).toEqual([]);
        expect(read.statuses).toContain("Refining");

        const selected = (await callToolParsed("update_workflow", { project: "ISSB", reusable: "Frontend" })) as {
          source: { kind: string; name?: string };
        };
        expect(selected.source).toMatchObject({ kind: "reusable", name: "Frontend" });

        const rows = (await callToolParsed("list_workflows")) as { project: string; source: { kind: string; name?: string } }[];
        expect(rows.find((row) => row.project === "ISSB")?.source).toMatchObject({ kind: "reusable", name: "Frontend" });

        const refusedRules = (await callToolParsed("update_workflow", {
          project: "ISSB",
          statuses: { "Plan Review": { kind: "human", next: ["Accepted"] } },
        })) as { error: string };
        expect(refusedRules.error).toContain("update_reusable_workflow");

        const refusedDelete = (await callToolParsed("delete_reusable_workflow", { reusable: "Frontend" })) as { error: string };
        expect(refusedDelete.error).toContain("Rover");

        const detached = (await callToolParsed("update_workflow", { project: "ISSB", reusable: null })) as {
          source: { kind: string };
        };
        expect(detached.source.kind).not.toBe("reusable");
        expect(await callToolParsed("delete_reusable_workflow", { reusable: "Frontend" })).toEqual({ deleted: true });
      });

      describe("beside the main one", () => {
        type Made = { name: string; workflow: { id?: string; statuses: Record<string, unknown> }; addedStatuses: string[]; error?: string };
        const update = async (args: Record<string, unknown>) =>
          (await callToolParsed("update_workflow", { project: "ISSB", ...args })) as Made;
        const ONBOARDING = {
          Onboarding: { kind: "agent", skill: "onboard-supplier", next: ["Validation"] },
          Validation: { kind: "agent", skill: "check-supplier", next: ["Done", "Onboarding"] },
        };

        beforeAll(async () => {
          await update({ statuses: { Refining: { kind: "agent", skill: "plan-issue", next: ["Plan Review"] } } });
        });
        afterAll(async () => {
          await callToolParsed("delete_workflow", { project: "ISSB" });
        });

        it("are made by name, listed, read, renamed and changed by name", async () => {
          const made = await update({ name: "Supplier onboarding", statuses: ONBOARDING });
          expect(made).toMatchObject({ name: "Supplier onboarding", addedStatuses: ["Onboarding"] });
          expect(made.workflow.id).toBeTruthy();

          const row = ((await callToolParsed("list_workflows")) as { project: string }[]).find((w) => w.project === "ISSB");
          expect(row).toMatchObject({
            name: "Rover",
            workflow: "Main",
            statuses: { Refining: "agent runs plan-issue, then Plan Review" },
            others: [
              {
                workflow: "Supplier onboarding",
                source: { kind: "own" },
                enabled: true,
                statuses: { Validation: "agent runs check-supplier, then Done or Onboarding" },
              },
            ],
          });

          const renamed = await update({ workflow: "supplier onboarding", name: "Onboard", statuses: { Onboarding: null } });
          expect(renamed).toMatchObject({ name: "Onboard", workflow: { id: made.workflow.id } });
          expect(Object.keys(renamed.workflow.statuses)).toEqual(["Validation"]);
          const read = (await callToolParsed("get_workflow", { project: "ISSB", workflow: "Onboard" })) as { id: string; others: unknown };
          expect(read).toMatchObject({ id: made.workflow.id, others: [{ id: null, name: "Main" }] });
          // The main one is named the same way, and is still the main one.
          expect((await update({ workflow: "Main", name: "Feature" })).workflow).not.toHaveProperty("id");
          expect((await update({ enabled: true })).name).toBe("Feature");
        });

        it("refuse a name that is taken or not there, and rules sent with a reusable one", async () => {
          expect((await update({ name: "onboard" })).error).toMatch(/already has a workflow called "Onboard"/);
          expect((await update({ workflow: "Refactor", enabled: true })).error).toBe(
            'Rover has no workflow called "Refactor". It has: Feature, Onboard',
          );
          expect((await update({ workflow: "Onboard", reusable: "Frontend" })).error).toContain("Give it without `workflow`");
        });

        it("can be a reusable one", async () => {
          await callToolParsed("update_reusable_workflow", {
            name: "Investigation",
            statuses: { Triage: { kind: "human", next: ["Done"] } },
          });
          expect(await update({ reusable: "Investigation", alongside: true })).toMatchObject({
            name: "Investigation",
            source: { kind: "reusable", name: "Investigation" },
          });
          expect(((await callToolParsed("list_reusable_workflows")) as { usedBy: string[] }[])[0].usedBy).toEqual(["ISSB"]);
          expect(await callToolParsed("delete_workflow", { project: "ISSB", workflow: "Investigation" })).toEqual({ deleted: true });
          expect(await callToolParsed("delete_reusable_workflow", { reusable: "Investigation" })).toEqual({ deleted: true });
        });

        it("are given to an issue as it is created or changed, though not by a workflow's own agent", async () => {
          type Reply = { key: string; workflow?: string; error?: string };
          const { created } = (await callToolParsed("create_issue", {
            project: "ISSB",
            title: "Onboard Example Supplies",
            workflow: "Onboard",
            status: "Validation",
          })) as { created: Reply };
          expect(created.workflow).toBe("Onboard");
          expect(stored(created.key).workflowId).toBeTruthy();
          expect(await callToolParsed("get_issue", { key: created.key })).toMatchObject({ workflow: "Onboard" });
          const listed = (await callToolParsed("list_issues", { project: "ISSB" })) as Reply[];
          expect(listed.find((i) => i.key === created.key)?.workflow).toBe("Onboard");
          expect(((await callToolParsed("create_issue", { project: "ISSB", title: "No", workflow: "Nope" })) as Reply).error).toMatch(
            /It has: Feature, Onboard/,
          );

          // Where its agent may move it is the issue's own workflow's to say.
          registerWorkflowRunContext("stage-token-onboard", {
            projectId: rover().id,
            workStatus: "Validation",
            skill: "check-supplier",
            runId: "r",
            issueKey: created.key,
            sessionId: "s",
          });
          const asAgent = async (args: Record<string, unknown>) =>
            (await callToolAsParsed("stage-token-onboard", "update_issue", { key: created.key, ...args })) as Reply;
          expect((await asAgent({ status: "Plan Review" })).error).toContain('It can move it to: "Done", "Onboarding".');
          expect((await asAgent({ workflow: "Feature" })).error).toBe(
            "An agent a workflow started cannot change the workflow of an issue.",
          );
          // Naming the one it has is no change.
          expect((await asAgent({ workflow: "Onboard" })).error).toBeUndefined();

          expect(await callToolParsed("update_issue", { key: created.key, workflow: null })).toEqual({
            key: created.key,
            changed: { workflow: { from: "Onboard", to: "Feature" } },
          });
          expect(stored(created.key).workflowId).toBeUndefined();
          expect(await callToolParsed("get_issue", { key: created.key })).toMatchObject({ workflow: "Feature" });
          expect(
            ((await callToolParsed("list_issues", { project: "ISSB" })) as Reply[]).find((i) => i.key === created.key),
          ).not.toHaveProperty("workflow");
        });
      });

      it("keeps the reusable tools away from jobs", async () => {
        for (const name of ["list_reusable_workflows", "get_reusable_workflow", "update_reusable_workflow", "delete_reusable_workflow"]) {
          const denied = (await callToolAsParsed(ISSUE_JOB_TOKEN, name, { reusable: "Frontend" })) as { error: string };
          expect(denied.error, name).toBe(`${name} is only available to: assistant, session`);
        }
      });
    });

    describe("what a write answers with", () => {
      const WRITES = [
        ["update_issue", { status: "Refining", description: "Rewritten." }],
        ["add_issue_comment", { body: "Done." }],
        ["add_issue_questions", { questions: [{ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }] }],
        ["add_issue_attachment", { url: "https://example.test/shot.png", title: "Shot" }],
      ] as const;

      it("is the same few lines on an issue with a long history as on a new one", async () => {
        const make = async (title: string, description: string) =>
          ((await callToolParsed("create_issue", { project: "ISSA", title, description })) as { created: { key: string } }).created.key;
        const fresh = await make("New", "Short.");
        const long = await make("Worked on for weeks", "The requirement, at length.\n".repeat(400));
        for (let i = 0; i < 20; i++) {
          await callToolParsed("add_issue_comment", { key: long, body: "What an earlier agent found.\n".repeat(50) });
        }

        for (const [name, args] of WRITES) {
          const reply = async (key: string) => (await callTool(name, { key, ...args })) as string;
          const text = await reply(long);
          expect(text.length, name).toBeLessThan(200);
          const alike = (key: string, from: string) => from.replace(key, "KEY").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID");
          expect(alike(long, text), name).toBe(alike(fresh, await reply(fresh)));
        }
      });

      it("is said in the tool's description, with where to find the issue itself", async () => {
        const list = await mcpPost({ jsonrpc: "2.0", id: 73, method: "tools/list", params: {} });
        const { tools } = (list.body as { result: { tools: { name: string; description: string }[] } }).result;
        for (const [name] of WRITES) {
          expect(tools.find((t) => t.name === name)?.description, name).toMatch(
            / Returns .+\. For the issue as it now stands, call get_issue\.$/,
          );
        }
      });
    });

    describe("text from a file", () => {
      let dir: string;
      const MARK = "A line only the file has.";

      beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), "cockpit-issue-text-"));
        registerWorkingDir(ISSUE_SESSION_TOKEN, dir);
      });
      afterAll(() => rmSync(dir, { recursive: true, force: true }));

      function put(name: string, text: string): string {
        const file = join(dir, name);
        writeFileSync(file, text);
        return file;
      }

      /** The reply as the model gets it, checked for not repeating the text. */
      async function call(name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
        const reply = await callToolAsParsed(ISSUE_SESSION_TOKEN, name, args);
        expect(JSON.stringify(reply)).not.toContain(MARK);
        return reply as Record<string, any>;
      }

      it("becomes the description, comment and plan word for word, and the reply says only how long it was", async () => {
        const body = `# Finding\n\n${MARK}\n\n| a | b |\n|---|---|\n| <1> | &amp; “x” |\n${"Evidence.\n".repeat(3000)}`;
        const file = put("finding.md", body);
        const from = { path: file, characters: body.length };

        const created = await call("create_issue", {
          project: "ISSA",
          title: "From a file",
          descriptionFile: file,
          status: "Refine Ready",
        });
        const key = created.created.key as string;
        expect(created).toMatchObject({ created: { title: "From a file", status: "Refine Ready" }, descriptionFile: from });
        expect(getIssue(key)?.description).toBe(body);

        const longer = `${body}One more.\n`;
        const updated = await call("update_issue", { key, status: "Refining", descriptionFile: put("finding-2.md", longer) });
        expect(updated).toEqual({
          key,
          changed: { description: true, status: { from: "Refine Ready", to: "Refining" } },
          descriptionFile: { path: join(dir, "finding-2.md"), characters: longer.length },
        });
        expect(getIssue(key)?.description).toBe(longer);

        const commented = await call("add_issue_comment", { key, bodyFile: file });
        expect(commented).toEqual({ key, added: { comment: expect.any(String), pictures: 0 }, bodyFile: from });
        expect(getIssue(key)?.comments[0]).toMatchObject({ id: commented.added.comment, body });

        const planned = await call("set_issue_plan", { key, contentFile: file });
        expect(planned).toEqual({ written: { version: 1 }, contentFile: from });
        expect(readIssuePlan(key).versions[0].content).toBe(body);
      });

      it("takes in the pictures a comment's file names, as it does for one written out", async () => {
        const created = await call("create_issue", { project: "ISSA", title: "Pictures from a file" });
        const key = created.created.key as string;
        const picture = put("shot.png", "png bytes");
        const reply = await call("add_issue_comment", { key, bodyFile: put("comment.md", `Done.\n\n![Phone width](${picture})`) });
        expect(reply.added.pictures).toBe(1);
        const issue = getIssue(key);
        expect(issue?.comments[0].body).toBe(`Done.\n\n![Phone width](/api/issues/${key}/attachments/${issue?.attachments[0].id})`);
      });

      it("refuses a file it cannot use, or both forms at once, and writes nothing", async () => {
        const created = await call("create_issue", { project: "ISSA", title: "Refusals", description: "As it was" });
        const key = created.created.key as string;
        const file = put("text.md", MARK);
        const count = loadIssues(projectA.id).length;

        for (const [tool, args, reason] of [
          ["create_issue", { project: "ISSA", title: "x", descriptionFile: join(dir, "missing.md") }, "does not exist"],
          ["create_issue", { project: "ISSA", title: "x", description: "y", descriptionFile: file }, "not both"],
          ["update_issue", { key, descriptionFile: "text.md" }, "absolute path"],
          ["add_issue_comment", { key, bodyFile: join(process.cwd(), "package.json") }, "must be inside one of"],
          [
            "set_issue_plan",
            { key, contentFile: join(process.env.COCKPIT_CONFIG_DIR as string, "projects.json") },
            "must be inside one of",
          ],
        ] as const) {
          expect((await call(tool, args)).error, `${tool} ${reason}`).toContain(reason);
        }

        expect(loadIssues(projectA.id)).toHaveLength(count);
        expect(getIssue(key)).toMatchObject({ description: "As it was", comments: [] });
        expect(readIssuePlan(key).versions).toEqual([]);
      });
    });

    describe("the issue's plan", () => {
      it("is written apart from the description, versioned, and read back with its review", async () => {
        const created = (await callToolParsed("create_issue", {
          project: "ISSA",
          title: "Plan test",
          description: "The requirement.",
        })) as {
          created: { key: string };
        };
        const key = created.created.key;

        const none = (await callToolParsed("get_issue", { key })) as { plan: unknown };
        expect(none.plan).toBeNull();
        expect(((await callToolParsed("get_issue_plan", { key })) as { error: string }).error).toMatch(/no plan yet/);

        const first = (await callToolAsParsed(ISSUE_JOB_TOKEN, "set_issue_plan", { key, content: "# Plan\n\nStep one." })) as {
          written: { version: number };
        };
        expect(first.written.version).toBe(1);
        // The same text again is the same version, not a new one.
        const again = (await callToolAsParsed(ISSUE_JOB_TOKEN, "set_issue_plan", { key, content: "# Plan\n\nStep one." })) as {
          unchanged: { version: number };
        };
        expect(again.unchanged.version).toBe(1);
        const second = (await callToolAsParsed(ISSUE_SESSION_TOKEN, "set_issue_plan", {
          key,
          content: "# Plan\n\nStep one.\nStep two.",
        })) as {
          written: { version: number };
        };
        expect(second.written.version).toBe(2);

        const issue = (await callToolParsed("get_issue", { key })) as {
          description: string;
          plan: { version: number; content: string; author: { kind: string }; review: unknown };
          activity: { kind: string; planVersion?: number; actor: { kind: string } }[];
        };
        expect(issue.description).toBe("The requirement.");
        expect(issue.plan).toMatchObject({
          version: 2,
          content: "# Plan\n\nStep one.\nStep two.",
          author: { kind: "session" },
          review: null,
        });
        // Each version is on the issue's activity, in its author's name, with no author field to spoof.
        expect(issue.activity.filter((a) => a.kind === "plan_written").map((a) => [a.planVersion, a.actor.kind])).toEqual([
          [1, "job"],
          [2, "session"],
        ]);

        const old = (await callToolParsed("get_issue_plan", { key, version: 1 })) as {
          plan: { version: number; content: string };
          versions: { version: number; outcome: string | null }[];
        };
        expect(old.plan).toMatchObject({ version: 1, content: "# Plan\n\nStep one." });
        expect(old.versions.map((v) => v.version)).toEqual([1, 2]);
        expect(((await callToolParsed("get_issue_plan", { key, version: 9 })) as { error: string }).error).toMatch(/no plan version 9/);
      });

      it("refuses an empty plan, a missing key and an unknown issue", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Empty plan test" })) as {
          created: { key: string };
        };
        expect(((await callToolParsed("set_issue_plan", { key: created.created.key, content: "  " })) as { error: string }).error).toMatch(
          /non-empty/,
        );
        expect(((await callToolParsed("set_issue_plan", { content: "# x" })) as { error: string }).error).toMatch(/key is required/);
        expect(((await callToolParsed("get_issue_plan", {})) as { error: string }).error).toMatch(/key is required/);
        expect(((await callToolParsed("set_issue_plan", { key: "NOPE-1", content: "# x" })) as { error: string }).error).toMatch(
          /not found/i,
        );
        expect(((await callToolParsed("get_issue_plan", { key: "NOPE-1" })) as { error: string }).error).toMatch(/not found/i);
      });
    });

    describe("add_issue_attachment", () => {
      it("copies a local screenshot into the attachments root so it outlives its source", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Attachment test" })) as {
          created: { key: string };
        };
        // The path the ui-reviewer or a session hands over is one it does not
        // own: a temp dir it rm -rf's, or a chat attachment the PTY adapter
        // deletes on the next message. Deleting it here is the real scenario.
        const src = join(process.env.COCKPIT_CONFIG_DIR as string, "transient-shot.png");
        writeFileSync(src, "png-bytes");
        const key = created.created.key;
        const result = await callToolParsed("add_issue_attachment", { key, url: src, title: "Mobile viewport, before fix" });
        rmSync(src);

        const [attachment, ...more] = stored(key).attachments;
        expect(more).toEqual([]);
        expect(attachment.url).not.toBe(src);
        expect(attachment.url).toContain(join("issue-attachments", key));
        expect(readFileSync(attachment.url, "utf-8")).toBe("png-bytes");
        expect(attachment.title).toBe("Mobile viewport, before fix");
        expect(result).toEqual({ key, added: { attachments: 1, ids: [attachment.id] } });
      });

      it("stores a remote url verbatim, with nothing to copy", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Remote attachment" })) as {
          created: { key: string };
        };
        await callToolParsed("add_issue_attachment", {
          key: created.created.key,
          url: "https://example.com/shot.png",
          title: "Remote",
        });
        expect(stored(created.created.key).attachments[0].url).toBe("https://example.com/shot.png");
      });

      it("attaches several files in one call, as one activity entry", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Batch attachment test" })) as {
          created: { key: string };
        };
        const key = created.created.key;
        const a = join(process.env.COCKPIT_CONFIG_DIR as string, "batch-a.png");
        const b = join(process.env.COCKPIT_CONFIG_DIR as string, "batch-b.png");
        writeFileSync(a, "a-bytes");
        writeFileSync(b, "b-bytes");
        await callToolParsed("add_issue_attachment", { key, url: "https://example.com/first.png", title: "First" });
        const result = await callToolParsed("add_issue_attachment", {
          key,
          attachments: [
            { url: a, title: "A" },
            { url: b, title: "B" },
          ],
        });
        const issue = stored(key);
        const batch = issue.attachments.slice(1);
        expect(batch.map((x) => x.title)).toEqual(["A", "B"]);
        expect(readFileSync(batch[0].url, "utf-8")).toBe("a-bytes");
        // One act, one entry: the noise a screenshot set used to make.
        expect(issue.activity.filter((x) => x.kind === "attachment_added")).toHaveLength(2);
        // The ids of this call's own, in the order they were given.
        expect(result).toEqual({ key, added: { attachments: 2, ids: batch.map((x) => x.id) } });
      });

      it("refuses a local path that does not exist rather than storing a dead link", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Dead link" })) as {
          created: { key: string };
        };
        const result = (await callToolParsed("add_issue_attachment", {
          key: created.created.key,
          url: "/cockpit/screenshots/does-not-exist.png",
          title: "Nope",
        })) as { error?: string };
        expect(result.error).toMatch(/does not exist/);
      });

      it("refuses a missing url or title", async () => {
        const created = (await callToolParsed("create_issue", { project: "ISSA", title: "Attachment validation test" })) as {
          created: { key: string };
        };
        const result = (await callToolParsed("add_issue_attachment", { key: created.created.key, url: "", title: "" })) as {
          error: string;
        };
        expect(result.error).toContain("required");
      });

      it("errors for an unknown key", async () => {
        const result = (await callToolParsed("add_issue_attachment", { key: "NOPE-1", url: "u", title: "t" })) as { error: string };
        expect(result.error).toContain("not found");
      });

      it("requires a key, url and title", async () => {
        const result = (await callToolParsed("add_issue_attachment", {})) as { error: string };
        expect(result.error).toContain("required");
      });
    });

    describe("list_issues filtering", () => {
      beforeAll(async () => {
        await callToolParsed("create_issue", { project: "ISSA", title: "Alpha bug", labels: ["bug"] });
        await callToolParsed("create_issue", { project: "ISSA", title: "Alpha feature", labels: ["feature"] });
        await callToolParsed("create_issue", { project: "ISSB", title: "Bravo bug", labels: ["bug"] });
      });

      it("with no filters, returns issues from every project", async () => {
        const result = (await callToolParsed("list_issues")) as { projectId: string }[];
        expect(result.some((i) => i.projectId === projectA.id)).toBe(true);
        expect(result.some((i) => i.projectId === projectB.id)).toBe(true);
      });

      it("filters by project, accepting either its prefix or its id", async () => {
        const byPrefix = (await callToolParsed("list_issues", { project: "ISSB" })) as { projectId: string }[];
        expect(byPrefix.length).toBeGreaterThan(0);
        expect(byPrefix.every((i) => i.projectId === projectB.id)).toBe(true);

        const byId = (await callToolParsed("list_issues", { project: projectB.id })) as { projectId: string }[];
        expect(byId).toEqual(byPrefix);
      });

      it("an unrecognised project filter returns an empty list, not an error", async () => {
        const result = await callToolParsed("list_issues", { project: "NOSUCHPROJECT" });
        expect(result).toEqual([]);
      });

      it("filters by status", async () => {
        const result = (await callToolParsed("list_issues", { status: "Backlog" })) as { status: string }[];
        expect(result.length).toBeGreaterThan(0);
        expect(result.every((i) => i.status === "Backlog")).toBe(true);
      });

      it("an unrecognised status is refused with the valid names, not silently emptied", async () => {
        const result = (await callToolParsed("list_issues", { status: "Todo" })) as { error: string };
        expect(result.error).toContain("Unknown status");
        expect(result.error).toContain("Backlog");
      });

      it("filters by label", async () => {
        const result = (await callToolParsed("list_issues", { label: "feature" })) as { title: string }[];
        expect(result.some((i) => i.title === "Alpha feature")).toBe(true);
        expect(result.every((i) => i.title !== "Alpha bug")).toBe(true);
      });

      it("combines project, status and label filters with AND", async () => {
        const result = (await callToolParsed("list_issues", { project: "ISSA", status: "Backlog", label: "bug" })) as {
          title: string;
          projectId: string;
        }[];
        expect(result.some((i) => i.title === "Alpha bug")).toBe(true);
        expect(result.every((i) => i.projectId === projectA.id)).toBe(true);
        // Bravo bug matches label+status but not project, so it must be excluded.
        expect(result.every((i) => i.title !== "Bravo bug")).toBe(true);
      });

      it("returns a trimmed summary, not the full issue body", async () => {
        const result = (await callToolParsed("list_issues", { project: "ISSA", label: "bug" })) as Record<string, unknown>[];
        const found = result.find((i) => i.title === "Alpha bug")!;
        expect(found).not.toHaveProperty("description");
        expect(found).not.toHaveProperty("comments");
        expect(found).not.toHaveProperty("activity");
        expect(found).not.toHaveProperty("attachments");
        expect(found.commentCount).toBe(0);
        expect(found.attachmentCount).toBe(0);
        expect(found.key).toBeDefined();
        expect(found.status).toBe("Backlog");
      });
    });

    describe("scope: every caller kind can reach the issue tools", () => {
      it("a job caller can reach every issue tool", async () => {
        const projects = await callToolAsParsed(ISSUE_JOB_TOKEN, "list_projects");
        expect(Array.isArray(projects)).toBe(true);

        const issues = await callToolAsParsed(ISSUE_JOB_TOKEN, "list_issues", { project: "ISSA" });
        expect(Array.isArray(issues)).toBe(true);

        const created = (await callToolAsParsed(ISSUE_JOB_TOKEN, "create_issue", { project: "ISSA", title: "Job reach test" })) as {
          created: { key: string };
        };
        const got = (await callToolAsParsed(ISSUE_JOB_TOKEN, "get_issue", { key: created.created.key })) as { key: string };
        expect(got.key).toBe(created.created.key);

        await callToolAsParsed(ISSUE_JOB_TOKEN, "update_issue", { key: created.created.key, priority: 1 });
        expect(stored(created.created.key).priority).toBe(1);

        await callToolAsParsed(ISSUE_JOB_TOKEN, "add_issue_attachment", {
          key: created.created.key,
          url: "https://example.test/shot.png",
          title: "Screenshot",
        });
        expect(stored(created.created.key).attachments[0].url).toBe("https://example.test/shot.png");
      });

      it("a session caller can reach every issue tool", async () => {
        const projects = await callToolAsParsed(ISSUE_SESSION_TOKEN, "list_projects");
        expect(Array.isArray(projects)).toBe(true);

        const created = (await callToolAsParsed(ISSUE_SESSION_TOKEN, "create_issue", {
          project: "ISSA",
          title: "Session reach test",
        })) as { created: { key: string } };
        const issues = (await callToolAsParsed(ISSUE_SESSION_TOKEN, "list_issues", { project: "ISSA" })) as { key: string }[];
        expect(issues.some((i) => i.key === created.created.key)).toBe(true);

        const got = (await callToolAsParsed(ISSUE_SESSION_TOKEN, "get_issue", { key: created.created.key })) as { key: string };
        expect(got.key).toBe(created.created.key);

        await callToolAsParsed(ISSUE_SESSION_TOKEN, "add_issue_attachment", {
          key: created.created.key,
          url: "https://example.test/shot2.png",
          title: "Screenshot 2",
        });
        expect(stored(created.created.key).attachments[0].url).toBe("https://example.test/shot2.png");
      });
    });

    it("advertises no delete-shaped tool for issues or projects, for any caller", async () => {
      for (const authToken of [token, ISSUE_JOB_TOKEN, ISSUE_SESSION_TOKEN]) {
        const res = await mcpPost({ jsonrpc: "2.0", id: 555, method: "tools/list", params: {} }, authToken);
        const names = ((res.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name);
        const deleteish = names.filter((n) => /delete/i.test(n) && /(issue|project)/i.test(n));
        expect(deleteish).toEqual([]);
      }
    });

    it("calling a fabricated delete_issue/delete_project tool name fails as an unknown tool, not a real deletion", async () => {
      for (const name of ["delete_issue", "delete_project"]) {
        const result = (await callToolParsed(name, { key: "ISSA-1" })) as { error: string };
        expect(result.error).toContain("Unknown tool");
      }
    });
  });

  describe("issuesEnabled gate", () => {
    const GATE_JOB_TOKEN = "job-token-for-issues-gate";
    const GATE_SESSION_TOKEN = "session-token-for-issues-gate";
    const ISSUE_TOOL_NAMES = [
      "list_projects",
      "create_project",
      "list_issues",
      "get_issue",
      "create_issue",
      "update_issue",
      "reorder_issue",
      "reorder_issue_statuses",
      "add_issue_comment",
      "add_issue_questions",
      "add_issue_attachment",
      "set_issue_plan",
      "get_issue_plan",
      "list_workflows",
      "get_workflow",
      "update_workflow",
      "delete_workflow",
      "list_reusable_workflows",
      "get_reusable_workflow",
      "update_reusable_workflow",
      "delete_reusable_workflow",
    ];

    beforeAll(() => {
      registerRunContext(GATE_JOB_TOKEN, { jobId: "job-gate-1", jobName: "Gate Job", runId: "run-gate-1" });
      registerSessionContext(GATE_SESSION_TOKEN, "session-gate-1", "Gate Session");
    });

    // Every other describe block in this file relies on issuesEnabled being on
    // (see the top-level beforeAll), so this restores it after every test here
    // rather than only at the end, in case a test fails before reaching its
    // own cleanup.
    afterEach(() => {
      setDefaults({ issuesEnabled: true });
    });

    it("hides every issue/project tool from tools/list for assistant, job and session callers when off", async () => {
      setDefaults({ issuesEnabled: false });
      for (const authToken of [token, GATE_JOB_TOKEN, GATE_SESSION_TOKEN]) {
        const res = await mcpPost({ jsonrpc: "2.0", id: 900, method: "tools/list", params: {} }, authToken);
        const names = ((res.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name);
        for (const toolName of ISSUE_TOOL_NAMES) expect(names).not.toContain(toolName);
      }
    });

    it("refuses every issue/project tool by direct call when off, even though scope alone would allow it", async () => {
      setDefaults({ issuesEnabled: false });
      for (const toolName of ISSUE_TOOL_NAMES) {
        const result = (await callToolParsed(toolName, { key: "ISSA-1", project: "ISSA", title: "t", body: "b", url: "u" })) as {
          error: string;
        };
        expect(result.error).toMatch(/disabled/i);
      }
    });

    it("shows and allows the issue tools again once turned back on, and a job/session caller too", async () => {
      setDefaults({ issuesEnabled: false });
      const off = await mcpPost({ jsonrpc: "2.0", id: 901, method: "tools/list", params: {} });
      expect(((off.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name)).not.toContain(
        "list_projects",
      );

      setDefaults({ issuesEnabled: true });
      const on = await mcpPost({ jsonrpc: "2.0", id: 902, method: "tools/list", params: {} });
      const onNames = ((on.body as { result?: { tools: { name: string }[] } })?.result?.tools ?? []).map((t) => t.name);
      for (const toolName of ISSUE_TOOL_NAMES) expect(onNames).toContain(toolName);

      // Same running server, no restart: proves getDefaults() is read fresh
      // per call rather than cached at module load.
      const projects = await callToolAsParsed(GATE_JOB_TOKEN, "list_projects");
      expect(Array.isArray(projects)).toBe(true);
      const sessionProjects = await callToolAsParsed(GATE_SESSION_TOKEN, "list_projects");
      expect(Array.isArray(sessionProjects)).toBe(true);
    });
  });

  it("returns error for unknown tool", async () => {
    const res = await mcpPost({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "nonexistent_tool", arguments: {} },
    });
    const text = (res.body as { result?: { content: { text: string }[] } })?.result?.content?.[0]?.text ?? "";
    expect(JSON.parse(text).error).toContain("Unknown tool");
  });
});
