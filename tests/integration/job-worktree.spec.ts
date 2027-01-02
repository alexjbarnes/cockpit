// A scheduled job whose runs each get a git worktree of their own, on the real
// CLI: what a run sees and leaves alone, what becomes of the worktree, and
// that the run can still be read and carried on once it has gone.

import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

const IDENTITY = ["-c", "user.email=it@example.com", "-c", "user.name=it"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...IDENTITY, ...args], { cwd, encoding: "utf-8" }).trim();

/** A repository with a remote, and unfinished changes in its folder. */
function makeRepo(): { root: string; repo: string; origin: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "cockpit-it-jobwt-")));
  const repo = path.join(root, "storefront");
  const origin = path.join(root, "origin.git");
  mkdirSync(path.join(repo, ".claude"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "as committed\n");
  writeFileSync(path.join(repo, ".gitignore"), ".env\n.claude/settings.local.json\n");
  writeFileSync(path.join(repo, ".worktreeinclude"), ".env\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(root, "clone", "-q", "--bare", repo, origin);
  git(repo, "remote", "add", "origin", origin);
  git(repo, "fetch", "-q", "origin");
  writeFileSync(path.join(repo, ".env"), "KEY=from-the-folder\n");
  writeFileSync(path.join(repo, ".claude", "settings.local.json"), JSON.stringify({ env: { FROM_LOCAL_SETTINGS: "yes" } }));
  writeFileSync(path.join(repo, "README.md"), "half finished\n");
  writeFileSync(path.join(repo, "draft.md"), "a draft\n");
  return { root, repo, origin };
}

async function createJob(page: Page, harness: Harness, over: Record<string, unknown>): Promise<string> {
  const res = await page.request.post(`${harness.cockpitUrl}/api/jobs`, {
    data: {
      name: "Nightly tidy",
      prompt: "Tidy up.",
      schedules: [{ type: "simple", frequency: "daily", time: "09:00" }],
      // Triggered here; the tick must not start it as well.
      enabled: false,
      bypassPermissions: true,
      maxRetries: 0,
      worktree: true,
      ...over,
    },
  });
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()).job.id;
}

interface Run {
  id: string;
  sessionId: string;
  status: string;
  error?: string;
  cwd: string;
  startedAt: number;
  completedAt: number;
  worktree?: { branch: string; base: string; left?: { files: number; commits: number }; removedAt?: number };
}

async function trigger(page: Page, harness: Harness, jobId: string): Promise<Run> {
  const res = await page.request.post(`${harness.cockpitUrl}/api/jobs/${jobId}/trigger`, { timeout: 120_000 });
  expect(res.ok(), await res.text()).toBe(true);
  return (await res.json()).run;
}

const bodies = (harness: Harness) =>
  harness.mock
    .getRequests()
    .filter((r) => r.url.split("?")[0] === "/v1/messages")
    .map((r) => r.body);

