// The file that tells a session's CLI where Cockpit's MCP server is and which
// token to call it with. The CLI reads it once, as it starts. The token is
// what says which session is calling, and anything running as the same user can
// read the file, so it is removed as soon as the CLI has connected: the tools
// are for the model to call, not for a script holding somebody's token.

import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Tokens whose file has not been removed yet. */
const onDisk = new Set<string>();

function configDir(): string {
  return path.join(tmpdir(), "cockpit-mcp-config");
}

function configFile(token: string): string {
  return path.join(configDir(), `${token.slice(0, 16)}.json`);
}

/** Write the file for one spawn of a CLI. Returns its path, for --mcp-config. */
export function writeMcpConfigFile(url: string, token: string): string {
  const file = configFile(token);
  const config = {
    mcpServers: {
      "cockpit-config": {
        type: "http",
        url: `${url}/mcp`,
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  };
  mkdirSync(configDir(), { recursive: true });
  writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  onDisk.add(token);
  return file;
}

/** Remove a token's file. The server calls this on every request, so it does
 *  nothing once the file has gone. */
export function removeMcpConfigFile(token: string): void {
  if (!onDisk.delete(token)) return;
  try {
    unlinkSync(configFile(token));
  } catch {
    // already gone
  }
}

/**
 * Remove the files nothing will read again: a CLI that never connected leaves
 * one, and so does a server that stopped before it did. The folder is shared by
 * every Cockpit this user runs, so a file is only taken once it is a day old,
 * long after the CLI it was for has started. Returns how many went.
 */
export async function sweepMcpConfigFiles(now: number = Date.now()): Promise<number> {
  const names = await readdir(configDir()).catch(() => [] as string[]);
  let removed = 0;
  for (const name of names) {
    if (!/^[0-9a-f]{16}\.json$/.test(name)) continue;
    const file = path.join(configDir(), name);
    try {
      if (now - (await stat(file)).mtimeMs < DAY_MS) continue;
      await unlink(file);
      removed++;
    } catch {
      // gone already, or another user's
    }
  }
  return removed;
}
