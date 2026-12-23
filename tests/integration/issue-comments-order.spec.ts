// Issue comments render newest first. The store stays append-only, so the page
// reverses the array rather than sorting by timestamp.

import { expect, test } from "./fixtures";

test("issue comments render newest first", async ({ page, harness }) => {
  const patched = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
  expect(patched.ok()).toBe(true);

  const projectRes = await page.request.post(`${harness.cockpitUrl}/api/projects`, {
    data: { name: "Comment order project", prefix: "ORD" },
  });
  expect(projectRes.ok()).toBe(true);
  const { project } = (await projectRes.json()) as { project: { id: string } };

  const issueRes = await page.request.post(`${harness.cockpitUrl}/api/issues`, {
    data: { projectId: project.id, title: "Comment order" },
  });
  expect(issueRes.ok()).toBe(true);
  const { issue } = (await issueRes.json()) as { issue: { key: string } };

  for (const body of ["First comment", "Second comment"]) {
    const res = await page.request.post(`${harness.cockpitUrl}/api/issues/${issue.key}/comments`, { data: { body } });
    expect(res.ok()).toBe(true);
  }

  await page.goto(`${harness.cockpitUrl}/issues/${issue.key}`);

  const cards = page.locator('[data-testid^="issue-comment-card-"]');
  await expect(cards).toHaveCount(2, { timeout: 20_000 });
  await expect(cards.nth(0)).toContainText("Second comment");
  await expect(cards.nth(1)).toContainText("First comment");

  // Each comment folds away and comes back; the author line stays visible.
  const first = cards.nth(0);
  const body = first.locator('[data-testid^="issue-comment-body-"]');
  const toggle = first.locator('[data-testid^="issue-comment-toggle-"]');
  await expect(body).toBeVisible();
  await toggle.click();
  await expect(body).toBeHidden();
  await expect(first.getByText("You")).toBeVisible();
  await toggle.click();
  await expect(body).toBeVisible();
});
