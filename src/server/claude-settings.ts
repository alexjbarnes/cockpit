import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getClaudeDir, getCockpitCacheDir, getCockpitDir } from "@/server/paths";
import type { SandboxConfig } from "@/types";
import { resolveHookBridgePath } from "./hook-bridge-path";
import {
  assessExternalOtel,
  buildTelemetryEnv,
  readManagedSettingsSources,
  readProjectSettingsSources,
  type SettingsSource,
} from "./telemetry/env";
import type { TelemetryOutcome } from "./telemetry/protocol";

const HOOK_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  // PostToolUse fires only on success. Without its failure twin a tool that
  // errored never resolves in the chat: the card spins for the rest of the
  // session and the turn looks stuck.
  "PostToolUseFailure",
  // A call the auto-mode classifier refused. Nothing else reports it, so
  // without this hook a session blocked by the classifier looks idle.
  "PermissionDenied",
  "Stop",
  "StopFailure",
  "UserPromptSubmit",
  "UserPromptExpansion",
  "SubagentStart",
  "SubagentStop",
  "Notification",
  "PermissionRequest",
  "PreCompact",
  "PostCompact",
  // Registered for its payload's permission_mode, so the mode the CLI really
  // runs in is known the moment it starts rather than at the first message.
  "SessionStart",
  // The CLI's own goodbye — a crash, an exit, a restart — which no other hook
  // reports.
  "SessionEnd",
  // A dialog asking for something that is not a tool permission: an MCP
  // elicitation, or a launched agent that wants input. Neither fires
  // PermissionRequest, so both are invisible without these two.
  "Elicitation",
  "ElicitationResult",
  // Task and teammate lifecycle, which is how work that launched an agent
  // reports progress between its start and its Stop.
  "TaskCreated",
  "TaskCompleted",
  "TeammateIdle",
] as const;
type HookEvent = (typeof HOOK_EVENTS)[number];

const PERMISSION_HOOK_TIMEOUT_SEC = 86400;

export interface HookSettingsOptions {
  sessionId: string;
  hookUrl: string;
  hookToken: string;
  /** Tools to pre-authorize so PermissionRequest never fires for them. */
  allowList?: string[];
  denyList?: string[];
  /**
   * Per-session thinking state. false writes alwaysThinkingEnabled:false (the
   * CLI's "thinking off"); true forces it on; undefined leaves the user default.
   */
  thinkingEnabled?: boolean;
  /**
   * OS-level Bash sandbox for this session: whether it is on and the domains
   * this session adds. Undefined means off. The shared rules stay in the user's
   * own ~/.claude/settings.json (see buildSessionSandboxBlock).
   */
  sandbox?: SandboxConfig;
  /**
   * Whether the CLI may use auto permission mode in this session. False for a
   * model no Anthropic account backs, because auto's classifier is served by
   * Anthropic: without it the CLI cannot classify anything and instead raises
   * a dialog asking the user to acknowledge a classifier billing notice,
   * which blocks the turn with no hook to say so. Undefined leaves the user's
   * own settings alone.
   */
  autoModeEnabled?: boolean;
  /** Where the session runs. Its project settings are read only to see whether
   *  the user already sends this CLI's telemetry somewhere. */
  cwd?: string;
  /** Send the CLI's OpenTelemetry to cockpit's receiver under this token,
   *  naming the provider that serves the spawn's model. */
  telemetry?: { token: string; baseUrl: string; providerId?: string };
  /** Aborted when the spawn this is for has been called off. Nothing is
   *  written then: the file goes by the session's id, and the session's next
   *  spawn may already be writing its own. */
  signal?: AbortSignal;
}

export interface HookSettingsArtifact {
  /** Absolute path to the settings file. Pass to claude via `--settings <path>`. */
  settingsPath: string;
  /** Env vars to set on the claude spawn so the bridge can authenticate. */
  env: Record<string, string>;
  /** How telemetry came out, when it was asked for. */
  telemetry?: TelemetryOutcome;
}

/**
 * Build and write the per-session claude settings file. The file lives in
 * `~/.cache/cockpit/hook-settings/<sessionId>.json` (or `$TMPDIR` if HOME
 * is not writable). Call `cleanupHookSettings` on session destroy.
 */
