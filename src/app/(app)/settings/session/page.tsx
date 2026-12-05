"use client";

import { ArrowLeft, ChevronDown, FolderOpen, Trash2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { usePageHeader } from "@/components/app-shell";
import { DirectoryPicker } from "@/components/directory-picker";
import { ModelPickerList } from "@/components/model-picker-list";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { type ThinkingLevel, useSettings } from "@/hooks/use-settings";
import { normaliseFolderPath } from "@/lib/ignored-folders";
import { ALL_PROVIDERS, defaultSelectionFor, modelTuning, valueForEntry } from "@/lib/model-picker";
import { CONTEXT_SIZES, type ContextSize, describeModelSelection } from "@/lib/models";
import type { Provider, SandboxSupport, SessionPermissionMode } from "@/types";

// Bypass keeps the orange the session panel uses for it, as a warning.
const permissionOptions: { value: SessionPermissionMode; label: string; activeClassName?: string }[] = [
  { value: "manual", label: "Manual" },
  { value: "auto", label: "Auto" },
  { value: "bypass", label: "Bypass", activeClassName: "bg-orange-500 text-white hover:bg-orange-500/90" },
];

function Toggle({
  enabled,
  color,
  disabled,
  testId,
  onToggle,
}: {
  enabled: boolean;
  color?: string;
  disabled?: boolean;
  testId?: string;
  onToggle: () => void;
}) {
  const bg = enabled ? color || "bg-green-500" : "bg-muted-foreground/30";
  return (
    <button onClick={onToggle} disabled={disabled} data-testid={testId} className="shrink-0 disabled:opacity-60">
      <span className={`inline-flex h-7 w-12 items-center rounded-full transition-colors ${bg}`}>
        <span
          className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${enabled ? "translate-x-6" : "translate-x-1"}`}
        />
      </span>
    </button>
  );
}

function SettingRow({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 py-2.5 text-sm">
      <span className="shrink-0 py-1">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function ButtonGroup<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string; activeClassName?: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="flex flex-wrap gap-1 justify-end">
      {options.map((opt) => (
        <Button
          key={opt.value}
          variant={value === opt.value ? "default" : "outline"}
          size="sm"
          className={value === opt.value ? opt.activeClassName : undefined}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </Button>
      ))}
    </div>
  );
}

export default function SessionSettingsPage() {
  usePageHeader("Session Defaults", { hideActions: true });
  const router = useRouter();
  const { settings, updateSetting, loaded } = useSettings();
  // Gate the sandbox toggle on whether this host can enforce one, as the
  // session panel does, rather than offer a default that would do nothing.
  const [sandboxSupport, setSandboxSupport] = useState<SandboxSupport | null>(null);
  useEffect(() => {
    fetch("/api/sandbox/support")
      .then((res) => res.json())
      .then((data: SandboxSupport) => setSandboxSupport(data))
      .catch(() =>
        setSandboxSupport({ supported: false, networkIsolation: false, platform: "", reason: "Could not check sandbox support" }),
      );
  }, []);

  // Every model a session can run: the Anthropic aliases and each connected
  // provider's catalogue, the same list the session panel picks from.
  const [providers, setProviders] = useState<Provider[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState(ALL_PROVIDERS);
  const [folderDraft, setFolderDraft] = useState("");
  const [folderError, setFolderError] = useState("");
  const [browsingFolders, setBrowsingFolders] = useState(false);
  const folders = settings.ignoredSessionFolders ?? [];

  function addFolder(raw: string) {
    const folder = normaliseFolderPath(raw);
    if (!folder) {
      setFolderError("Enter an absolute folder path, for example /Users/you/archive.");
      return;
    }
    if (folders.includes(folder)) {
      setFolderError("That folder is already ignored.");
      return;
    }
    setFolderError("");
    setFolderDraft("");
    updateSetting("ignoredSessionFolders", [...folders, folder]);
  }

  function removeFolder(folder: string) {
    updateSetting(
      "ignoredSessionFolders",
      folders.filter((f) => f !== folder),
    );
  }
  useEffect(() => {
    fetch("/api/providers")
      .then((res) => res.json())
      .then((data) => {
        if (Array.isArray(data)) setProviders(data);
      })
      .catch(() => {});
  }, []);

  const mainModel = settings.modelSlots?.main ?? "sonnet";
  const mainContext: ContextSize = settings.modelSlots?.mainContext ?? "200k";
  const tuning = modelTuning(mainModel, mainContext, providers, settings.allowSonnet1m);
  const selection = describeModelSelection(mainModel, settings.thinkingLevel, mainContext, providers);
  const contextSizes = tuning.contextSizes;
  const shownContext = contextSizes.includes(mainContext) ? mainContext : (contextSizes[0] ?? "200k");
  const versions = tuning.versions;

  function pickModel(value: string) {
    const next = defaultSelectionFor(
      value,
      { contextSize: mainContext, thinkingLevel: settings.thinkingLevel },
      providers,
      settings.allowSonnet1m,
    );
    updateSetting("modelSlots", { ...settings.modelSlots, main: next.model, mainContext: next.contextSize });
    if (next.thinkingLevel !== settings.thinkingLevel) updateSetting("thinkingLevel", next.thinkingLevel);
    setPickerOpen(false);
  }

  function selectVersion(modelId: string) {
    const ver = versions.find((m) => m.modelId === modelId);
    if (!ver) return;
    pickModel(valueForEntry(ver));
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 sm:p-6">
      <Button variant="ghost" size="sm" className="mb-4" onClick={() => router.push("/settings")}>
        <ArrowLeft className="h-4 w-4 mr-1" />
        Settings
      </Button>
      <div className="space-y-1">
        <SettingRow label="Model">
          <Button
            variant="outline"
            size="sm"
            data-testid="default-model-open"
            onClick={() => setPickerOpen(true)}
            className="max-w-72 justify-between gap-2 font-normal"
          >
            <span className="truncate">{selection.provider ? `${selection.provider} · ${selection.label}` : selection.label}</span>
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </Button>
        </SettingRow>
        {versions.length > 1 && (
          <SettingRow label="Version">
            <ButtonGroup
              options={versions.map((m) => ({ value: m.modelId, label: m.version }))}
              value={tuning.parsed.entry?.modelId ?? versions[0].modelId}
              onChange={selectVersion}
            />
          </SettingRow>
        )}
        {contextSizes.length >= 2 && (
          <SettingRow label="Context">
            <ButtonGroup
              options={contextSizes.map((s) => ({ value: s, label: CONTEXT_SIZES[s].label }))}
              value={shownContext}
              onChange={(v) => updateSetting("modelSlots", { ...settings.modelSlots, main: mainModel, mainContext: v })}
            />
          </SettingRow>
        )}
        {tuning.thinkingLevels.length > 0 ? (
          <SettingRow label="Thinking">
            <ButtonGroup
              options={tuning.thinkingLevels}
              value={settings.thinkingLevel}
              onChange={(v: ThinkingLevel) => updateSetting("thinkingLevel", v)}
            />
          </SettingRow>
        ) : (
          <SettingRow label="Thinking">
            <span className="text-xs text-muted-foreground">{selection.label} has no thinking levels.</span>
          </SettingRow>
        )}
        <SettingRow label="Permission mode">
          <ButtonGroup options={permissionOptions} value={settings.permissionMode} onChange={(v) => updateSetting("permissionMode", v)} />
        </SettingRow>
        {settings.permissionMode === "auto" && (
          <p className="-mt-1 pb-2 text-xs text-muted-foreground">Anthropic models only. A session on another provider starts in Manual.</p>
        )}
        <SettingRow label="Sandbox Bash">
          <Toggle
            enabled={settings.sandbox.enabled}
            color="bg-emerald-500"
            disabled={!sandboxSupport?.supported}
            onToggle={() => updateSetting("sandbox", { ...settings.sandbox, enabled: !settings.sandbox.enabled })}
          />
        </SettingRow>
        {!sandboxSupport?.supported ? (
          <p className="-mt-1 pb-2 text-xs text-muted-foreground">{sandboxSupport?.reason ?? "Checking sandbox support…"}</p>
        ) : settings.sandbox.enabled ? (
          <div className="-mt-1 space-y-1 pb-2">
            <span className="text-xs text-muted-foreground">Allowed network domains (one per line)</span>
            <textarea
              key={(settings.sandbox.allowedDomains ?? []).join("\n")}
              defaultValue={(settings.sandbox.allowedDomains ?? []).join("\n")}
              placeholder={"github.com\n*.npmjs.org"}
              onBlur={(e) =>
                updateSetting("sandbox", {
                  enabled: true,
                  allowedDomains: e.target.value
                    .split("\n")
                    .map((d) => d.trim())
                    .filter(Boolean),
                })
              }
              rows={3}
              className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs focus:outline-none focus:ring-1 focus:ring-ring"
            />
            <p className="text-xs text-muted-foreground">
              New sessions run Bash isolated, and its commands run without prompts even in Manual. These domains are added to the shared
              rules in{" "}
              <button type="button" className="underline underline-offset-2" onClick={() => router.push("/settings/sandbox")}>
                Sandbox settings
              </button>
              . Scheduled jobs have their own switch.
            </p>
          </div>
        ) : null}

        <div className="my-3 space-y-2 rounded-md border border-border p-3" data-testid="ignored-folders">
          <div>
            <p className="text-sm font-medium">Ignored session folders</p>
            <p className="text-xs text-muted-foreground">
              Sessions in these folders, and anything below them, are hidden from every session list and from global search. Opening one by
              its URL still works.
            </p>
          </div>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              addFolder(folderDraft);
            }}
          >
            <Input
              value={folderDraft}
              onChange={(e) => {
                setFolderDraft(e.target.value);
                setFolderError("");
              }}
              placeholder="/Users/you/archive"
              aria-label="Folder path to ignore"
              data-testid="ignored-folder-input"
              className="h-8 min-w-0 flex-1 font-mono text-xs"
              disabled={!loaded}
            />
            <Button type="submit" size="sm" disabled={!loaded || !folderDraft.trim()} data-testid="ignored-folder-add">
              Add
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!loaded}
              onClick={() => setBrowsingFolders(true)}
              data-testid="ignored-folder-browse"
            >
              <FolderOpen className="mr-1 h-3.5 w-3.5" />
              Browse
            </Button>
          </form>
          {folderError && (
            <p role="alert" data-testid="ignored-folder-error" className="text-xs text-destructive">
              {folderError}
            </p>
          )}
          {browsingFolders && (
            <DirectoryPicker
              onSelect={(path) => {
                setBrowsingFolders(false);
                addFolder(path);
              }}
              onCancel={() => setBrowsingFolders(false)}
            />
          )}
          {folders.length === 0 ? (
            <p className="text-xs text-muted-foreground">No ignored folders.</p>
          ) : (
            <ul className="space-y-1">
              {folders.map((folder) => (
                <li
                  key={folder}
                  data-testid="ignored-folder-row"
                  className="flex items-center gap-2 rounded border border-border bg-muted/30 px-2 py-1"
                >
                  <span className="min-w-0 flex-1 break-all font-mono text-xs">{folder}</span>
                  <button
                    type="button"
                    onClick={() => removeFolder(folder)}
                    disabled={!loaded}
                    aria-label={`Remove ${folder}`}
                    data-testid="ignored-folder-remove"
                    className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-60"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <SettingRow
          label={
            <span className="flex items-center gap-2">
              Stream (headless) runtime
              <span className="rounded-sm border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-600 dark:text-amber-400">
                Deprecated
              </span>
            </span>
          }
        >
          <Toggle
            enabled={settings.streamRuntimeEnabled}
            testId="toggle-stream-runtime"
            onToggle={() => updateSetting("streamRuntimeEnabled", !settings.streamRuntimeEnabled)}
          />
        </SettingRow>
        <p className="-mt-1 pb-2 text-xs text-muted-foreground">
          Stream runs Claude under the CLI&apos;s <code>-p</code> flag, which is moving to bare mode: bare mode skips OAuth and would stop
          authenticating against a subscription. Off by default; when on, new sessions can choose Stream and a session&apos;s Harness tab
          offers it. An existing Stream session keeps running and can switch to PTY.
        </p>
        <SettingRow label="Alert me about other sessions">
          <Toggle enabled={settings.sessionAlerts} onToggle={() => updateSetting("sessionAlerts", !settings.sessionAlerts)} />
        </SettingRow>
        <p className="-mt-1 pb-2 text-xs text-muted-foreground">
          A banner at the top of the screen when a session that is not the one you are looking at finishes, asks a question, or waits for
          approval. A permission can be approved from the banner without leaving what you were doing.
        </p>
        <SettingRow label="Sleep idle sessions">
          <Toggle
            enabled={settings.hibernateIdleSessions}
            testId="toggle-hibernate-idle"
            onToggle={() => updateSetting("hibernateIdleSessions", !settings.hibernateIdleSessions)}
          />
        </SettingRow>
        <p className="-mt-1 pb-2 text-xs text-muted-foreground">
          Stop a finished session&apos;s CLI after the idle window, freeing its memory. The transcript, tabs and scrollback stay; sending a
          message resumes the same conversation. On by default, and the manual Sleep action works either way.
        </p>
        <SettingRow label="Idle window">
          <select
            value={settings.hibernateIdleMinutes}
            disabled={!settings.hibernateIdleSessions}
            onChange={(e) => updateSetting("hibernateIdleMinutes", Number(e.target.value))}
            className="rounded-md border bg-background px-2 py-1.5 text-sm disabled:opacity-60"
            data-testid="hibernate-idle-minutes"
          >
            {[5, 15, 30, 60, 120, 240, 480, 1440].map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes >= 60 ? `${minutes / 60} hour${minutes === 60 ? "" : "s"}` : `${minutes} minutes`}
              </option>
            ))}
            {![5, 15, 30, 60, 120, 240, 480, 1440].includes(settings.hibernateIdleMinutes) && (
              <option value={settings.hibernateIdleMinutes}>{settings.hibernateIdleMinutes} minutes</option>
            )}
          </select>
        </SettingRow>
        <SettingRow label="Sonnet 4.6 1M context (needs usage credits)">
          <Toggle enabled={settings.allowSonnet1m} onToggle={() => updateSetting("allowSonnet1m", !settings.allowSonnet1m)} />
        </SettingRow>
      </div>

      <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
        <DialogContent className="flex h-[min(80vh,560px)] max-w-xl flex-col p-4">
          <DialogTitle className="mb-3 shrink-0 text-sm font-medium">Default model</DialogTitle>
          <ModelPickerList
            currentModel={mainModel}
            providers={providers}
            recentModels={[]}
            onSelectModel={pickModel}
            tuning={tuning}
            query={query}
            onQuery={setQuery}
            providerFilter={providerFilter}
            onProviderFilter={setProviderFilter}
          />
        </DialogContent>
      </Dialog>
    </div>
  );
}
