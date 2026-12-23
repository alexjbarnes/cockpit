// Integration test harness: mock API + cockpit server + isolated config dirs.
//
// startHarness() boots three things:
//   1. A mock Anthropic API on a random port (replays scripted SSE).
//   2. A tmpdir holding COCKPIT_CONFIG_DIR and CLAUDE_CONFIG_DIR contents.
//      Seeded with a password.json (so COCKPIT_TOKEN bypass works) and a
//      providers.json containing one custom provider that points the CLI at
//      the mock.
//   3. A cockpit server (tsx server.ts) spawned with COCKPIT_TOKEN +
//      COCKPIT_CONFIG_DIR + CLAUDE_CONFIG_DIR + a random PORT.
//
// stopHarness() tears everything down and removes the tmpdir.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { v4 as uuidv4 } from "uuid";
import type { ThinkingLevel } from "../../src/types";
import { createMockApiServer, type MockApiServer } from "../mock-api/server";

export interface Harness {
  /**
   * Grant the CLI's workspace trust for `dir`, as a user does once per
   * directory. Every spec makes a fresh mkdtemp cwd, which the CLI has never
   * seen, and an untrusted cwd now fails the spawn outright rather than being
   * typed into (see PtySession.handleTrustDialog) — so without this the CLI
   * exits at startup and the test sees only "claude exited during startup".
   */
  trustWorkDir(dir: string): void;
  mock: MockApiServer;
  cockpitPort: number;
  cockpitUrl: string;
  cockpitToken: string;
  configDir: string;
  claudeDir: string;
  /** Kill the server and every CLI it spawned, then start a new one on a new
   *  port with the same config dirs and the same mock API. The mock keeps its
   *  script and request log. `cockpitPort`/`cockpitUrl` follow the new server;
   *  the auth cookie is per origin, so callers re-add it for the new port. */
  restart(): Promise<void>;
  /** Tear down server, mock, and tmpdir. */
  stop(): Promise<void>;
}

export interface HarnessOptions {
  /** Path to the claude binary. Defaults to CLAUDE_BIN env or "claude". */
  claudeBin?: string;
  /** Override the cockpit runtime mode. Defaults to "pty". */
  runtime?: "pty" | "stream";
  /** Override the default thinking level. Defaults to "high". */
  thinkingLevel?: ThinkingLevel;
  /** Seed the built-in OpenRouter provider (key + one-model catalog) and point
   *  COCKPIT_OPENROUTER_BASE_URL at the mock API. */
  openRouterViaMock?: boolean;
  /** Seed the built-in OpenCode Zen provider (key + one model) and point
   *  COCKPIT_ZEN_BASE_URL at the mock API's OpenAI door, so zen sessions run
   *  CLI → cockpit format proxy → mock /v1/chat/completions. */
  zenViaMock?: boolean;
  /** Seed the built-in Groq provider with a stored key and one enabled model,
   *  and point COCKPIT_GROQ_BASE_URL at the mock, so "groq:<model>" sessions
   *  run against it. */
  groqViaMock?: boolean;
  /** Seed the built-in DeepSeek provider (key + one model) and point
   *  COCKPIT_DEEPSEEK_BASE_URL at the mock API, so deepseek sessions run
   *  CLI → cockpit proxy (anthropic passthrough) → mock /v1/messages. */
  deepseekViaMock?: boolean;
  /** Switch telemetry on in defaults.json, so sessions send their
   *  OpenTelemetry to this cockpit's receiver. */
  telemetry?: boolean;
  /** Runs once the config is seeded and before cockpit starts, to add files
   *  of a spec's own to it (a telemetry store, providers, session prefs). */
  prepare?: (dirs: { configDir: string; claudeDir: string }) => void;
  /** Extra keys merged into defaults.json after the harness's own, so a spec
   *  can seed a setting the run needs (streamRuntimeEnabled, a permission
   *  mode, a model). */
  defaults?: Record<string, unknown>;
}