export async function prepareHookSettings(opts: HookSettingsOptions): Promise<HookSettingsArtifact> {
  const bridge = resolveHookBridgePath();
  const base = await loadUserSettings();
  const hooks = buildHooksBlock(bridge);
  const existingHooks = (base.hooks ?? {}) as Record<string, unknown[]>;
  for (const [event, entries] of Object.entries(existingHooks)) {
    if (Array.isArray(entries) && entries.length > 0) {
      if (hooks[event as HookEvent]) {
        hooks[event as HookEvent] = [...entries, ...hooks[event as HookEvent]] as (typeof hooks)[HookEvent];
      }
    }
  }

  const baseAllow = Array.isArray((base.permissions as Record<string, unknown>)?.allow)
    ? (base.permissions as Record<string, string[]>).allow
    : [];
  const baseDeny = Array.isArray((base.permissions as Record<string, unknown>)?.deny)
    ? (base.permissions as Record<string, string[]>).deny
    : [];

  // The user's sandbox block is not copied: the CLI reads it from their own
  // settings file, merges its lists with this file's, and reloads it when it
  // changes. A copy frozen in here at spawn would keep a rule the user has
  // since removed alive until the session restarts.
  const { sandbox: _userSandbox, ...userSettings } = base;
  const dir = await resolveSettingsDir();
  const telemetry = opts.telemetry ? await telemetrySettings(opts, base) : undefined;

  const settings = {
    ...userSettings,
    hooks,
    permissions: {
      ...((base.permissions as Record<string, unknown>) ?? {}),
      allow: [...baseAllow, ...(opts.allowList ?? [])],
      deny: [...baseDeny, ...(opts.denyList ?? [])],
      // A session whose model no Anthropic account backs cannot use auto mode
      // for anything: its classifier is an Anthropic service, so the only
      // thing the mode contributes is a dialog asking the user to acknowledge
      // a billing notice, which blocks the turn. The user's own defaultMode is
      // overridden only in that case.
      ...(opts.autoModeEnabled === false ? { defaultMode: "manual" } : {}),
    },
    // "disable" and not true: the CLI validates settings and skips a file with
    // any invalid value WHOLE — hooks included — showing a settings-error
    // dialog at startup, which is a worse stall than the one this fixes.
    ...(opts.autoModeEnabled === false ? { disableAutoMode: "disable", useAutoModeDuringPlan: false } : {}),
    // cockpit drives the CLI programmatically and owns the bypass-mode UX
    // itself (flipping bypass on is a deliberate cockpit UI action). The CLI's
    // interactive "WARNING: Bypass Permissions mode" dialog has nowhere to go
    // when there's no human at the TUI, so suppress it here.
    skipDangerousModePermissionPrompt: true,
    // Per-session thinking on/off. cockpit's selector is authoritative, so this
    // overrides any user-global alwaysThinkingEnabled when explicitly provided.
    ...(opts.thinkingEnabled !== undefined ? { alwaysThinkingEnabled: opts.thinkingEnabled } : {}),
    sandbox: buildSessionSandboxBlock(opts.sandbox, dir),
    // Cockpit's telemetry settings go over the user's own env: this file is
    // the only place they beat the user's settings and the process env.
    ...(telemetry?.env ? { env: { ...(isPlainObject(base.env) ? base.env : {}), ...telemetry.env } } : {}),
  };

  opts.signal?.throwIfAborted();
  const settingsPath = path.join(dir, `${opts.sessionId}.json`);
  await writeFile(settingsPath, JSON.stringify(settings, null, 2), { mode: 0o600 });

  return {
    settingsPath,
    env: {
      COCKPIT_HOOK_URL: opts.hookUrl,
      COCKPIT_HOOK_TOKEN: opts.hookToken,
      COCKPIT_SESSION_ID: opts.sessionId,
    },
    ...(telemetry ? { telemetry: telemetry.outcome } : {}),
  };
}

/** The telemetry env for this session, or why it is left alone. */
async function telemetrySettings(
  opts: HookSettingsOptions,
  base: Record<string, unknown>,
): Promise<{ env?: Record<string, string>; outcome: TelemetryOutcome }> {
  const telemetry = opts.telemetry as NonNullable<HookSettingsOptions["telemetry"]>;
  const userEnv = isPlainObject(base.env) ? base.env : {};
  const sources: SettingsSource[] = [
    { label: "cockpit's environment", env: process.env },
    { label: "user settings", env: userEnv, settings: base },
    ...(opts.cwd ? await readProjectSettingsSources(opts.cwd) : []),
    ...(await readManagedSettingsSources(getClaudeDir())),
  ];
  const external = assessExternalOtel(sources);
  if (external.skip) return { outcome: { status: "skipped", ...external.skip } };
  const existing = userEnv.OTEL_RESOURCE_ATTRIBUTES ?? process.env.OTEL_RESOURCE_ATTRIBUTES;
  return {
    env: buildTelemetryEnv({
      baseUrl: telemetry.baseUrl,
      token: telemetry.token,
      sessionId: opts.sessionId,
      providerId: telemetry.providerId,
      existingResourceAttributes: typeof existing === "string" ? existing : undefined,
    }),
    outcome: { status: "applied" },
  };
}