test("a run works in a worktree, leaves the folder alone, and can be read and carried on once it has gone", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const { root, repo, origin } = makeRepo();
  // Nobody has told Claude Code to trust this repository, and its local
  // settings are not read until somebody has.
  const before = git(repo, "status", "--porcelain");
  const look = toolUseResponse("Bash", {
    command: 'pwd; echo "readme: $(cat README.md)"; echo "env: $(cat .env)"; echo "local: $FROM_LOCAL_SETTINGS"; ls',
    description: "Look around",
  });
  const work = toolUseResponse("Bash", {
    command: `echo tidy > tidy.txt && git add . && git ${IDENTITY.join(" ")} commit -q -m tidy && git push -q origin HEAD:main && echo pushed`,
    description: "Commit and push",
  });
  const done = textResponse("All tidy.");
  const later = textResponse("It was the README.");

  try {
    harness.mock.setScript([{ events: look }, { events: work }, { events: done }]);
    const jobId = await createJob(page, harness, { cwd: repo });
    const run = await trigger(page, harness, jobId);
    expect(run.status, run.error).toBe("success");

    // It worked in its own checkout, with the ignored file the list names and
    // the folder's own local settings, and none of what is unfinished there.
    expect(path.dirname(run.cwd)).toBe(path.join(realpathSync(harness.configDir), "worktrees"));
    const seen = bodies(harness).find((body) => body.includes("readme: ")) ?? "";
    expect(seen).toContain(`${run.cwd}\\nreadme: as committed\\nenv: KEY=from-the-folder\\nlocal: yes\\nREADME.md`);
    expect(seen).not.toContain("draft.md");
    expect(seen).toContain(`Working directory: ${run.cwd}`);

    // Its work is on the remote, and nothing is left of the worktree.
    expect(git(origin, "show", "main:tidy.txt")).toBe("tidy");
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git(repo, "branch", "--list", "job/*")).toBe("");
    expect(existsSync(run.cwd)).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe(before);
    expect(readFileSync(path.join(repo, "README.md"), "utf-8")).toBe("half finished\n");

    // The run still reads.
    await page.goto(`${harness.cockpitUrl}/jobs/${jobId}/runs/${run.id}`);
    await expect(page.getByTestId("run-worktree")).toContainText(`A worktree of ${repo}, started from origin/main`);
    await expect(page.getByTestId("run-worktree")).toContainText(
      "It was removed when the run ended. The session continues in the job's folder.",
    );
    await expect(page.getByTestId("run-worktree-kept")).toHaveCount(0);
    await page.getByRole("button", { name: "View Transcript" }).click();
    await expect(page.getByText("All tidy.")).toBeVisible();
    await page.keyboard.press("Escape");

    // And its session carries on, in the job's folder.
    harness.mock.setScript([{ events: later }]);
    await page.getByRole("button", { name: "Continue Session" }).click();
    await expect(page.getByText("All tidy.")).toBeVisible({ timeout: 15_000 });
    expect(new URL(page.url()).searchParams.get("cwd")).toBe(repo);
    await page.waitForTimeout(5000);
    await page.getByTestId("message-input").fill("What was untidy?");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("It was the README.")).toBeVisible({ timeout: 30_000 });
    const asked = bodies(harness).find((body) => body.includes("What was untidy?")) ?? "";
    expect(asked, "the model has the run's conversation, not a new one").toContain("All tidy.");
    await expect(page.getByTestId("worktree-tag")).toHaveCount(0);
    expect(existsSync(run.cwd), "opening it does not bring the folder back").toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a run that leaves work behind keeps its worktree until it is removed", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const { root, repo } = makeRepo();
  const work = toolUseResponse("Bash", {
    command: `echo a > a.txt && git add a.txt && git ${IDENTITY.join(" ")} commit -q -m a && echo b > b.txt`,
    description: "Leave work behind",
  });
  const done = textResponse("Finished, more or less.");
  const next = textResponse("Nothing to do.");

  try {
    harness.mock.setScript([{ events: work }, { events: done }, { events: next }]);
    const jobId = await createJob(page, harness, { cwd: repo });
    const run = await trigger(page, harness, jobId);
    expect(run.status, run.error).toBe("success");
    expect(run.worktree?.left).toEqual({ files: 1, commits: 1 });
    expect(existsSync(path.join(run.cwd, "b.txt"))).toBe(true);

    // The next run starts on none of it, and goes as usual.
    const second = await trigger(page, harness, jobId);
    expect(second.status, second.error).toBe("success");
    expect(second.cwd).toBe(`${run.cwd}-2`);
    expect(existsSync(second.cwd)).toBe(false);

    await page.goto(`${harness.cockpitUrl}/inbox`);
    await page.getByText("Job left work behind: Nightly tidy").click();
    await page.getByRole("link", { name: "Open the run" }).click();
    await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/runs/${run.id}$`));
    const kept = page.getByTestId("run-worktree-kept");
    await expect(kept).toContainText("The run left 1 file not committed and 1 commit not pushed, so its worktree was kept.");
    await expect(kept).toContainText(run.worktree?.branch ?? "");

    // Finished by hand since: the page says what is there now.
    git(run.cwd, "add", ".");
    git(run.cwd, "commit", "-q", "-m", "b");
    await page.reload();
    await expect(kept).toContainText("The run left 2 commits not pushed");

    await page.goto(`${harness.cockpitUrl}/jobs/${jobId}`);
    await expect(page.getByText("A new one for each run")).toBeVisible();
    await expect(page.getByText("Worktree kept")).toHaveCount(1);
    await page.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByText("Delete this job and all run history, with the worktree one of its runs left work in?")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();

    // Somebody carries on in it, then goes back and removes it, with that
    // session still open and idle.
    await page.getByText("Worktree kept").click();
    await page.getByRole("button", { name: "Continue Session" }).click();
    await expect(page.getByText("Finished, more or less.")).toBeVisible({ timeout: 15_000 });
    const session = page.url();
    expect(new URL(session).searchParams.get("cwd")).toBe(run.cwd);
    await page.waitForTimeout(5000);
    await page.goBack();
    await kept.getByRole("button", { name: "Remove Worktree" }).click();
    await expect(page.getByText(`Its commits stay on the branch ${run.worktree?.branch}.`)).toBeVisible();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.getByTestId("run-worktree")).toContainText("The run left 2 commits not pushed. The worktree has since been removed.");
    await expect(kept).toHaveCount(0);
    expect(existsSync(run.cwd)).toBe(false);
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(git(repo, "show", `${run.worktree?.branch}:b.txt`)).toBe("b");

    // The session opened there still reads, and says why it cannot go on.
    await page.goto(session);
    await expect(page.getByText("Finished, more or less.")).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("message-input").fill("Are you there?");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("The worktree this session worked in has been removed")).toBeVisible();
    await expect(page.getByTestId("untrusted-dir-card")).toHaveCount(0);
    expect(existsSync(run.cwd)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two jobs on one repository run at the same time", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const { root, repo } = makeRepo();
  try {
    const one = textResponse("One is done.");
    const two = textResponse("Two is done.");
    harness.mock.setScript([
      { match: "JOB-ONE", events: one, delayMs: 6000 },
      { match: "JOB-TWO", events: two, delayMs: 6000 },
    ]);
    const jobs = await Promise.all([
      createJob(page, harness, { name: "One", prompt: "JOB-ONE", cwd: repo }),
      createJob(page, harness, { name: "Two", prompt: "JOB-TWO", cwd: repo }),
    ]);
    const running = Promise.all(jobs.map((id) => trigger(page, harness, id)));
    await expect.poll(() => git(repo, "worktree", "list").split("\n").length, { timeout: 30_000 }).toBe(3);
    const [a, b] = await running;
    expect([a.status, b.status], `${a.error} ${b.error}`).toEqual(["success", "success"]);
    expect(a.cwd).not.toBe(b.cwd);
    expect(Math.max(a.startedAt, b.startedAt)).toBeLessThan(Math.min(a.completedAt, b.completedAt));
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the job editor offers it for a folder in a git repository", async ({ page, harness }) => {
  const { root, repo } = makeRepo();
  const plain = path.join(root, "plain");
  mkdirSync(plain);
  // The narrowest phone in use.
  await page.setViewportSize({ width: 360, height: 740 });
  try {
    await page.goto(`${harness.cockpitUrl}/jobs/new/edit`);
    const folder = page.getByPlaceholder("Leave empty for scratchpad");
    const row = page.getByTestId("job-worktree-row");
    await folder.fill(plain);
    await page.waitForTimeout(1500);
    await expect(row).toHaveCount(0);

    await folder.fill(repo);
    await expect(row).toContainText("Runs work in this folder itself");
    const toggle = row.getByRole("switch");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(row).toContainText("Each run works in a new git worktree, started from the latest origin/main");
    const box = await row.boundingBox();
    const switchBox = await toggle.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(360);
    expect((switchBox?.x ?? 0) + (switchBox?.width ?? 0)).toBeLessThanOrEqual(360);

    // Switched on, it does not vanish with the folder: it says what is wrong.
    await folder.fill(plain);
    await expect(row).toContainText("is not in a git repository");
    await page.getByPlaceholder("Weekly dependency update").fill("Tidy");
    await page.getByPlaceholder(/Check for outdated dependencies/).fill("Tidy up.");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByTestId("job-save-error")).toContainText("is not in a git repository");

    await folder.fill(repo);
    await expect(row).toContainText("started from the latest origin/main");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}$/);
    await expect(page.getByText("A new one for each run")).toBeVisible();
    await page.getByRole("button", { name: "Edit" }).click();
    await expect(row.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