// Process groups (pgids) of cockpit servers still running in this worker.
// stop() removes its own entry on clean teardown. The exit hook below kills
// whatever remains if the worker exits without every stop() running (a test
// throwing past its finally, an unhandled rejection ending the process). This
// is the in-worker complement to the /proc reaper in reap.ts, which catches the
// harder case of the worker being SIGKILLed.
const activeGroups = new Set<number>();
let exitHookInstalled = false;

function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // "exit" handlers must be synchronous; process.kill is. We signal the whole
  // group (-pgid) so cockpit and every CLI child die together.
  process.once("exit", () => {
    for (const pgid of activeGroups) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });
}

export async function startHarness(opts: HarnessOptions = {}): Promise<Harness> {
  const rootDir = mkdtempSync(path.join(tmpdir(), "cockpit-it-"));
  const configDir = path.join(rootDir, "cockpit");
  const claudeDir = path.join(rootDir, "claude");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });

  // Pre-seed the CLI's .claude.json so the TUI skips its onboarding flow.
  // Real users complete this once interactively on install and never see it
  // again; tests get a fresh CLAUDE_CONFIG_DIR every run, so we mimic the
  // post-onboarding state. theme + hasCompletedOnboarding skips the welcome
  // and security-notes screens. The trust prompt is handled by cockpit's
  // pty-session.handleTrustDialog at runtime — no seed needed. The bypass
  // prompt is suppressed by skipDangerousModePermissionPrompt that cockpit
  // writes into the per-session settings.json (see claude-settings.ts).
  writeFileSync(path.join(claudeDir, ".claude.json"), JSON.stringify({ theme: "dark", hasCompletedOnboarding: true }, null, 2));

  const mock = await createMockApiServer();

  seedConfig({
    configDir,
    mockUrl: `http://127.0.0.1:${mock.port}`,
    thinkingLevel: opts.thinkingLevel,
    openRouterViaMock: opts.openRouterViaMock,
    zenViaMock: opts.zenViaMock,
    groqViaMock: opts.groqViaMock,
    deepseekViaMock: opts.deepseekViaMock,
    telemetry: opts.telemetry,
    defaults: opts.defaults,
  });
  opts.prepare?.({ configDir, claudeDir });

  const cockpitPort = await getFreePort();
  const cockpitToken = uuidv4();
  const runtime = opts.runtime ?? "pty";
  const claudeBin = opts.claudeBin ?? process.env.CLAUDE_BIN ?? "claude";
  const spawnFor = (port: number) =>
    spawnCockpit({
      cockpitPort: port,
      cockpitToken,
      configDir,
      claudeDir,
      runtime,
      claudeBin,
      openRouterBaseUrl: opts.openRouterViaMock ? `http://127.0.0.1:${mock.port}` : undefined,
      zenBaseUrl: opts.zenViaMock ? `http://127.0.0.1:${mock.port}/v1` : undefined,
      groqBaseUrl: opts.groqViaMock ? `http://127.0.0.1:${mock.port}/v1` : undefined,
      deepseekBaseUrl: opts.deepseekViaMock ? `http://127.0.0.1:${mock.port}` : undefined,
    });

  let proc = spawnFor(cockpitPort);
  if (process.env.COCKPIT_IT_DEBUG === "1") captureCockpitLogs(proc);
  else drainCockpitLogs(proc);

  // Track this cockpit's process group so the exit hook can reap it if stop()
  // never runs. detached:true makes proc.pid the group leader, so pid === pgid.
  if (proc.pid) activeGroups.add(proc.pid);
  ensureExitHook();

  await waitForCockpitReady(cockpitPort);

  const harness: Harness = {
    mock,
    cockpitPort,
    cockpitUrl: `http://127.0.0.1:${cockpitPort}`,
    cockpitToken,
    configDir,
    claudeDir,
    trustWorkDir(dir: string) {
      const file = path.join(claudeDir, ".claude.json");
      const config = JSON.parse(readFileSync(file, "utf-8")) as { projects?: Record<string, unknown> };
      config.projects = { ...(config.projects ?? {}), [path.resolve(dir)]: { hasTrustDialogAccepted: true } };
      writeFileSync(file, JSON.stringify(config, null, 2));
    },
    async restart() {
      if (proc.pid) activeGroups.delete(proc.pid);
      await killProcessTree(proc);
      const port = await getFreePort();
      proc = spawnFor(port);
      if (process.env.COCKPIT_IT_DEBUG === "1") captureCockpitLogs(proc);
      else drainCockpitLogs(proc);
      if (proc.pid) activeGroups.add(proc.pid);
      harness.cockpitPort = port;
      harness.cockpitUrl = `http://127.0.0.1:${port}`;
      await waitForCockpitReady(port);
    },
    async stop() {
      if (proc.pid) activeGroups.delete(proc.pid);
      await stopProcess(proc);
      await mock.stop();
      try {
        rmSync(rootDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    },
  };
  return harness;
}

// ──────────────────────────────────────────────────────────────────────
// Config seeding
// ──────────────────────────────────────────────────────────────────────

interface SeedOpts {
  configDir: string;
  mockUrl: string;
  thinkingLevel?: ThinkingLevel;
  openRouterViaMock?: boolean;
  zenViaMock?: boolean;
  /** Seed the built-in Groq provider with a stored key and one enabled model,
   *  and point COCKPIT_GROQ_BASE_URL at the mock, so "groq:<model>" sessions
   *  run against it. */
  groqViaMock?: boolean;
  deepseekViaMock?: boolean;
  telemetry?: boolean;
  defaults?: Record<string, unknown>;
}

/** Catalog model id used by the OpenRouter integration seeding. */
export const OR_TEST_MODEL = "mockvendor/or-test:free";
/** Model id used by the OpenCode Zen integration seeding. */
export const ZEN_TEST_MODEL = "opencode/mock-model";
/** Model id used by the DeepSeek integration seeding. */
export const DEEPSEEK_TEST_MODEL = "deepseek-v4-flash";
/** Model id used by the Groq integration seeding. */
export const GROQ_TEST_MODEL = "mock-oss-120b";

function seedConfig(opts: SeedOpts): void {
  // password.json: validateSession() requires a stored password to compute
  // a signing key BEFORE the COCKPIT_TOKEN bypass kicks in. Write a dummy.
  const salt = randomBytes(32);
  const hash = scryptSync("integration-test-password", salt, 64);
  writeFileSync(path.join(opts.configDir, "password.json"), JSON.stringify({ hash: hash.toString("hex"), salt: salt.toString("hex") }));

  // providers.json: one custom provider pointing the CLI at the mock.
  // cockpit's session-manager assigns provider.envVars into the spawned CLI's
  // env, so each var is wired through:
  //   ANTHROPIC_BASE_URL    — redirects /v1/messages to the mock
  //   ANTHROPIC_AUTH_TOKEN  — CLI sends as Authorization: Bearer (no prompt).
  //     ANTHROPIC_API_KEY would trigger a TUI "Detected a custom API key in
  //     your environment, use it? 1. Yes 2. No (recommended)" prompt that the
  //     PTY can't easily dismiss.
  //   CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC — skip bootstrap, telemetry
  // Model IDs are real Anthropic names (claude-sonnet-4-6) so the CLI's
  // hardcoded model-availability list accepts them.
  const provider = {
    id: "mock",
    name: "Mock API",
    envVars: {
      ANTHROPIC_BASE_URL: opts.mockUrl,
      ANTHROPIC_AUTH_TOKEN: "mock-token",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
    },
    models: [
      {
        modelId: "claude-sonnet-4-6",
        displayName: "Mock Sonnet",
        effortLevels: ["low", "medium", "high", "xhigh", "max"],
        contextSizes: ["200k", "1m"],
      },
      {
        modelId: "claude-opus-4-7",
        displayName: "Mock Opus 4.7",
        effortLevels: ["low", "medium", "high", "xhigh", "max"],
        contextSizes: ["200k", "1m"],
      },
      {
        modelId: "claude-opus-4-8",
        displayName: "Mock Opus 4.8",
        effortLevels: ["low", "medium", "high", "xhigh", "max"],
        contextSizes: ["200k", "1m"],
      },
      {
        modelId: "claude-haiku-4-5-20251001",
        displayName: "Mock Haiku",
        effortLevels: [],
        contextSizes: ["200k"],
      },
      // Regression fixture: a model with NO contextSizes field, mirroring a
      // legacy custom-provider entry written before contextSizes existed (e.g.
      // a Deepseek config carrying the old supportsExtendedContext flag). The
      // type says contextSizes is required, but persisted JSON predating the
      // field has it undefined. Opening the session-settings dialog on such a
      // model used to crash with "Cannot read properties of undefined (reading
      // 'length')". Covered by model-selector.spec.ts.
      {
        modelId: "claude-sonnet-4-6-legacy",
        displayName: "Mock Legacy (no contextSizes)",
        effortLevels: ["high", "max"],
      },
    ],
  };
  // Optionally seed the built-in OpenRouter provider: a stored key entry plus
  // a synced catalog containing one model. Combined with the
  // COCKPIT_OPENROUTER_BASE_URL override (spawnCockpit), sessions on
  // "openrouter:<model>" route their /v1/messages traffic to the mock.
  const providersOut: unknown[] = [provider];
  if (opts.groqViaMock) {
    providersOut.unshift({
      id: "groq",
      name: "Groq",
      isBuiltin: true,
      envVars: { GROQ_API_KEY: "gsk-integration-key" },
      models: [{ modelId: GROQ_TEST_MODEL, displayName: "Mock OSS 120B", effortLevels: [], contextSizes: [] }],
      enabledModels: [GROQ_TEST_MODEL],
      syncedAt: Date.now(),
    });
  }
  if (opts.zenViaMock) {
    providersOut.unshift({
      id: "zen",
      name: "OpenCode Zen",
      isBuiltin: true,
      envVars: { OPENCODE_API_KEY: "zen-integration-key" },
      // effortLevels mirror a models.dev reasoning model: the spawn gains
      // --effort + CLAUDE_CODE_ALWAYS_ENABLE_EFFORT, and the proxy is expected
      // to map the CLI's thinking config onto reasoning_effort upstream.
      models: [{ modelId: ZEN_TEST_MODEL, displayName: ZEN_TEST_MODEL, effortLevels: ["high", "max"], contextSizes: [] }],
      enabledModels: [ZEN_TEST_MODEL],
    });
  }
  if (opts.deepseekViaMock) {
    providersOut.unshift({
      id: "deepseek",
      name: "DeepSeek",
      isBuiltin: true,
      envVars: { DEEPSEEK_API_KEY: "deepseek-integration-key" },
      models: [
        {
          modelId: DEEPSEEK_TEST_MODEL,
          displayName: "DeepSeek V4 Flash",
          effortLevels: ["high", "max"],
          contextSizes: [],
          contextLength: 1000000,
        },
      ],
      enabledModels: [DEEPSEEK_TEST_MODEL],
    });
  }
  if (opts.openRouterViaMock) {
    providersOut.unshift({
      id: "openrouter",
      name: "OpenRouter",
      isBuiltin: true,
      models: [],
      envVars: { ANTHROPIC_AUTH_TOKEN: "sk-or-integration-test" },
      enabledModels: [OR_TEST_MODEL],
    });
    writeFileSync(
      path.join(opts.configDir, "provider-catalog.json"),
      JSON.stringify({
        syncedAt: Date.now(),
        consecutiveFailures: 0,
        delisted: [],
        models: [
          {
            modelId: OR_TEST_MODEL,
            displayName: "Mock OR Model",
            effortLevels: [],
            contextSizes: [],
            contextLength: 128000,
            pricing: { inPerM: 0, outPerM: 0 },
            free: true,
            supportsTools: true,
          },
        ],
      }) + "\n",
    );
  }
  writeFileSync(path.join(opts.configDir, "providers.json"), JSON.stringify(providersOut, null, 2) + "\n");

  // defaults.json: pick the mock model so new sessions use it by default.
  // The qualified form provider:modelId is what resolveProviderModel expects.
  // A bypass default mirrors how most cockpit users configure their setup;
  // the resulting CLI bypass-mode dialog is suppressed via cockpit's per-session
  // settings.json (skipDangerousModePermissionPrompt).
  writeFileSync(
    path.join(opts.configDir, "defaults.json"),
    JSON.stringify(
      {
        modelSlots: { main: "mock:claude-sonnet-4-6", mainContext: "200k" },
        thinkingLevel: opts.thinkingLevel ?? "high",
        permissionMode: "bypass",
        ...(opts.telemetry ? { telemetryEnabled: true } : {}),
        ...(opts.defaults ?? {}),
      },
      null,
      2,
    ) + "\n",
  );
}

// ──────────────────────────────────────────────────────────────────────
// Cockpit process management
// ──────────────────────────────────────────────────────────────────────

interface SpawnOpts {
  cockpitPort: number;
  cockpitToken: string;
  configDir: string;
  claudeDir: string;
  runtime: "pty" | "stream";
  claudeBin: string;
  openRouterBaseUrl?: string;
  zenBaseUrl?: string;
  groqBaseUrl?: string;
  deepseekBaseUrl?: string;
}

/**
 * process.env minus the marks of a Claude Code session.
 *
 * Whatever runs the suite may itself be a Claude Code session, and its
 * CLAUDECODE / CLAUDE_CODE_* variables would be inherited by cockpit and then
 * by every CLI cockpit spawns. A CLI that sees them takes itself for a nested
 * invocation and writes NO transcript, so the session produces no messages, no
 * assistant text renders, and every spec that asserts on output fails with
 * "element not found" — while the mock shows the request arriving and the
 * status going running then idle, which reads like a cockpit bug rather than a
 * harness one. Telemetry settings go too (see the loop). Keeps CLAUDE_CONFIG_DIR and CLAUDE_BIN: neither carries the
 * prefix, and the harness sets both deliberately.
 */
function envWithoutClaudeCodeSession(): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key === "CLAUDECODE" || key.startsWith("CLAUDE_CODE_")) continue;
    // The launching shell's own telemetry setup, or a switch only `make start`
    // meant for the live server, would decide what a spec's sessions send.
    if (key.startsWith("OTEL_") || key === "COCKPIT_TELEMETRY_ENABLED") continue;
    clean[key] = value;
  }
  return clean;
}

