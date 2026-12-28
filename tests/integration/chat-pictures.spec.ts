// A picture Claude names by its path shows in the chat (CK-140). An agent that
// takes a screenshot says where it saved it, and on a phone that path is all
// there was to see.
//
// Unit tests cover finding the paths and placing the pictures. What only a real
// run shows is the whole way: the CLI makes the file, records the folder it was
// working in, and the reply's relative path is found from there, loaded by the
// page and opened over it. The second test holds the pictures back to show that
// they take their place before they load, so the end of the chat stays in view.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { textResponse, toolUseResponse } from "../mock-api/builder";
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

const TITLE: TurnScript = { match: '"json_schema"', events: textResponse('{"title":"Pictures"}') };

function callId(events: ReturnType<typeof toolUseResponse>): string {
  for (const e of events) {
    const block = (e.data as { content_block?: { type?: string; id?: string } }).content_block;
    if (block?.type === "tool_use" && block.id) return block.id;
  }
  throw new Error("no tool call in these events");
}

/** A stand-in for a screenshot: a real PNG of the given size. */
async function draw(page: Page, file: string, width: number, height: number, label: string): Promise<void> {
  const canvas = await page.context().newPage();
  await canvas.setViewportSize({ width, height });
  await canvas.setContent(
    `<body style="margin:0;height:100vh;display:grid;place-items:center;background:#0f766e;font:600 28px system-ui;color:#fff">${label}</body>`,
  );
  await canvas.screenshot({ path: file });
  await canvas.close();
}

/** The picture has really loaded, at the size of the file it came from. */
async function expectLoaded(img: Locator, width: number): Promise<void> {
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => (el.complete ? el.naturalWidth : 0)), { timeout: 15_000 }).toBe(width);
}

const pictures = (page: Page) => page.getByTestId("message-pictures").getByTestId("markdown-image").locator("img");

/** How far the end of the chat is out of view. */
const belowView = (page: Page) =>
  page.locator("[data-chat-scroll]").evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));

