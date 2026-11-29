// Regression: gauge denominator must stay at 1M after a message round-trip
// in PTY mode when the session is configured for 1M context.
//
// Background — commit f0f51d6 (May 2026): a user sets context size to 1M via
// the UI, the gauge briefly shows percentage of 1M, then flips back to 200K
// after the first message. Root causes:
//   - createSession/ensureSession hardcoded contextWindowSize=200_000 while
//     info.contextSize correctly tracked the user's pick
//   - PTY transcript-watcher emitted lastUsage.total from parseLines, which
//     defaults to 200_000 because the persisted JSONL has no result.modelUsage
//   - stream-mode extractContextWindowSize overwrote the user's pick with the
//     CLI's reported model.contextWindow (catalog default)
//
// Fix: session.contextWindowSize is now the single source of truth, derived
// from info.contextSize. This test exercises the PTY transcript-watcher path
// end-to-end — if the denominator regresses to 200k after a message, this
// test catches it.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { textResponse } from "../mock-api/builder";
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

test("gauge denominator stays at 1M after a message round-trip in PTY mode", async ({ page, harness }) => {
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-ctx-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    harness.mock.setScript([{ events: textResponse("ack") }]);

    // Create the session with contextSize=1m so it starts in the configuration
    // that historically regressed to 200k after the first message.
    const createRes = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty", model: "mock:claude-sonnet-4-6", contextSize: "1m" },
    });
    expect(createRes.ok()).toBe(true);
    const { sessionId } = await createRes.json();

    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000);

    // Send a turn — this exercises the transcript-watcher → usage emit path
    // that was the regression site.
    await page.getByTestId("message-input").fill("hi");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("ack")).toBeVisible({ timeout: 30_000 });

    // Open the context indicator modal and read the total. formatTokens
    // renders any value >= 1000 as "<value/1000>.0k", so 1_000_000 → "1000.0k".
    await page.getByTestId("context-indicator").click();
    await expect(page.getByTestId("context-total")).toBeVisible();
    const totalText = await page.getByTestId("context-total").textContent();
    expect(totalText).toBe("1000.0k total");
    // Sanity: ensure we didn't regress to 200k.
    expect(totalText).not.toBe("200.0k total");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("the context panel keeps its height and buttons while session totals load", async ({ page, harness }) => {
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-ctx-height-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    harness.mock.setScript([{ events: textResponse("ack") }]);
    const createRes = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty", model: "mock:claude-sonnet-4-6" },
    });
    expect(createRes.ok()).toBe(true);
    const { sessionId } = await createRes.json();
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.waitForTimeout(5000);
    await page.getByTestId("message-input").fill("hi");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("ack")).toBeVisible({ timeout: 30_000 });

    // Hold the usage scan so the panel is measured while it is still loading.
    await page.route("**/api/sessions/*/usage**", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      await route.continue();
    });

    await page.getByTestId("context-indicator").click();
    const panel = page.getByTestId("context-usage");
    const compact = page.getByRole("button", { name: "Compact now" });
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("session-totals-note")).toHaveText("Reading the session…");
    const before = await panel.boundingBox();
    const compactBefore = await compact.boundingBox();

    await expect(page.getByTestId("session-totals-note")).not.toHaveText("Reading the session…", { timeout: 15_000 });
    const after = await panel.boundingBox();
    const compactAfter = await compact.boundingBox();
    if (!before || !after || !compactBefore || !compactAfter) throw new Error("the context panel is not measurable");
    // The fixed height is the point: the panel and its buttons must not move
    // when the scan lands, or a click aimed at one lands on another.
    expect(Math.abs(after.height - before.height)).toBeLessThan(1);
    expect(Math.abs(compactAfter.y - compactBefore.y)).toBeLessThan(1);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