export async function cleanupHookSettings(sessionId: string): Promise<void> {
  const dir = await resolveSettingsDir();
  const settingsPath = path.join(dir, `${sessionId}.json`);
  await rm(settingsPath, { force: true });
}

function buildHooksBlock(bridgePath: string): Record<HookEvent, Array<{ matcher: string; hooks: Array<HookCommand> }>> {
  const block = {} as Record<HookEvent, Array<{ matcher: string; hooks: Array<HookCommand> }>>;
  for (const event of HOOK_EVENTS) {
    const cmd: HookCommand = {
      type: "command",
      command: `node ${shellQuote(bridgePath)} ${event}`,
    };
    if (event === "PermissionRequest") {
      cmd.timeout = PERMISSION_HOOK_TIMEOUT_SEC;
    }
    block[event] = [{ matcher: "", hooks: [cmd] }];
  }
  return block;
}

interface HookCommand {
  type: "command";
  command: string;
  timeout?: number;
}

function shellQuote(p: string): string {
  if (!/[\s"'\\$`]/.test(p)) return p;
  return `'${p.replace(/'/g, "'\\''")}'`;
}

function userSettingsPaths(): string[] {
  return [path.join(getClaudeDir(), "settings.json"), path.join(getClaudeDir(), "settings.local.json")];
}

async function loadUserSettings(): Promise<Record<string, unknown>> {
  let merged: Record<string, unknown> = {};
  for (const p of userSettingsPaths()) {
    try {
      const raw = await readFile(p, "utf-8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        merged = deepMerge(merged, parsed as Record<string, unknown>);
      }
    } catch {
      // file missing or malformed
    }
  }
  return merged;
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result = { ...target };
  for (const key of Object.keys(source)) {
    const tVal = target[key];
    const sVal = source[key];
    if (isPlainObject(tVal) && isPlainObject(sVal)) {
      result[key] = deepMerge(tVal as Record<string, unknown>, sVal as Record<string, unknown>);
    } else {
      result[key] = sVal;
    }
  }
  return result;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * The sandbox block of a session's own settings file: only what cockpit decides
 * for that session. `enabled` is always written, so the session's toggle decides
 * whether its Bash is sandboxed. The session's domains are its additions; the
 * CLI merges them with the lists in the user's settings. An empty list adds
 * nothing, rather than locking egress to nothing.
 *
 * Cockpit's own directory is fenced from sandboxed reads whether or not this
 * file switches the sandbox on, since another settings source can. It holds the
 * key cockpit signs its login tokens with and the providers' API keys, and a
 * sandboxed command that could read the one and reach cockpit's port could sign
 * itself in and open a terminal outside the sandbox.
 *
 * The sessions' own settings files are fenced the same way: each holds its
 * session's telemetry token, which a sandboxed command in another session has
 * no business reading.
 */
function buildSessionSandboxBlock(sandbox: SandboxConfig | undefined, settingsDir: string): Record<string, unknown> {
  const enabled = sandbox?.enabled === true;
  const filesystem: Record<string, unknown> = { denyRead: [getCockpitDir(), settingsDir] };
  // A job's storage folder sits inside the denied directory. A narrower allow
  // beats the wider deny, so the job's shell can keep state between runs while
  // the rest of cockpit's directory, and every other job's folder, stay closed.
  if (enabled && sandbox?.jobStorageDir) {
    filesystem.allowRead = [sandbox.jobStorageDir];
    filesystem.allowWrite = [sandbox.jobStorageDir];
  }
  const block: Record<string, unknown> = { enabled, filesystem };
  if (enabled && sandbox?.allowedDomains?.length) block.network = { allowedDomains: sandbox.allowedDomains };
  return block;
}

let settingsDirCache: string | null = null;

async function resolveSettingsDir(): Promise<string> {
  if (settingsDirCache) return settingsDirCache;
  const primary = path.join(getCockpitCacheDir(), "hook-settings");
  try {
    await mkdir(primary, { recursive: true });
    settingsDirCache = primary;
    return primary;
  } catch {
    const fallback = path.join(tmpdir(), "cockpit-hook-settings");
    await mkdir(fallback, { recursive: true });
    settingsDirCache = fallback;
    return fallback;
  }
}
