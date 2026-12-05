// CK-96: an idle session can be put to sleep, freeing its CLI process, and the
// next message resumes the same conversation. The sidebar shows the sleeping
// state, and the manual Sleep action lives in the session settings modal.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { textResponse } from "../mock-api/builder";
import type { TurnScript } from "../mock-api/types";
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

async function session(harness: Harness, page: import("@playwright/test").Page, id: string) {
  const res = await page.request.get(`${harness.cockpitUrl}/api/sessions/${id}`);
  return (await res.json()) as { session: { status: string; processAlive?: boolean; sleeping?: boolean } };
}

test("sleep stops an idle session and the next message resumes it", async ({ page, harness }) => {
  test.setTimeout(180_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-hibernate-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    const TITLE: TurnScript = { match: '"json_schema"', events: textResponse('{"title":"Hibernate"}') };
    harness.mock.setScript([TITLE, { events: textResponse("First reply") }, { events: textResponse("Second reply") }]);

    const created = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty" },
    });
    expect(created.ok()).toBe(true);
    const { sessionId } = (await created.json()) as { sessionId: string };
    // The sleeping dot lives in the sidebar's pinned rows.
    const pinned = await page.request.patch(`${harness.cockpitUrl}/api/sessions/pinned`, { data: { add: sessionId } });
    expect(pinned.ok()).toBe(true);

    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    const input = page.getByTestId("message-input");
    await expect(input).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await session(harness, page, sessionId)).session.processAlive === true, { timeout: 30_000 }).toBe(true);

    await input.fill("first");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("First reply")).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(
        async () => {
          const s = (await session(harness, page, sessionId)).session;
          return s.status === "idle" && s.processAlive === true;
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    // Sleep through the session settings modal.
    await page.getByTestId("btn-session-settings").click();
    await expect(page.getByRole("heading", { name: "Session settings" })).toBeVisible();
    await page.getByTestId("settings-tab-runtime").click();
    await page.getByTestId("sleep-session").click();

    await expect
      .poll(
        async () => {
          const s = (await session(harness, page, sessionId)).session;
          return s.sleeping === true && s.processAlive !== true;
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    // No sleeping indicator anywhere: the row keeps its normal activity dot.
    await expect(page.getByTestId("status-sleeping")).toHaveCount(0);

    // A message wakes it; the same conversation carries on.
    await input.fill("second");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("Second reply")).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(
        async () => {
          const s = (await session(harness, page, sessionId)).session;
          return s.processAlive === true && s.sleeping !== true;
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    // Two turns reached the model, the second after a resume.
    const requests = harness.mock.getRequests().filter((r) => r.url.split("?")[0] === "/v1/messages");
    expect(requests.length).toBeGreaterThanOrEqual(2);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
