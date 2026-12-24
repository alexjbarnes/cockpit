// What has been picked on a question stays picked while the page catches up.
//
// A question reaches the page ahead of the message that asked it. The card used
// to be drawn under the messages and then again inside that message once it
// arrived, as a new card with nothing picked and Submit disabled. A reconnect
// did the same: the page clears its cards and draws what the server still
// holds. Both are timed here rather than waited for, by holding the message
// back and by dropping the socket.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { askUserQuestionResponse, textResponse } from "../mock-api/builder";
import { expect, test } from "./fixtures";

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

/** What the mock's message says above its question. */
const LEAD_IN = "I have a question.";

test("an answer being picked is kept when its message arrives and when the page reconnects", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-answer-kept-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  let holding = true;
  let held: string[] = [];
  let release = () => {};
  let disconnect = async () => {};
  await page.routeWebSocket(/\/ws\?token=/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (holding && typeof message === "string" && message.includes(LEAD_IN)) held.push(message);
      else ws.send(message);
    });
    release = () => {
      holding = false;
      for (const message of held) ws.send(message);
      held = [];
    };
    disconnect = async () => {
      await server.close();
      await ws.close();
    };
  });

  try {
    const option = (label: string) => ({ label, description: `${label}, as it says` });
    const ask = askUserQuestionResponse([
      { question: "What color?", header: "Color", multiSelect: false, options: [option("Red"), option("Blue")] },
      { question: "Which size?", header: "Size", multiSelect: false, options: [option("Small"), option("Large")] },
    ]);
    harness.mock.setScript([
      { match: '"json_schema"', events: textResponse('{"title":"Run"}') },
      { match: '"tool_result"', events: textResponse("Thanks for that.") },
      { events: ask },
    ]);

    const created = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: workDir, runtime: "pty" } });
    const { sessionId } = (await created.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000); // let the PTY finish its first spawn
    await page.getByTestId("message-input").fill("hi");
    await page.getByTestId("btn-send").click();

    // The question is here and its message is not: pick one answer and start
    // typing the other.
    const card = page.getByTestId("question-prompt");
    const typed = card.getByPlaceholder("Tell Claude what to do instead...");
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(LEAD_IN)).toHaveCount(0);
    await card.getByRole("button", { name: /^Blue/ }).click();
    await card.getByRole("button", { name: "Other" }).last().click();
    await expect(typed).toBeFocused();
    await page.keyboard.type("Extra");

    // The message arrives. The card is the same one, still being typed into.
    await expect.poll(() => held.length, { timeout: 30_000 }).toBeGreaterThan(0);
    release();
    await expect(page.getByText(LEAD_IN)).toBeVisible();
    await page.keyboard.type(" large");
    await expect(typed).toHaveValue("Extra large");
    await expect(card).toHaveCount(1);

    // The page reconnects, and draws the card again as it was.
    await card.evaluate((el) => {
      el.dataset.before = "reconnect";
    });
    await disconnect();
    await expect(page.locator('[data-testid="question-prompt"]:not([data-before])')).toBeVisible({ timeout: 30_000 });
    await expect(card).toHaveCount(1);
    await expect(typed).toHaveValue("Extra large");

    await card.getByRole("button", { name: "Submit" }).click();
    await expect(page.getByText("Thanks for that.")).toBeVisible({ timeout: 30_000 });
    const answered = harness.mock.getRequests().find((r) => r.body.includes('"tool_result"'));
    expect(answered?.body).toContain("Blue");
    expect(answered?.body).toContain("Extra large");
    // Answered, it is a read-only card in its message and nowhere else.
    await expect(card).toHaveCount(0);
    await expect(page.getByText("What color?")).toHaveCount(1);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
