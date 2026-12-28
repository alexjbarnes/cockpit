// Messages that never reach the CLI around a compaction.
//
// Reported live (Mac, 2026-08-18): the debug log shows `dispatched PostCompact
// ... ok` and then every subsequent send swallowed — three typed attempts each,
// repeatedly, for over a minute. A manual /compact is the one path that reports
// idle at PostCompact (session-manager.ts: the `!auto` guard — an auto-compact
// resumes its own turn, so only a manual one has no turn left to finish), so it
// is the one path that can hand the user an input box while the REPL is not
// actually ready for one.
//
// The first test here covers a second failure found while reproducing that one:
// the CLI can REFUSE a compaction ("Not enough messages to compact."), in which
// case no PreCompact/PostCompact hook ever fires and nothing else clears
// session.compacting — so every later message queues behind a compaction that
// will never finish. An empty conversation is what it refuses: since CLI
// 2.1.29x a single exchange is compacted rather than declined, so the refusal
// is provoked before the session's first message.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

async function openSession(
  page: import("@playwright/test").Page,
  harness: Harness,
  workDir: string,
  options: Record<string, unknown> = {},
): Promise<void> {
  const createRes = await page.request.post(`${harness.cockpitUrl}/api/sessions`, {
    data: { cwd: workDir, runtime: "pty", ...options },
  });
  expect(createRes.ok()).toBe(true);
  const { sessionId } = await createRes.json();
  await page.goto(`${harness.cockpitUrl}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);
  await expect(page.getByTestId("message-input")).toBeVisible();
  // Let session:connect's eager ensureProcess finish spawning the PTY before we
  // send, so the first message does not race a second spawn.
  await page.waitForTimeout(5000);
}

async function send(page: import("@playwright/test").Page, text: string): Promise<void> {
  await page.getByTestId("message-input").fill(text);
  await page.getByTestId("btn-send").click();
}

test("a refused /compact does not wedge the session", async ({ page, harness }) => {
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-nocompact-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);

  try {
    harness.mock.setScript([{ events: textResponse("first reply") }, { events: textResponse("second reply") }]);
    await openSession(page, harness, workDir);

    // Nothing to compact yet, so the CLI declines rather than compacting — no
    // PreCompact, no PostCompact, no hooks at all.
    await send(page, "/compact");
    await expect(page.getByText("Not enough messages to compact.")).toBeVisible({ timeout: 30_000 });

    // Nothing else clears session.compacting, so this queues behind a
    // compaction that already finished by declining, and never goes anywhere.
    await send(page, "first message");
    await expect(page.getByText("first reply"), "a declined compaction must not swallow the next message").toBeVisible({
      timeout: 45_000,
    });
    await send(page, "second message");
    await expect(page.getByText("second reply")).toBeVisible({ timeout: 30_000 });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("a message sent after a real /compact still reaches the CLI", async ({ page, harness }) => {
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-compact-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);
  const EXCHANGES = 4;

  try {
    harness.mock.setScript([
      ...Array.from({ length: EXCHANGES }, (_, i) => ({ events: textResponse(`reply ${i + 1}`) })),
      // The compaction's own summarisation call. Held past the 4s confirm
      // window so a /compact that is not accepted by its PreCompact hook is
      // retyped, which is the reported failure.
      { events: textResponse("Summary of the conversation so far."), delayMs: 15000 },
      { events: textResponse("post-compact reply") },
    ]);
    await openSession(page, harness, workDir);

    // Enough turns that the CLI actually compacts instead of declining.
    for (let i = 1; i <= EXCHANGES; i++) {
      await send(page, `message ${i}`);
      await expect(page.getByText(`reply ${i}`)).toBeVisible({ timeout: 30_000 });
    }

    await send(page, "/compact");
    await page.waitForTimeout(25_000);

    // The /compact itself must not be retyped while the CLI is compacting:
    // PreCompact is its acceptance signal, and there is no user turn to see.
    await expect(page.getByText(/never reached Claude/)).toHaveCount(0);

    await send(page, "after the compact");
    // The reported failure: the send is swallowed and the delivery retry gives
    // up with this banner. Name it, so a reproduction reads as itself rather
    // than as a bare timeout.
    await expect(page.getByText(/never reached Claude/)).not.toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("post-compact reply")).toBeVisible({ timeout: 30_000 });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

/** The CLI asks for a session title beside the first turn. */
const TITLE: TurnScript = { match: '"json_schema"', events: textResponse('{"title":"Compaction"}') };
/** What the CLI asks for when it compacts, and nothing else says. */
const SUMMARY_REQUEST = "detailed summary of the conversation";

const turns = (harness: Harness) =>
  harness.mock.getRequests().filter((r) => r.url.split("?")[0] === "/v1/messages" && !r.body.includes('"json_schema"'));
const summaries = (harness: Harness) => turns(harness).filter((r) => r.body.includes(SUMMARY_REQUEST));
/** The turn's request that first carried `text` to Claude. */
const carrying = (harness: Harness, text: string) => turns(harness).find((r) => !r.body.includes(SUMMARY_REQUEST) && r.body.includes(text));

/** How often the page was told the session is idle, from now on. */
function countIdles(page: import("@playwright/test").Page): () => number {
  let idles = 0;
  page.on("websocket", (ws) =>
    ws.on("framereceived", (f) => {
      const frame = String(f.payload);
      if (frame.includes('"type":"session:status"') && frame.includes('"status":"idle"')) idles++;
    }),
  );
  return () => idles;
}

const step = (n: number, inputTokens: number) => ({
  events: toolUseResponse("Bash", { command: `sleep 3; echo step ${n}` }, { inputTokens }),
});

// Claude Code can say it is compacting and carry straight on: it writes the
// summary in the background, or finds too little to compact and says nothing
// more. The turn's next words were read as it refusing a /compact. The session
// went idle mid-turn, and a message waiting for the "compaction" was sent on
// behind a /compact of cockpit's own, which the next words undid again.
test("a turn that carries on after the CLI starts compacting is left alone, and a message reaches it", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-autocompact-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);
  const idles = countIdles(page);
  try {
    harness.mock.setScript([
      TITLE,
      // Past the point where the CLI compacts, in too short a conversation.
      { events: textResponse("Hello yourself.", "end_turn", { inputTokens: 975_000 }) },
      step(1, 900_000),
      step(2, 900_000),
      step(3, 900_000),
      step(4, 900_000),
      { events: textResponse("Work done.", "end_turn", { inputTokens: 900_000 }) },
    ]);
    await openSession(page, harness, workDir, { model: "mock:claude-opus-4-8", contextSize: "1m", bypassPermissions: true });
    await send(page, "Hello");
    await expect(page.getByText("Hello yourself.")).toBeVisible({ timeout: 30_000 });
    await expect.poll(idles).toBeGreaterThan(0);
    const before = idles();

    await send(page, "Start work");
    await expect(page.getByText("Compacting...")).toBeVisible({ timeout: 15_000 });
    await send(page, "What is that key?");
    await expect(page.getByText("Compacting...")).toHaveCount(0, { timeout: 15_000 });

    await expect(page.getByText("Work done.")).toBeVisible({ timeout: 45_000 });
    // Claude had the message while it worked, once, and nothing else was typed.
    const work = turns(harness).filter((r) => r.body.includes("Start work"));
    expect(work.indexOf(carrying(harness, "What is that key?") as (typeof work)[number])).toBeGreaterThan(0);
    expect(work.at(-1)?.body.match(/What is that key\?/g)).toHaveLength(1);
    expect(summaries(harness)).toHaveLength(0);
    expect(work.some((r) => r.body.includes("/compact"))).toBe(false);

    await expect(page.getByText("What is that key?")).toHaveCount(1);
    await expect(page.getByText("Compacted", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Compaction summary")).toHaveCount(0);
    await expect.poll(idles).toBe(before + 1);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("a message sent while the CLI holds the turn up to compact is read as soon as it is done", async ({ page, harness }) => {
  test.setTimeout(120_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-autocompact-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);
  try {
    harness.mock.setScript([
      TITLE,
      { match: SUMMARY_REQUEST, events: textResponse("<summary>What happened so far.</summary>"), delayMs: 6000 },
      step(1, 100_000),
      step(2, 169_000),
      step(3, 20_000),
      step(4, 21_000),
      { events: textResponse("Work done.", "end_turn", { inputTokens: 22_000 }) },
    ]);
    await openSession(page, harness, workDir, { bypassPermissions: true });
    await send(page, "Start work");
    await expect(page.getByText("Compacting...")).toBeVisible({ timeout: 30_000 });
    await send(page, "Mind the widget");
    // With Claude Code, not waiting here for the turn to end.
    await expect(page.getByText("1 message queued")).toHaveCount(0);

    await expect(page.getByText("Compacted", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Compaction summary")).toHaveCount(1);
    await expect.poll(() => !!carrying(harness, "Mind the widget"), { timeout: 5000 }).toBe(true);
    await expect(page.getByText("Work done.")).toBeVisible({ timeout: 30_000 });
    expect(summaries(harness)).toHaveLength(1);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("a /compact sent while Claude works runs once the turn ends, and the message after it follows it", async ({ page, harness }) => {
  test.setTimeout(150_000);
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-compactlater-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);
  try {
    harness.mock.setScript([
      TITLE,
      { match: SUMMARY_REQUEST, events: textResponse("<summary>What happened so far.</summary>"), delayMs: 5000 },
      step(1, 50_000),
      step(2, 50_000),
      step(3, 50_000),
      { events: textResponse("Work done.", "end_turn", { inputTokens: 50_000 }) },
      { events: textResponse("On to the next thing.", "end_turn", { inputTokens: 9000 }) },
    ]);
    await openSession(page, harness, workDir, { bypassPermissions: true });
    await send(page, "Start work");
    await expect.poll(() => turns(harness).length, { timeout: 15_000 }).toBeGreaterThan(0);
    await send(page, "/compact");
    await expect(page.getByText("1 message queued")).toBeVisible();
    await send(page, "Then do the next thing");
    await expect(page.getByText("2 messages queued")).toBeVisible();

    await expect(page.getByText("Work done.")).toBeVisible({ timeout: 30_000 });
    expect(carrying(harness, "Then do the next thing"), "read before the compaction").toBeUndefined();
    await expect(page.getByText("On to the next thing.")).toBeVisible({ timeout: 40_000 });
    // Typed into the running turn, it was typed twice and compacted twice over.
    expect(summaries(harness)).toHaveLength(1);
    expect(summaries(harness)[0].timestamp).toBeLessThan(carrying(harness, "Then do the next thing")?.timestamp ?? 0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

// Esc during a compaction cancels it. When the summary request is already
// under way, Claude Code says so only on its own screen: no PostCompact, no
// Stop, no transcript line cockpit keeps. The session has to let go of the
// compaction anyway, or everything sent after it queues behind a compaction
// that is no longer running.
test("a message queued behind a /compact cancelled with Esc is delivered on resume", async ({ page, harness }) => {
  const workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-compactesc-"));
  mkdirSync(path.join(workDir, ".git"), { recursive: true });
  harness.trustWorkDir(workDir);
  // Built up front: setScript restarts the mock's message ids, and a reply
  // sharing an earlier one's id would be folded into it.
  const firstReply = textResponse("first reply");
  const summary = textResponse("Summary of the conversation so far.");
  const queuedReply = textResponse("reply to the queued message");
  const apiCalls = () => harness.mock.getRequests().filter((r) => r.url.split("?")[0] === "/v1/messages").length;

  try {
    harness.mock.setScript([{ events: firstReply }]);
    await openSession(page, harness, workDir);

    await send(page, "first message");
    await expect(page.getByText("first reply")).toBeVisible({ timeout: 30_000 });

    // Hold whatever the compaction asks for, and wait until it has asked.
    harness.mock.setScript([{ events: summary, delayMs: 60_000 }]);
    const before = apiCalls();
    await send(page, "/compact");
    await expect(page.getByText("Compacting...")).toBeVisible({ timeout: 15_000 });
    await expect.poll(apiCalls, { timeout: 15_000 }).toBeGreaterThan(before);

    await send(page, "queued message");
    await expect(page.getByText("1 message queued")).toBeVisible();

    harness.mock.setScript([{ events: queuedReply }]);
    await page.getByTestId("message-input").press("Escape");
    await expect(page.getByTestId("compact-cancelled")).toBeVisible({ timeout: 10_000 });

    await page.getByText("1 message paused").click();
    await page.getByRole("button", { name: "Resume queue" }).click();
    await expect(page.getByText("reply to the queued message")).toBeVisible({ timeout: 30_000 });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
