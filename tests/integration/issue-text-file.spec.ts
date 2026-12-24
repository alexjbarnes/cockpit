// An agent files text it already has in a file by calling the issue tools with
// the file's path, so nothing is gained by calling Cockpit's MCP server from a
// script. The token a script would need is removed from disk as well, once the
// CLI it was written for has connected.
//
// Unit tests cover which files are accepted and what the tools answer. What
// needs a real CLI is that it still has the tools once that config file has
// been removed from under it, for the rest of the session.

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { textResponse, toolUseResponse } from "../mock-api/builder";
import type { TurnScript } from "../mock-api/types";
import { sessionClis } from "./cli-processes";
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

const CREATE = "mcp__cockpit-config__create_issue";
const COMMENT = "mcp__cockpit-config__add_issue_comment";
const TITLE: TurnScript = { match: '"json_schema"', events: textResponse('{"title":"Run"}') };

function callId(events: ReturnType<typeof toolUseResponse>): string {
  for (const e of events) {
    const block = (e.data as { content_block?: { type?: string; id?: string } }).content_block;
    if (block?.type === "tool_use" && block.id) return block.id;
  }
  throw new Error("no tool call in these events");
}

async function readIssue(page: Page, harness: Harness, key: string): Promise<{ description: string; comments: { body: string }[] } | null> {
  const res = await page.request.get(`${harness.cockpitUrl}/api/issues/${key}`);
  return res.ok() ? (await res.json()).issue : null;
}

/** The --mcp-config file the session's running CLI was started with. */
function mcpConfigOf(sessionId: string): string | undefined {
  return sessionClis(sessionId)[0]?.match(/--mcp-config (\S+)/)?.[1];
}

test("a session files an issue and a comment from files, after its token has left the disk", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-issue-text-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
    await page.request.post(`${harness.cockpitUrl}/api/projects`, { data: { name: "Findings", prefix: "FD" } });

    // Longer than anything a model should have to write out again.
    const mark = "Only the file says this.";
    const finding = path.join(workDir, "finding.md");
    const evidence = path.join(workDir, "evidence.md");
    const findingText = `# Cookie outlives the logout\n\n${mark}\n\n${"The same request, a minute later.\n".repeat(900)}`;
    const evidenceText = `## Evidence\n\n${mark}\n\n\`\`\`http\nGET /account HTTP/1.1\n\`\`\`\n`;
    writeFileSync(finding, findingText);
    writeFileSync(evidence, evidenceText);

    const create = toolUseResponse(CREATE, { project: "FD", title: "Cookie outlives the logout", descriptionFile: finding });
    const comment = toolUseResponse(COMMENT, { key: "FD-1", bodyFile: evidence });
    const ASK = "File the finding";
    harness.mock.setScript([
      TITLE,
      { match: callId(comment), events: textResponse("Filed as FD-1.") },
      { match: callId(create), events: comment },
      { match: ASK, events: create },
      { events: textResponse("Nothing to do.") },
    ]);

    const session = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty", name: "File it", bypassPermissions: true },
    });
    expect(session.ok()).toBe(true);
    const { sessionId } = await session.json();
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();

    // The CLI is running, was given a config file, and the file has gone.
    await expect.poll(() => mcpConfigOf(sessionId), { timeout: 30_000 }).toBeTruthy();
    const config = mcpConfigOf(sessionId) as string;
    await expect.poll(() => existsSync(config), { timeout: 30_000 }).toBe(false);

    // The PTY needs a moment before it takes input (see hello.spec.ts).
    await page.waitForTimeout(5000);
    await page.getByTestId("message-input").fill(`${ASK}.`);
    await page.getByTestId("btn-send").click();

    await expect.poll(async () => (await readIssue(page, harness, "FD-1"))?.comments.length, { timeout: 60_000 }).toBe(1);
    const issue = await readIssue(page, harness, "FD-1");
    expect(issue?.description).toBe(findingText);
    expect(issue?.comments[0].body).toBe(evidenceText);

    // Neither the calls nor their replies put the text in the conversation.
    await expect(page.getByText("Filed as FD-1.")).toBeVisible({ timeout: 30_000 });
    const requests = harness.mock.getRequests().filter((r) => r.url.split("?")[0] === "/v1/messages");
    const last = requests.find((r) => r.body.includes(callId(comment)));
    expect(last?.body).toContain(`\\"characters\\": ${findingText.length}`);
    expect(requests.some((r) => r.body.includes(mark))).toBe(false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
