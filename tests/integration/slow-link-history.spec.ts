// A session with a long history opens over a slow link.
//
// The history went out as one websocket message. The page gives up on a
// socket that has received nothing for five seconds after its ping, and a
// browser hands a message over only once all of it has arrived, so a history
// that took longer than that to download never arrived: the page reconnected,
// was sent the whole history again, and spun forever (GitHub #97). Pasted
// screenshots were most of the weight, sent inline as base64 in every history
// and every transcript update.

import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, deflateSync } from "node:zlib";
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

interface SlowProxy {
  url: string;
  /** Bytes of the chat socket delivered to the page so far, as they went over
   *  the wire: compressed, when the two ends agreed to compress. */
  socketBytes: () => number;
  /** The server's answer to each socket's upgrade, headers and all. */
  handshakes: () => string[];
  close: () => void;
}

/**
 * A TCP proxy to cockpit that sends the chat socket's bytes to the page at
 * `bytesPerSecond`, the way a slow last hop does. Pages and API calls pass at
 * full speed, so only the socket is under test.
 */
function slowSocketProxy(targetPort: number, bytesPerSecond: number): Promise<SlowProxy> {
  const TICK_MS = 50;
  const perTick = Math.max(1, Math.floor((bytesPerSecond * TICK_MS) / 1000));
  let socketBytes = 0;
  const handshakes: string[] = [];
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, "127.0.0.1");
    let socket: boolean | null = null;
    const queue: Buffer[] = [];
    let timer: ReturnType<typeof setInterval> | null = null;
    const pump = () => {
      let budget = perTick;
      while (budget > 0 && queue.length > 0) {
        const head = queue[0];
        if (head.length <= budget) {
          client.write(head);
          socketBytes += head.length;
          budget -= head.length;
          queue.shift();
        } else {
          client.write(head.subarray(0, budget));
          socketBytes += budget;
          queue[0] = head.subarray(budget);
          budget = 0;
        }
      }
      if (queue.length === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    client.on("data", (chunk: Buffer) => {
      if (socket === null) socket = chunk.toString("latin1").startsWith("GET /ws");
      upstream.write(chunk);
    });
    let answered = false;
    upstream.on("data", (chunk: Buffer) => {
      if (!socket) {
        client.write(chunk);
        return;
      }
      if (!answered) {
        answered = true;
        const text = chunk.toString("latin1");
        handshakes.push(text.slice(0, Math.max(0, text.indexOf("\r\n\r\n"))));
      }
      queue.push(chunk);
      if (!timer) timer = setInterval(pump, TICK_MS);
    });
    const end = () => {
      if (timer) clearInterval(timer);
      client.destroy();
      upstream.destroy();
    };
    for (const s of [client, upstream]) {
      s.on("close", end);
      s.on("error", end);
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        socketBytes: () => socketBytes,
        handshakes: () => handshakes,
        close: () => server.close(),
      });
    });
  });
}

/** Text that does not repeat, so no layer can shrink it much. */
function prose(seed: number, chars: number): string {
  const words: string[] = [];
  let x = seed * 2654435761;
  let length = 0;
  while (length < chars) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const word = x.toString(36);
    words.push(word);
    length += word.length + 1;
  }
  return words.join(" ");
}

/** A real PNG of random pixels: it decodes, and it does not compress. */
function noisePng(width: number, height: number, seed: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let x = seed;
  for (let i = 0; i < raw.length; i++) {
    if (i % (width * 3 + 1) === 0) continue; // filter byte: none
    x = (x * 1103515245 + 12345) % 2147483648;
    raw[i] = x >> 16;
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

type Entry = Record<string, unknown>;

/** Seed a stored session whose transcript holds `entries`, as one Cockpit made
 *  earlier would be. */
function seedSession(harness: Harness, workDir: string, sessionId: string, entries: Entry[]): void {
  const projectDir = path.join(harness.claudeDir, "projects", workDir.replace(/[/.]/g, "-"));
  mkdirSync(projectDir, { recursive: true });
  let parent: string | null = null;
  const lines = entries.map((entry, i) => {
    const uuid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
    const line = {
      parentUuid: parent,
      uuid,
      timestamp: new Date(Date.UTC(2026, 11, 15, 9, 0, i)).toISOString(),
      sessionId,
      cwd: workDir,
      ...entry,
    };
    parent = uuid;
    return JSON.stringify(line);
  });
  // The last turn ended, as the CLI records it. Without this a restored
  // session counts as cut short mid-turn and is told to carry on.
  lines.push(JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 1000, parentUuid: parent, sessionId, cwd: workDir }));
  writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), `${lines.join("\n")}\n`);
  writeFileSync(
    path.join(harness.configDir, "session-prefs.json"),
    JSON.stringify({
      [sessionId]: {
        name: "Long history",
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
}

function userText(text: string): Entry {
  return { type: "user", message: { role: "user", content: text } };
}

function assistantText(id: string, text: string): Entry {
  return {
    type: "assistant",
    message: {
      id,
      type: "message",
      role: "assistant",
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 10 },
    },
  };
}

function userScreenshot(png: Buffer, text: string): Entry {
  return {
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
        { type: "text", text },
      ],
    },
  };
}

