// A session has one Claude Code process, however often it is restarted while
// that process is still coming up. A stop used to find nothing to stop in the
// first moments of a start, which then went ahead anyway, and the CLI it made
// ran until the server was shut down.
//
// The unit tests hold a start at each of its waits. This drives the real thing
// through the socket, fast enough that most of the starts are caught in one,
// and checks the one that is left still works: its hooks and settings file go
// by the session's id, so they are what a careless clean-up would take.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

test("a session restarted again and again while it starts ends up with one CLI, which works", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-one-process-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);
  harness.mock.setScript([{ match: '"json_schema"', events: textResponse('{"title":"Run"}') }, { events: textResponse("Still here.") }]);

  try {
    const created = await page.request.post(`${harness.cockpitUrl}/api/sessions`, { data: { cwd: workDir, runtime: "pty" } });
    const { sessionId } = (await created.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();

    const { token } = (await (await page.request.get(`${harness.cockpitUrl}/api/auth/ws-token`)).json()) as { token: string };
    await page.evaluate(
      ({ wsUrl, sessionId }) =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(wsUrl);
          ws.onerror = () => reject(new Error("websocket failed"));
          ws.onopen = async () => {
            for (let i = 0; i < 12; i++) {
              ws.send(JSON.stringify({ type: "session:restart", sessionId }));
              // From none at all up to about how long the first steps take.
              await new Promise((r) => setTimeout(r, i));
            }
            setTimeout(() => {
              ws.close();
              resolve();
            }, 200);
          };
        }),
      { wsUrl: `${harness.cockpitUrl.replace(/^http/, "ws")}/ws?token=${token}`, sessionId },
    );

    // Long enough for the stopped ones to have gone and the last to be up.
    await page.waitForTimeout(6000);
    expect(sessionClis(sessionId)).toHaveLength(1);
    await expect(page.getByText(/exited during startup|stopped before your message/i)).toHaveCount(0);

    await page.getByTestId("message-input").fill("Are you there?");
    await page.getByTestId("btn-send").click();
    await expect(page.getByText("Still here.")).toBeVisible({ timeout: 30_000 });
    expect(sessionClis(sessionId)).toHaveLength(1);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
