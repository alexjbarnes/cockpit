import { expect, type Page } from "@playwright/test";

/**
 * Take hold of the page's socket, to drop it at a chosen moment or to hold some
 * of what the server sends. Call it before the page is opened.
 */
export async function controlSocket(page: Page, hold: (frame: string) => boolean = () => false) {
  let holding = true;
  let refusing = false;
  let histories = 0;
  let held: string[] = [];
  let release = () => {};
  let drop = async () => {};

  await page.routeWebSocket(/\/ws\?token=/, (ws) => {
    if (refusing) {
      ws.close();
      return;
    }
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (typeof message === "string") {
        if (holding && hold(message)) {
          held.push(message);
          return;
        }
        if (message.startsWith('{"type":"history"')) histories++;
      }
      ws.send(message);
    });
    release = () => {
      holding = false;
      for (const message of held) ws.send(message);
      held = [];
    };
    drop = async () => {
      await server.close();
      await ws.close();
    };
  });

  return {
    held: () => held.length,
    /** Send on what was held, and hold nothing more. */
    release: () => release(),
    /** Drop the connection, and refuse another until `reconnect`. */
    async disconnect() {
      refusing = true;
      await drop();
    },
    /** Drop the connection if it is up, and wait for the page to be back in
     *  its session. */
    async reconnect() {
      const before = histories;
      if (!refusing) await drop();
      refusing = false;
      await expect.poll(() => histories, { timeout: 30_000 }).toBeGreaterThan(before);
      // The history closes what the server sends about a session's cards.
      await page.waitForTimeout(500);
    },
  };
}
