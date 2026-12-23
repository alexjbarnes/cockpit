// Issue keys in a session's chat are links (CK-141). A key in Claude's reply or
// in the user's own message opens its issue over the session, as a row of the
// session's issues list does; closing it comes back to the chat.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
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

const FRAME = 'iframe[name="cockpit-page-modal"]';
const SESSION_ID = "7c1d2e3f-0000-4000-8000-000000000141";

/** Issues on, the page modal as chosen, and a project GR with issue GR-1. */
async function seedIssue(page: Page, harness: Harness, modalPagesEnabled: boolean): Promise<void> {
  const patched = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { modalPagesEnabled, issuesEnabled: true } });
  expect(patched.ok()).toBe(true);
  const { project } = await (
    await page.request.post(`${harness.cockpitUrl}/api/projects`, { data: { name: "Greeter", prefix: "GR" } })
  ).json();
  const created = await page.request.post(`${harness.cockpitUrl}/api/issues`, { data: { projectId: project.id, title: "Add a greeting" } });
  expect(created.ok()).toBe(true);
}

/** A stored session whose chat names GR-1, as a person and as Claude would. */
function seedSession(harness: Harness, workDir: string): void {
  const projectDir = path.join(harness.claudeDir, "projects", workDir.replace(/[/.]/g, "-"));
  mkdirSync(projectDir, { recursive: true });
  const base = { sessionId: SESSION_ID, cwd: workDir };
  const entries = [
    { type: "user", uuid: "u1", parentUuid: null, message: { role: "user", content: "GR-1 could we look at this, not UTF-8 again" } },
    {
      type: "assistant",
      uuid: "a1",
      parentUuid: "u1",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text: "I read GR-1. It is filed as `GR-1`, and SHA-256 has nothing to do with it." }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 10 },
      },
    },
    { type: "system", subtype: "turn_duration", durationMs: 1000, parentUuid: "a1" },
  ].map((entry, i) => JSON.stringify({ ...base, timestamp: new Date(Date.UTC(2026, 11, 15, 9, 0, i)).toISOString(), ...entry }));
  writeFileSync(path.join(projectDir, `${SESSION_ID}.jsonl`), `${entries.join("\n")}\n`);
  writeFileSync(
    path.join(harness.configDir, "session-prefs.json"),
    JSON.stringify({
      [SESSION_ID]: {
        name: "Issue keys",
        cliSessionId: SESSION_ID,
        runtime: "pty",
        model: "mock:claude-sonnet-4-6",
        modelSlots: { main: "mock:claude-sonnet-4-6", mainContext: "200k" },
        contextSize: "200k",
        thinkingLevel: "high",
        permissionMode: "bypass",
        sandbox: { enabled: false },
      },
    }),
  );
}

test.describe("issue keys in the chat", () => {
  let workDir: string;

  test.beforeEach(({ harness }) => {
    workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-issue-keys-"));
    mkdirSync(path.join(workDir, ".git"), { recursive: true });
    harness.trustWorkDir(workDir);
  });

  test.afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  test("a key in the chat opens its issue over the session", async ({ page, harness }) => {
    test.setTimeout(90_000);
    await seedIssue(page, harness, true);
    seedSession(harness, workDir);
    const sessionUrl = `${harness.cockpitUrl}/sessions/${SESSION_ID}?cwd=${encodeURIComponent(workDir)}`;
    await page.goto(sessionUrl);

    // The user's GR-1, and Claude's twice: in its text and as a code span.
    // UTF-8 and SHA-256 are no project's keys.
    const keys = page.getByTestId("issue-key-link");
    await expect(keys).toHaveCount(3, { timeout: 20_000 });
    for (const link of await keys.all()) {
      await expect(link).toHaveAttribute("href", "/issues/GR-1");
    }
    await expect(page.locator('[data-issue-key="UTF-8"], [data-issue-key="SHA-256"]')).toHaveCount(0);

    const baseUrl = page.url();
    const frame = page.frameLocator(FRAME);
    await keys.nth(1).click();
    await expect(page.getByTestId("page-modal")).toBeVisible();
    await expect(frame.getByTestId("page-modal-close")).toBeVisible({ timeout: 15_000 });
    await expect(frame.getByText("Add a greeting").first()).toBeVisible();
    // Over the session, not instead of it.
    expect(page.url()).toBe(baseUrl);
    await expect(page.getByTestId("message-input")).toBeAttached();

    await frame.getByTestId("page-modal-close").click();
    await expect(page.getByTestId("page-modal")).toHaveCount(0);
    expect(page.url()).toBe(baseUrl);

    // The key the user typed opens it the same way.
    await keys.first().click();
    await expect(frame.getByText("Add a greeting").first()).toBeVisible({ timeout: 15_000 });
  });

  test("with the page modal off, a key goes to the issue's page", async ({ page, harness }) => {
    test.setTimeout(90_000);
    await seedIssue(page, harness, false);
    seedSession(harness, workDir);
    await page.goto(`${harness.cockpitUrl}/sessions/${SESSION_ID}?cwd=${encodeURIComponent(workDir)}`);

    const keys = page.getByTestId("issue-key-link");
    await expect(keys).toHaveCount(3, { timeout: 20_000 });
    await keys.nth(1).click();
    await expect(page).toHaveURL(/\/issues\/GR-1\?from=/);
    await expect(page.getByText("Add a greeting").first()).toBeVisible({ timeout: 15_000 });
  });
});