function spawnCockpit(opts: SpawnOpts): ChildProcess {
  const repoRoot = path.resolve(__dirname, "..", "..");
  // Use the compiled dist/ instead of `npx tsx server.ts`. tsx incurs ~10s
  // TypeScript transpile cost per process that we can't afford in a 60s
  // per-test timeout. pretest:integration ensures dist/ is fresh.
  return spawn("node", ["dist/server.js"], {
    cwd: repoRoot,
    env: {
      ...envWithoutClaudeCodeSession(),
      PORT: String(opts.cockpitPort),
      HOST: "127.0.0.1",
      COCKPIT_TOKEN: opts.cockpitToken,
      COCKPIT_CONFIG_DIR: opts.configDir,
      CLAUDE_CONFIG_DIR: opts.claudeDir,
      COCKPIT_RUNTIME: opts.runtime,
      CLAUDE_BIN: opts.claudeBin,
      // Production mode: serves the prebuilt .next/ bundle. Run `npm run build`
      // before the integration suite (the pretest:integration script does this).
      // Dev mode is rejected because Next.js dev singleton-locks the project
      // directory, so we can't run alongside a developer's dev server.
      NODE_ENV: "production",
      // Surface cockpit's debugLog() output to stdout (which we capture when
      // COCKPIT_IT_DEBUG=1). Without this, debugLog goes only to debug.jsonl.
      COCKPIT_DEBUG: "1",
      // Avoid colour codes in captured stdout.
      FORCE_COLOR: "0",
      // Route the built-in OpenRouter provider (base URL + catalog fetches)
      // to the mock when the OpenRouter seeding is enabled.
      ...(opts.openRouterBaseUrl ? { COCKPIT_OPENROUTER_BASE_URL: opts.openRouterBaseUrl } : {}),
      ...(opts.zenBaseUrl ? { COCKPIT_ZEN_BASE_URL: opts.zenBaseUrl } : {}),
      ...(opts.groqBaseUrl ? { COCKPIT_GROQ_BASE_URL: opts.groqBaseUrl } : {}),
      ...(opts.deepseekBaseUrl ? { COCKPIT_DEEPSEEK_BASE_URL: opts.deepseekBaseUrl } : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
    // Put cockpit in its own process group so we can SIGTERM the WHOLE tree
    // (cockpit + every CLI it spawned via node-pty + cli-init-fetch). Without
    // this, killing cockpit leaves orphan claude processes that keep running
    // and pile up across test runs — the box can end up with 10+ leaked
    // tsx/claude processes after a flaky suite.
    detached: true,
  });
}

/**
 * Read and discard the server's output. Its stdout and stderr are pipes, and
 * on Linux Node writes to a pipe synchronously: left unread, a burst of
 * logging fills the 64 KB buffer and the next console.log blocks the whole
 * server, which reads as a hang in whatever the test was driving.
 */
export function drainCockpitLogs(proc: ChildProcess): void {
  proc.stdout?.resume();
  proc.stderr?.resume();
}

export function captureCockpitLogs(proc: ChildProcess, prefix = "[cockpit]"): void {
  proc.stdout?.on("data", (d) => process.stdout.write(`${prefix} ${d}`));
  proc.stderr?.on("data", (d) => process.stderr.write(`${prefix} ${d}`));
}

async function waitForCockpitReady(port: number, timeoutMs = 60_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/auth/check`);
      // Any HTTP response means the server is up. 401 (unauthenticated) is
      // expected without a cookie — that's fine; we just need it bound.
      if (res.status === 200 || res.status === 401) return;
    } catch {
      // Connection refused while server still starting.
    }
    await sleep(250);
  }
  throw new Error(`Cockpit did not become ready on port ${port} within ${timeoutMs}ms`);
}

async function stopProcess(proc: ChildProcess): Promise<void> {
  if (!proc.pid || proc.exitCode != null) return;
  const pgid = proc.pid;
  return new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
    try {
      // Negative pid = signal the whole process group (cockpit + every CLI it
      // spawned). Requires detached:true on spawn. Without group kill, orphan
      // CLI processes survive and pile up across runs.
      process.kill(-pgid, "SIGTERM");
    } catch {
      try {
        proc.kill("SIGTERM");
      } catch {
        resolve();
        return;
      }
    }
    setTimeout(() => {
      if (proc.exitCode == null) {
        try {
          process.kill(-pgid, "SIGKILL");
        } catch {
          try {
            proc.kill("SIGKILL");
          } catch {
            // already dead
          }
        }
      }
    }, 3_000);
  });
}

/**
 * Kill a cockpit server and everything it started, as a crash would. The
 * server's own process group is not enough: node-pty puts every CLI in a new
 * session with its own process group, so a group kill of the server alone
 * leaves the CLI running and writing the transcript. Descendants are killed
 * first, each with its own group, then the server.
 */
async function killProcessTree(proc: ChildProcess): Promise<void> {
  const pid = proc.pid;
  if (!pid) return;
  for (const child of descendants(pid).reverse()) {
    try {
      process.kill(-child, "SIGKILL");
    } catch {
      // not a group leader
    }
    try {
      process.kill(child, "SIGKILL");
    } catch {
      // already gone
    }
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  if (proc.exitCode != null) return;
  await new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
    setTimeout(resolve, 3_000);
  });
}

/** Every process below `root`, parents before children. */
function descendants(root: number): number[] {
  let table = "";
  try {
    table = execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf-8" });
  } catch {
    return [];
  }
  const children = new Map<number, number[]>();
  for (const line of table.split("\n")) {
    const [pidText, ppidText] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    if (!Number.isFinite(pid) || !Number.isFinite(ppid)) continue;
    const list = children.get(ppid) ?? [];
    list.push(pid);
    children.set(ppid, list);
  }
  const found: number[] = [];
  const queue = [...(children.get(root) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift() as number;
    found.push(next);
    queue.push(...(children.get(next) ?? []));
  }
  return found;
}

// ──────────────────────────────────────────────────────────────────────
// Utilities
// ──────────────────────────────────────────────────────────────────────

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to get free port"));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
