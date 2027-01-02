// A session opened in a directory the CLI has never seen.
//
// The CLI asks its own workspace-trust question in the terminal, and cockpit
// cannot answer it. It used to press Enter on seeing the word "trust" on
// screen, which was harmless while the dialog opened on "Yes, I trust this
// folder" and became destructive when it started opening on "No, exit": Enter
// chose Exit, the CLI quit with code 1 two seconds in, and the session showed
// "claude exited during startup" instead of asking about trust.
//
// Skips cleanly if no CLI on PATH.

import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { textResponse } from "../mock-api/builder";
import { sessionClis } from "./cli-processes";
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

test("a session in an untrusted directory asks about trust instead of failing to start", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-trust-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  // Deliberately NOT trusted: no harness.trustWorkDir(workDir).

  try {
    const createRes = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty" },
    });
    expect(createRes.ok()).toBe(true);
    const { sessionId } = (await createRes.json()) as { sessionId: string };

    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);

    // The card names the directory the CLI will not open.
    const card = page.getByTestId("untrusted-dir-card");
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card).toContainText(workDir);

    // And the failure this replaces is not what the user gets.
    await expect(page.getByText(/exited during startup/i)).toHaveCount(0);
    await expect(page.getByText("API Error")).toHaveCount(0);

    // Saying yes records the trust and starts the session.
    await page.getByRole("button", { name: /Trust this directory/ }).click();
    await expect(page.getByTestId("untrusted-dir-card")).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByTestId("message-input")).toBeVisible();

    // The one that asked is gone, not left at its question behind the new one.
    await expect.poll(() => sessionClis(sessionId).length, { timeout: 15_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(3000);
    expect(sessionClis(sessionId)).toHaveLength(1);

    // The CLI now knows the directory, so a second session there does not ask.
    const again = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty" },
    });
    const second = (await again.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${second.sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("untrusted-dir-card")).toHaveCount(0);
    await expect(page.getByText(/exited during startup/i)).toHaveCount(0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

// Claude Code keeps a repository's local settings, and its trust, with the main
// checkout. Trust noted on the folder the session is in brings the question
// straight back.
test("trusting a worktree or a subfolder of a repository with local settings starts the session", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "cockpit-it-trust-repo-")));
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "worktree");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=it@example.com", "-c", "user.name=it", ...args], { cwd: repo, stdio: "ignore" });
  mkdirSync(path.join(repo, "apps", "web"), { recursive: true });
  mkdirSync(path.join(repo, ".claude"));
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "apps", "web", "index.ts"), "export {};\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("worktree", "add", "-q", "-b", "side", worktree);
  writeFileSync(path.join(repo, ".claude", "settings.local.json"), JSON.stringify({ env: { GREETING: "hello" } }));
  const config = path.join(harness.claudeDir, ".claude.json");
  const untrusted = readFileSync(config, "utf-8");

  try {
    for (const cwd of [worktree, path.join(repo, "apps", "web")]) {
      writeFileSync(config, untrusted);
      harness.mock.setScript([{ events: textResponse("Hello from here.") }]);
      const created = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd, runtime: "pty" } });
      const { sessionId } = (await created.json()) as { sessionId: string };
      await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(cwd)}`);
      const card = page.getByTestId("untrusted-dir-card");
      // It names what the button trusts, as Claude Code's own question does.
      await expect(card.locator(".font-mono"), cwd).toHaveText(repo, { timeout: 60_000 });

      await page.getByRole("button", { name: /Trust this directory/ }).click();
      await expect(card).toHaveCount(0);
      await page.waitForTimeout(5000);
      await page.getByTestId("message-input").fill("Are you there?");
      await page.getByTestId("btn-send").click();
      await expect(page.getByText("Hello from here."), cwd).toBeVisible({ timeout: 20_000 });
      // Noted once, where Claude Code notes it when it is told so itself.
      const { projects } = JSON.parse(readFileSync(config, "utf-8")) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> };
      expect(Object.keys(projects).filter((dir) => projects[dir].hasTrustDialogAccepted)).toEqual([repo]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The question is known by its words, and a resumed conversation is painted on
// the same screen.
test("a conversation that quotes the trust question opens like any other", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-trust-quote-"));
  mkdirSync(path.join(workDir, ".git"));
  harness.trustWorkDir(workDir);
  const quote = textResponse("It asks: Is this a project you created? No, exit. Yes, I trust this folder. Yes, I trust this repository.");
  const after = textResponse("Back again.");

  try {
    harness.mock.setScript([{ events: quote }]);
    const created = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: workDir, runtime: "pty" } });
    const { sessionId } = (await created.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await page.waitForTimeout(5000);
    await page.getByTestId("message-input").fill("What does Claude Code ask?");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("Yes, I trust this repository.")).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(1000);

    await harness.restart();
    await page
      .context()
      .addCookies([{ name: "cockpit_session", value: harness.cockpitToken, url: harness.cockpitUrl, httpOnly: true, sameSite: "Strict" }]);
    harness.mock.setScript([{ events: after }]);
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByText("Yes, I trust this repository.")).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(6000);
    await expect(page.getByTestId("untrusted-dir-card")).toHaveCount(0);
    await page.getByTestId("message-input").fill("Still there?");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("Back again.")).toBeVisible({ timeout: 20_000 });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
