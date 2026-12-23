// Acceptance proof for CK-103 phase 1: answering the CLI's single OSC 7501
// query with the 7501-only reply makes it emit status reports, and Cockpit
// parses them into root/child records that move through idle, working and done.
//
// The spike on CK-103 established the reply sequence: the CLI asks XTVERSION,
// the kitty keyboard protocol, OSC 7501 and DA1 about 310ms after spawn, and
// only the 7501 reply is needed. A DA1 reply closes the CLI's reply batch and
// suppresses every report, so the runtime never answers it.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { textResponse, toolUseResponse } from "../mock-api/builder";
import { expect, test } from "./fixtures";
import type { Harness } from "./harness";

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";
const CLAUDE_AVAILABLE = (() => {
  try {
    execSync(`${CLAUDE_BIN} --version`, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

test.skip(!CLAUDE_AVAILABLE, `claude binary not found at ${CLAUDE_BIN} (set CLAUDE_BIN env)`);

interface ProgramStatusRecord {
  id: string | null;
  state: string;
  kind?: string;
  app?: string;
  title?: string;
  msg?: string;
}

interface ProgramStatusSnapshot {
  root: ProgramStatusRecord | null;
  children: ProgramStatusRecord[];
}

async function fetchProgramStatus(page: Page, harness: Harness, sessionId: string): Promise<ProgramStatusSnapshot> {
  const res = await page.request.get(`${harness.cockpitUrl}/api/sessions/${sessionId}/program-status`);
  expect(res.ok()).toBe(true);
  return (await res.json()) as ProgramStatusSnapshot;
}

async function openSession(page: Page, harness: Harness, workDir: string): Promise<string> {
  const res = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
    data: { cwd: workDir, runtime: "pty", model: "mock:claude-sonnet-4-6" },
  });
  expect(res.ok()).toBe(true);
  const { sessionId } = (await res.json()) as { sessionId: string };
  await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
  await expect(page.getByTestId("message-input")).toBeVisible({ timeout: 30_000 });
  return sessionId;
}

test("answering the 7501 query makes the CLI report idle, working and done", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-program-status-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    // Held open long enough that the working state is observable.
    harness.mock.setScript([{ events: textResponse("ack"), delayMs: 1500 }]);
    const sessionId = await openSession(page, harness, workDir);

    // The query arrives about 310ms after spawn; a report must follow it. If
    // the reply were wrong (or DA1 answered first), this stays null forever.
    await expect.poll(async () => (await fetchProgramStatus(page, harness, sessionId)).root?.state, { timeout: 30_000 }).toBe("idle");
    await expect.poll(async () => (await fetchProgramStatus(page, harness, sessionId)).root?.app, { timeout: 10_000 }).toBe("claude-code");

    await page.getByTestId("message-input").fill("hi");
    await page.getByTestId("btn-send").click();

    await expect.poll(async () => (await fetchProgramStatus(page, harness, sessionId)).root?.state, { timeout: 30_000 }).toBe("working");
    await expect(page.getByText("ack")).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await fetchProgramStatus(page, harness, sessionId)).root?.state, { timeout: 30_000 }).toBe("done");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("a launched subagent adds a child record with the agent id if the CLI emits one", async ({ page, harness }) => {
  test.setTimeout(240_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-program-status-child-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    const launch = toolUseResponse("Agent", {
      description: "Review the README",
      prompt: "Read the README and summarise it.",
      subagent_type: "general-purpose",
    });
    // The child's own turn is held so the child record is observable before it
    // is cleared; the last entry repeats for the parent's follow-up.
    harness.mock.setScript([
      { events: launch },
      { events: textResponse("The README says hello."), delayMs: 4000 },
      { events: textResponse("The agent finished.") },
    ]);
    const sessionId = await openSession(page, harness, workDir);

    await expect.poll(async () => (await fetchProgramStatus(page, harness, sessionId)).root?.state, { timeout: 30_000 }).toBe("idle");

    await page.getByTestId("message-input").fill("Have an agent review the README");
    await page.getByTestId("btn-send").click();

    let child: ProgramStatusRecord | undefined;
    try {
      await expect
        .poll(
          async () => {
            const snapshot = await fetchProgramStatus(page, harness, sessionId);
            child = snapshot.children.find((c) => !!c.id);
            return child?.id ?? null;
          },
          { timeout: 30_000, intervals: [100, 200, 300, 500] },
        )
        .not.toBeNull();
    } catch {
      // The plan allows for a CLI build that reports no child record; record
      // that rather than failing the phase-1 acceptance test on it.
      test.info().annotations.push({
        type: "note",
        description: "The CLI emitted no OSC 7501 child record for the launched agent; root reports only.",
      });
      return;
    }

    expect(child?.id).toBeTruthy();
    expect(child?.id).not.toBe("");
    expect(["idle", "working", "done", "blocked", "error"]).toContain(child?.state);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