/** Counts the chat sockets the page opens and the bytes it receives on them. */
function watchSockets(page: import("@playwright/test").Page): { opened: () => number; received: () => number } {
  let opened = 0;
  let received = 0;
  page.on("websocket", (ws) => {
    if (!/\/ws\?/.test(ws.url())) return;
    opened++;
    ws.on("framereceived", (frame) => {
      received += typeof frame.payload === "string" ? Buffer.byteLength(frame.payload) : frame.payload.length;
    });
  });
  return { opened: () => opened, received: () => received };
}

test.describe("a long history over a slow link", () => {
  let workDir: string;

  test.beforeEach(({ harness }) => {
    workDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-slow-history-"));
    mkdirSync(path.join(workDir, ".git"), { recursive: true });
    harness.trustWorkDir(workDir);
  });

  test.afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  test("loads, on the one connection, however long it takes to arrive", async ({ page, harness }) => {
    test.setTimeout(120_000);
    // About 2 MB of history, 1.2 MB compressed, at 100 KB/s: twelve seconds
    // to arrive, far past the five seconds the page waits after a ping.
    const sessionId = "5b0c1e2a-0000-4000-8000-000000000097";
    const entries: Entry[] = [];
    for (let i = 0; i < 20; i++) {
      entries.push(userText(`question ${i}`));
      entries.push(assistantText(`msg_${i}`, prose(i + 1, 100_000)));
    }
    entries.push(userText("one last thing"));
    entries.push(assistantText("msg_last", "The end of a long history."));
    seedSession(harness, workDir, sessionId, entries);

    const proxy = await slowSocketProxy(harness.cockpitPort, 100_000);
    try {
      const sockets = watchSockets(page);
      await page.goto(`${proxy.url}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);

      await expect(page.getByText("The end of a long history.")).toBeVisible({ timeout: 60_000 });
      // Connected: the composer's button is no longer the spinner.
      await expect(page.getByTitle("Connecting...")).toHaveCount(0);
      // Arriving slowly is not dying: the page kept the socket it had.
      expect(sockets.opened()).toBe(1);

      // The browser and the server agreed to compress, and the wire carried
      // less than the page read.
      expect(proxy.handshakes()).toHaveLength(1);
      expect(proxy.handshakes()[0]).toMatch(/^Sec-WebSocket-Extensions: permessage-deflate/im);
      expect(proxy.socketBytes()).toBeLessThan(sockets.received() * 0.75);
    } finally {
      proxy.close();
    }
  });

  test("sends screenshots by link, so the history itself stays small", async ({ page, harness }) => {
    test.setTimeout(120_000);
    const sessionId = "5b0c1e2a-0000-4000-8000-000000000098";
    const entries: Entry[] = [];
    for (let i = 0; i < 6; i++) {
      // 400x300 noise: about 360 KB each, 480 KB as base64.
      entries.push(userScreenshot(noisePng(400, 300, i + 1), `screenshot ${i}`));
      entries.push(assistantText(`msg_${i}`, `I see screenshot ${i}.`));
    }
    entries.push(userText("thanks"));
    entries.push(assistantText("msg_last", "Those were the screenshots."));
    seedSession(harness, workDir, sessionId, entries);

    const proxy = await slowSocketProxy(harness.cockpitPort, 150_000);
    try {
      const sockets = watchSockets(page);
      const started = Date.now();
      await page.goto(`${proxy.url}/sessions/${sessionId}?cwd=${encodeURIComponent(workDir)}`);

      await expect(page.getByText("Those were the screenshots.")).toBeVisible({ timeout: 60_000 });
      await expect(page.getByTitle("Connecting...")).toHaveCount(0);
      // 2.9 MB of pictures inline would take twenty seconds at this speed.
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(sockets.opened()).toBe(1);
      expect(sockets.received()).toBeLessThan(200_000);

      // The pictures come over HTTP instead, and show.
      const last = page.getByTestId("message-image").last();
      await last.scrollIntoViewIfNeeded();
      await expect(last).toHaveAttribute("src", /^\/api\/attachments\/[0-9a-f]{64}\.png$/);
      await expect.poll(() => last.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(400);
    } finally {
      proxy.close();
    }
  });
});