test.describe("pictures Claude names in the chat", () => {
  let workDir: string;

  test.beforeEach(({ harness }) => {
    workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-chat-pictures-"));
    mkdirSync(path.join(workDir, ".git"), { recursive: true });
    harness.trustWorkDir(workDir);
  });

  test.afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  test("a screenshot Claude saved shows under the reply that names it", async ({ page, harness }) => {
    test.setTimeout(120_000);
    await draw(page, path.join(workDir, "source.png"), 1200, 700, "The new page");

    // Claude saves the picture from a folder it has moved to, and names it from
    // there. The other path is one it never wrote.
    const save = toolUseResponse("Bash", {
      command: "mkdir -p web/shots && cp source.png web/shots/after.png && cd web",
      description: "Save the screenshot",
    });
    const ASK = "Show me the new page";
    harness.mock.setScript([
      TITLE,
      { match: callId(save), events: textResponse("Saved it as `shots/after.png`. There is no `shots/before.png` yet.") },
      { match: ASK, events: save },
      { events: textResponse("Nothing to do.") },
    ]);

    const session = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "pty", name: "Pictures", bypassPermissions: true },
    });
    expect(session.ok()).toBe(true);
    const { sessionId } = (await session.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.getByTestId("message-input").fill(ASK);
    await page.getByTestId("btn-send").click();

    await expect(page.locator("code", { hasText: "shots/after.png" })).toBeVisible({ timeout: 60_000 });
    await expect(pictures(page)).toHaveCount(1);
    await expectLoaded(pictures(page), 1200);
    await expect(page.locator("code", { hasText: "shots/before.png" })).toBeVisible();

    // The file is written as it was named, and what it opens is the same one.
    await page.getByRole("button", { name: "Open the picture: after.png" }).click();
    await expectLoaded(page.getByTestId("image-lightbox-image"), 1200);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("image-lightbox")).toHaveCount(0);

    // An older chat shows it too, from the browser's own copy.
    const served = page.waitForResponse((res) => res.url().includes("raw=true"));
    await page.reload();
    expect((await served).headers()["cache-control"]).toContain("immutable");
    await expectLoaded(pictures(page), 1200);
  });

  test("a Stream session shows one as the reply lands", async ({ page, harness }) => {
    test.setTimeout(120_000);
    await draw(page, path.join(workDir, "stream.png"), 800, 500, "Streamed");
    harness.mock.setScript([TITLE, { events: textResponse("It is at stream.png now.") }]);

    const session = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
      data: { cwd: workDir, runtime: "stream", name: "Pictures", bypassPermissions: true },
    });
    expect(session.ok()).toBe(true);
    const { sessionId } = (await session.json()) as { sessionId: string };
    await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
    await expect(page.getByTestId("message-input")).toBeVisible();
    await page.getByTestId("message-input").fill("Where is the picture?");
    await page.getByTestId("btn-send").click();

    await expect(page.getByText("It is at stream.png now.")).toBeVisible({ timeout: 60_000 });
    await expectLoaded(pictures(page), 800);
  });

  for (const [name, viewport] of [
    ["a desktop", { width: 1280, height: 800 }],
    ["a phone", { width: 390, height: 760 }],
  ] as const) {
    test(`on ${name}, pictures keep their place while they load`, async ({ page, harness }) => {
      test.setTimeout(90_000);
      await page.setViewportSize(viewport);
      await draw(page, path.join(workDir, "wide.png"), 1200, 700, "Wide");
      await draw(page, path.join(workDir, "tall.png"), 390, 844, "Tall");
      const sessionId = seedSession(harness, workDir, [
        ...Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}. ${"Something Claude said earlier. ".repeat(12)}`),
        `Both are done:\n\n- desktop: \`${workDir}/wide.png\`\n- phone: \`${workDir}/tall.png\``,
      ]);

      // Nothing is served until it has been measured without.
      let serve = () => {};
      const held = new Promise<void>((resolve) => {
        serve = resolve;
      });
      await page.route(/raw=true/, async (route) => {
        await held;
        await route.continue();
      });

      await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
      await expect(pictures(page)).toHaveCount(2, { timeout: 20_000 });
      const boxes = () => pictures(page).evaluateAll((all) => all.map((el) => el.getBoundingClientRect().toJSON()));
      const before = await boxes();
      expect(before[0].width / before[0].height).toBeCloseTo(1200 / 700, 1);
      expect(before[1].width / before[1].height).toBeCloseTo(390 / 844, 1);
      await expect.poll(() => belowView(page)).toBeLessThanOrEqual(1);

      serve();
      await expectLoaded(pictures(page).nth(0), 1200);
      await expectLoaded(pictures(page).nth(1), 390);
      expect(await boxes()).toEqual(before);
      expect(await belowView(page)).toBeLessThanOrEqual(1);

      // Inside the message, and never wider than the screen.
      const row = await page.getByTestId("message-pictures").evaluate((el) => ({
        overflow: el.scrollWidth - el.clientWidth,
        right: el.getBoundingClientRect().right,
      }));
      expect(row.overflow).toBeLessThanOrEqual(0);
      expect(Math.max(...before.map((box) => box.right))).toBeLessThanOrEqual(row.right);
    });
  }
});

/** A stored session in which Claude has said each of `replies`. */
function seedSession(harness: Harness, workDir: string, replies: string[]): string {
  const sessionId = "7c1d2e3f-0000-4000-8000-000000000140";
  const projectDir = path.join(harness.claudeDir, "projects", workDir.replace(/[/.]/g, "-"));
  mkdirSync(projectDir, { recursive: true });
  const entries = replies.flatMap((text, i) => [
    { type: "user", uuid: `u${i}`, parentUuid: i ? `a${i - 1}` : null, message: { role: "user", content: `Question ${i + 1}` } },
    {
      type: "assistant",
      uuid: `a${i}`,
      parentUuid: `u${i}`,
      message: {
        id: `msg_${i}`,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 10 },
      },
    },
  ]);
  // The last turn's end: without it cockpit carries the turn on.
  const ended = { type: "system", subtype: "turn_duration", durationMs: 1000, parentUuid: `a${replies.length - 1}` };
  const lines = [...entries, ended].map((entry, i) =>
    JSON.stringify({ sessionId, cwd: workDir, timestamp: new Date(Date.UTC(2026, 11, 24, 9, 0, i)).toISOString(), ...entry }),
  );
  writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), `${lines.join("\n")}\n`);
  writeFileSync(
    path.join(harness.configDir, "session-prefs.json"),
    JSON.stringify({
      [sessionId]: {
        name: "Pictures",
        cliSessionId: sessionId,
        runtime: "pty",
        model: "mock:claude-sonnet-4-6",
        modelSlots: { main: "mock:claude-sonnet-4-6", mainContext: "200k" },
        contextSize: "200k",
        thinkingLevel: "high",
        permissionMode: "bypass",
        sandbox: { enabled: false },
      },
    }),
  );
  return sessionId;
}
