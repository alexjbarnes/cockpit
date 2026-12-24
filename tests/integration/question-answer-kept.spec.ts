// What has been picked on a question stays picked while the page catches up.
//
// A question reaches the page ahead of the message that asked it. The card used
// to be drawn under the messages and then again inside that message once it
// arrived, as a new card with nothing picked and Submit disabled. A reconnect
// did the same, taking every card down and putting up what the server still
// held. Both are timed here rather than waited for, by holding the message back
// and by dropping the socket, and in both the card must be the same one, still
// being typed into. Leaving the session does take it down, so what was picked
// is remembered for coming back.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { askUserQuestionResponse, textResponse } from "../mock-api/builder";
import { expect, test } from "./fixtures";
import type { Harness } from "./harness";
import { controlSocket } from "./page-socket";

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

/** Open a new session whose model asks two questions at once. */
async function askInSession(page: Page, harness: Harness, workDir: string): Promise<string> {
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
  const url = `${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`;
  await page.goto(url);
  await expect(page.getByTestId("message-input")).toBeVisible();
  await page.waitForTimeout(5000); // let the PTY finish its first spawn
  await page.getByTestId("message-input").fill("hi");
  await page.getByTestId("btn-send").click();
  await expect(page.getByTestId("question-prompt")).toBeVisible({ timeout: 30_000 });
  return url;
}

let workDir: string;
test.beforeEach(({ harness }) => {
  workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-answer-kept-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);
});
test.afterEach(() => rmSync(workDir, { recursive: true, force: true }));

test("an answer being picked is kept as its message arrives, the page reconnects, and the reader leaves and comes back", async ({
  page,
  harness,
}) => {
  test.setTimeout(120_000);
  const socket = await controlSocket(page, (frame) => frame.includes(LEAD_IN));
  await askInSession(page, harness, workDir);

  // The question is here and its message is not: pick one answer and start
  // typing the other.
  const card = page.getByTestId("question-prompt");
  const typed = card.getByPlaceholder("Tell Claude what to do instead...");
  await expect(page.getByText(LEAD_IN)).toHaveCount(0);
  await card.getByRole("button", { name: /^Blue/ }).click();
  await card.getByRole("button", { name: "Other" }).last().click();
  await expect(typed).toBeFocused();
  await page.keyboard.type("Extra");

  // The message arrives. The card is the same one, still being typed into.
  await expect.poll(socket.held, { timeout: 30_000 }).toBeGreaterThan(0);
  socket.release();
  await expect(page.getByText(LEAD_IN)).toBeVisible();
  await page.keyboard.type(" large");
  await expect(typed).toHaveValue("Extra large");
  await expect(card).toHaveCount(1);

  // The page reconnects, and the card is still that one.
  await card.evaluate((el) => {
    el.dataset.before = "reconnect";
  });
  await socket.reconnect();
  await page.keyboard.type(", please");
  await expect(typed).toHaveValue("Extra large, please");
  await expect(card).toHaveCount(1);
  await expect(card).toHaveAttribute("data-before", "reconnect");

  // Away to another page of the app and back.
  await page.getByTestId("nav-rail-inbox").click();
  await expect(page).toHaveURL(/\/inbox/);
  await expect(card).toHaveCount(0);
  await page.goBack();
  await expect(typed).toHaveValue("Extra large, please", { timeout: 15_000 });

  await card.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Thanks for that.")).toBeVisible({ timeout: 30_000 });
  const answered = harness.mock.getRequests().find((r) => r.body.includes('"tool_result"'));
  expect(answered?.body).toContain("Blue");
  expect(answered?.body).toContain("Extra large, please");
  // Answered, it is a read-only card in its message and nowhere else.
  await expect(card).toHaveCount(0);
  await expect(page.getByText("What color?")).toHaveCount(1);
});

test("a question answered elsewhere while the page was away is gone when it reconnects", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const socket = await controlSocket(page);
  const url = await askInSession(page, harness, workDir);
  const card = page.getByTestId("question-prompt");
  await card.getByRole("button", { name: /^Red/ }).click();
  await socket.disconnect();

  // Another device answers it.
  const other = await page.context().newPage();
  await other.goto(url);
  const elsewhere = other.getByTestId("question-prompt");
  await elsewhere.getByRole("button", { name: /^Blue/ }).click();
  await elsewhere.getByRole("button", { name: /^Small/ }).click();
  await elsewhere.getByRole("button", { name: "Submit" }).click();
  await expect(other.getByText("Thanks for that.")).toBeVisible({ timeout: 30_000 });
  await other.close();

  // This page has not heard, and shows it until it is back.
  await expect(card).toHaveCount(1);
  await socket.reconnect();
  await expect(card).toHaveCount(0);
  await expect(page.getByText("Thanks for that.")).toBeVisible({ timeout: 15_000 });
});
