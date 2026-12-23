// Task-list checkboxes in an issue description are live: clicking one rewrites
// that marker in the stored markdown and survives a reload.

import { expect, test } from "./fixtures";

test("an issue description's task checkbox toggles and persists", async ({ page, harness }) => {
  const patched = await page.request.patch(`${harness.cockpitUrl}/api/defaults`, { data: { issuesEnabled: true } });
  expect(patched.ok()).toBe(true);

  const projectRes = await page.request.post(`${harness.cockpitUrl}/api/projects`, {
    data: { name: "Checkbox project", prefix: "CHK" },
  });
  expect(projectRes.ok()).toBe(true);
  const { project } = (await projectRes.json()) as { project: { id: string } };

  const description = "- [ ] Test login\n- [ ] Test logout\n- [x] Old check";
  const issueRes = await page.request.post(`${harness.cockpitUrl}/api/issues`, {
    data: { projectId: project.id, title: "Checkbox issue", description },
  });
  expect(issueRes.ok()).toBe(true);
  const { issue } = (await issueRes.json()) as { issue: { key: string } };

  const saveFor = (key: string) =>
    page.waitForResponse((res) => res.url().endsWith(`/api/issues/${key}`) && res.request().method() === "PUT" && res.ok(), {
      timeout: 15_000,
    });

  await page.goto(`${harness.cockpitUrl}/issues/${issue.key}`);
  const first = page.getByTestId("task-checkbox-0");
  const second = page.getByTestId("task-checkbox-1");
  const old = page.getByTestId("task-checkbox-2");
  await expect(first).not.toBeChecked({ timeout: 20_000 });
  await expect(second).not.toBeChecked();
  await expect(old).toBeChecked();

  // The second box maps to the second marker, not the first.
  const saving = saveFor(issue.key);
  await second.check();
  await saving;
  await expect(second).toBeChecked();
  await expect(first).not.toBeChecked();

  await page.reload();
  await expect(page.getByTestId("task-checkbox-0")).not.toBeChecked({ timeout: 20_000 });
  await expect(page.getByTestId("task-checkbox-1")).toBeChecked();
  await expect(page.getByTestId("task-checkbox-2")).toBeChecked();

  // Unchecking writes the space back.
  const unsaving = saveFor(issue.key);
  await page.getByTestId("task-checkbox-1").uncheck();
  await unsaving;
  await page.reload();
  await expect(page.getByTestId("task-checkbox-1")).not.toBeChecked({ timeout: 20_000 });
  await expect(page.getByTestId("task-checkbox-2")).toBeChecked();

  // The other marker and the rest of the description are untouched.
  const stored = await page.request.get(`${harness.cockpitUrl}/api/issues/${issue.key}`);
  expect(stored.ok()).toBe(true);
  const body = (await stored.json()) as { issue: { description: string } };
  expect(body.issue.description).toBe("- [ ] Test login\n- [ ] Test logout\n- [x] Old check");
});
