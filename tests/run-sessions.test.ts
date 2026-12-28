// Which sessions belong to a job's or a workflow's run, read from the runs'
// own records.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { saveRun } from "@/server/job-storage";
import { getRunSessionIds } from "@/server/run-sessions";
import { deleteWorkflowRuns, saveWorkflowRun } from "@/server/workflow-storage";

let dir: string;
let prevConfigDir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "cockpit-run-sessions-"));
  prevConfigDir = process.env.COCKPIT_CONFIG_DIR;
  process.env.COCKPIT_CONFIG_DIR = dir;
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env.COCKPIT_CONFIG_DIR;
  else process.env.COCKPIT_CONFIG_DIR = prevConfigDir;
  rmSync(dir, { recursive: true, force: true });
});

it("holds the sessions of both kinds of run, whatever became of them", () => {
  expect(getRunSessionIds().size).toBe(0);

  const run = { status: "stopped" as const, startedAt: Date.now(), toolsUsed: [], messageCount: 0, cwd: "/repo" };
  saveRun({ ...run, id: "r1", jobId: "job-1", sessionId: "from-a-job", prompt: "Do it" });
  saveWorkflowRun({
    ...run,
    id: "r2",
    sessionId: "from-a-workflow",
    workStatus: "Refining",
    skill: "plan-issue",
    issueKey: "CK-1",
    projectId: "p1",
    from: "Refining",
  });
  expect([...getRunSessionIds()].sort()).toEqual(["from-a-job", "from-a-workflow"]);

  // The record is what says so.
  deleteWorkflowRuns("CK-1");
  expect([...getRunSessionIds()]).toEqual(["from-a-job"]);
});
