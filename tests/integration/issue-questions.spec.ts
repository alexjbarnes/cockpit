// CK-126: an agent posts a set of questions as an issue comment; the comment
// renders like a session's question card and the reader answers it in place.
// The answers are saved on the comment and come back after a reload.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures";

test("a question comment is answered in place and the answers persist", async ({ page, harness }) => {
  const patched = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
  expect(patched.ok()).toBe(true);

  const projectRes = await page.request.post(`${harness.cockpitUrl}/api/projects`, {
    data: { name: "Questions project", prefix: "QUE" },
  });
  expect(projectRes.ok()).toBe(true);
  const { project } = (await projectRes.json()) as { project: { id: string } };

  const issueRes = await page.request.post(`${harness.cockpitUrl}/api/issues`, {
    data: { projectId: project.id, title: "Decide the storage" },
  });
  expect(issueRes.ok()).toBe(true);
  const { issue } = (await issueRes.json()) as { issue: { key: string; id: string } };

  // Seed the comment the MCP tool writes. The tool's own storage path is
  // covered in tests/cockpit-config-server.test.ts; this spec is the reader's
  // half — the card, the save and the read-only result.
  const file = path.join(harness.configDir, "issues", `${project.id}.json`);
  const stored = JSON.parse(readFileSync(file, "utf-8")) as {
    issues: Array<{ id: string; comments: unknown[] }>;
  };
  const target = stored.issues.find((i) => i.id === issue.id) as { comments: unknown[] };
  const commentId = "question-comment-1";
  target.comments.push({
    id: commentId,
    body: "A couple of decisions before I start:",
    author: { kind: "assistant" },
    createdAt: Date.now(),
    questions: [
      {
        question: "Which database?",
        header: "Storage",
        options: [
          { label: "SQLite", description: "One file" },
          { label: "Postgres", description: "A server" },
        ],
      },
      { question: "Ship it now?", options: [{ label: "Yes" }, { label: "No" }] },
    ],
  });
  writeFileSync(file, JSON.stringify(stored, null, 2));

  await page.goto(`${harness.cockpitUrl}/issues/${issue.key}`);

  const card = page.getByTestId("issue-question-prompt");
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("A couple of decisions before I start:")).toBeVisible();
  await expect(page.getByText("Which database?")).toBeVisible();
  await expect(page.getByText("Ship it now?")).toBeVisible();

  const save = page.getByRole("button", { name: "Save answers" });
  await expect(save).toBeDisabled();
  await card.getByRole("button", { name: /SQLite/ }).click();
  await expect(save).toBeDisabled();
  await card.getByRole("button", { name: /^Yes$/ }).click();
  await expect(save).toBeEnabled();

  const saving = page.waitForResponse(
    (res) => res.url().endsWith(`/api/issues/${issue.key}/comments/${commentId}`) && res.request().method() === "PUT" && res.ok(),
    { timeout: 15_000 },
  );
  await save.click();
  await saving;

  // The card becomes the read-only result, with the chosen answers ticked.
  await expect(page.getByTestId("issue-answers")).toBeVisible();
  await expect(page.getByTestId("issue-answers")).toContainText("SQLite");
  await expect(page.getByTestId("issue-answers")).toContainText("Yes");
  await expect(page.getByTestId("issue-answers")).toContainText("Answered");
  await expect(page.getByRole("button", { name: "Save answers" })).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId("issue-answers")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("issue-answers")).toContainText("SQLite");

  const read = await page.request.get(`${harness.cockpitUrl}/api/issues/${issue.key}`);
  expect(read.ok()).toBe(true);
  const body = (await read.json()) as { issue: { comments: Array<{ id: string; answers?: Record<string, string> }> } };
  expect(body.issue.comments.find((c) => c.id === commentId)?.answers).toEqual({
    "Which database?": "SQLite",
    "Ship it now?": "Yes",
  });
});
