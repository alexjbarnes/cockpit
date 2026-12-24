import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The folder is shared by every Cockpit on the machine, so these tests get a
// temporary directory of their own rather than sweeping the real one.
const { root } = vi.hoisted(() => ({ root: { dir: "" } }));
vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal<typeof import("node:os")>();
  return { ...os, tmpdir: () => root.dir || os.tmpdir() };
});

import { removeMcpConfigFile, sweepMcpConfigFiles, writeMcpConfigFile } from "@/server/mcp/config-file";

beforeAll(() => {
  root.dir = mkdtempSync(path.join(tmpdir(), "cockpit-mcp-config-test-"));
});

afterAll(() => {
  rmSync(root.dir, { recursive: true, force: true });
});

const TOKEN_A = "aaaa1111bbbb2222cccc3333";
const TOKEN_B = "dddd4444eeee5555ffff6666";

describe("writeMcpConfigFile", () => {
  it("writes a file with type http, the correct url, and the Bearer header", () => {
    const url = "http://127.0.0.1:39999";
    const file = writeMcpConfigFile(url, TOKEN_A);

    const config = JSON.parse(readFileSync(file, "utf-8"));
    const entry = config.mcpServers?.["cockpit-config"];
    expect(entry).toBeDefined();
    expect(entry.type).toBe("http");
    expect(entry.url).toBe(`${url}/mcp`);
    expect(entry.headers?.Authorization).toBe(`Bearer ${TOKEN_A}`);
  });

  it("creates the file with mode 0600 (no group or other read)", () => {
    const file = writeMcpConfigFile("http://127.0.0.1:12345", TOKEN_A);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("different tokens produce distinct file paths", () => {
    expect(writeMcpConfigFile("http://127.0.0.1:1", TOKEN_A)).not.toBe(writeMcpConfigFile("http://127.0.0.1:1", TOKEN_B));
  });
});

describe("removeMcpConfigFile", () => {
  it("removes that token's file only", () => {
    const a = writeMcpConfigFile("http://127.0.0.1:1", TOKEN_A);
    const b = writeMcpConfigFile("http://127.0.0.1:1", TOKEN_B);
    removeMcpConfigFile(TOKEN_A);
    expect(existsSync(a)).toBe(false);
    expect(existsSync(b)).toBe(true);
  });

  it("does nothing for a token whose file has gone, or that never had one", () => {
    const a = writeMcpConfigFile("http://127.0.0.1:1", TOKEN_A);
    rmSync(a);
    expect(() => removeMcpConfigFile(TOKEN_A)).not.toThrow();
    // Once removed, a later request must not take a file somebody else wrote
    // under the same name.
    writeFileSync(a, "{}");
    removeMcpConfigFile(TOKEN_A);
    expect(existsSync(a)).toBe(true);
    expect(() => removeMcpConfigFile("never-written")).not.toThrow();
  });
});

describe("sweepMcpConfigFiles", () => {
  const dir = () => path.join(root.dir, "cockpit-mcp-config");
  const HOUR = 60 * 60 * 1000;

  function put(name: string, ageMs: number): string {
    mkdirSync(dir(), { recursive: true });
    const file = path.join(dir(), name);
    writeFileSync(file, "{}");
    const at = new Date(Date.now() - ageMs);
    utimesSync(file, at, at);
    return file;
  }

  it("removes config files over a day old and leaves newer ones and other files", async () => {
    rmSync(dir(), { recursive: true, force: true });
    const old = [put("0123456789abcdef.json", 25 * HOUR), put("fedcba9876543210.json", 900 * HOUR)];
    const recent = put("00112233445566ff.json", 23 * HOUR);
    const other = put("notes.json", 900 * HOUR);

    expect(await sweepMcpConfigFiles()).toBe(2);
    expect(old.map((f) => existsSync(f))).toEqual([false, false]);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it("carries on past an entry it cannot remove", async () => {
    rmSync(dir(), { recursive: true, force: true });
    const stuck = path.join(dir(), "1111111111111111.json");
    mkdirSync(path.join(stuck, "inside"), { recursive: true });
    const at = new Date(Date.now() - 48 * HOUR);
    utimesSync(stuck, at, at);
    const old = put("2222222222222222.json", 48 * HOUR);

    expect(await sweepMcpConfigFiles()).toBe(1);
    expect(existsSync(old)).toBe(false);
  });

  it("is quiet when there is no folder", async () => {
    rmSync(dir(), { recursive: true, force: true });
    expect(await sweepMcpConfigFiles()).toBe(0);
  });
});
