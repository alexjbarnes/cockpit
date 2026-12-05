"use client";

import { useCallback, useEffect, useState } from "react";
import { splitLegacyModel } from "@/lib/models";
import type { ModelSlots, SandboxConfig, SessionPermissionMode } from "@/types";

export type DiffStyle = "split" | "unified";
export type ThinkingLevel = "off" | "low" | "medium" | "high" | "xhigh" | "max";
export type TerminalTheme =
  | "cockpit"
  | "dark"
  | "dracula"
  | "catppuccin"
  | "tokyoNight"
  | "nord"
  | "gruvbox"
  | "solarized"
  | "monokai"
  | "oneDark";

export interface Settings {
  diffStyle: DiffStyle;
  dismissKeyboardOnSend: boolean;
  promptSuggestions: boolean;
  thinkingLevel: ThinkingLevel;
  permissionMode: SessionPermissionMode;
  sandbox: SandboxConfig;
  thinkingExpanded: boolean;
  readExpanded: boolean;
  editExpanded: boolean;
  toolCallsExpanded: boolean;
  modelSlots: ModelSlots;
  messageStitching: boolean;
  reviewsEnabled: boolean;
  issuesEnabled: boolean;
  modalPagesEnabled: boolean;
  workflowsEnabled: boolean;
  workflowsPaused: boolean;
  workflowMaxParallel: number;
  planReviewAutoOpen: boolean;
  telemetryEnabled: boolean;
  allowSonnet1m: boolean;
  sessionAlerts: boolean;
  streamRuntimeEnabled: boolean;
  ignoredSessionFolders: string[];
  hibernateIdleSessions: boolean;
  hibernateIdleMinutes: number;
  terminalFontSize: number;
  terminalTheme: TerminalTheme;
  terminalScrollback: number;
}

const defaultSettings: Settings = {
  diffStyle: "split",
  dismissKeyboardOnSend: true,
  promptSuggestions: true,
  thinkingLevel: "high",
  permissionMode: "manual",
  sandbox: { enabled: false },
  thinkingExpanded: false,
  readExpanded: false,
  editExpanded: false,
  toolCallsExpanded: false,
  modelSlots: { main: "sonnet" },
  messageStitching: true,
  reviewsEnabled: true,
  issuesEnabled: false,
  modalPagesEnabled: true,
  workflowsEnabled: false,
  workflowsPaused: false,
  workflowMaxParallel: 2,
  planReviewAutoOpen: true,
  telemetryEnabled: false,
  allowSonnet1m: false,
  sessionAlerts: false,
  streamRuntimeEnabled: false,
  ignoredSessionFolders: [],
  hibernateIdleSessions: true,
  hibernateIdleMinutes: 30,
  terminalFontSize: 14,
  terminalTheme: "dark" as TerminalTheme,
  terminalScrollback: 1000,
};

export function useSettings() {
  const [settings, setSettings] = useState<Settings>(defaultSettings);
  const [loaded, setLoaded] = useState(false);

  // Returns what it read, so a caller that is about to build on the defaults
  // (the new-session dialog) can await the latest values instead of racing the
  // effect that fills the hook's own state.
  const reload = useCallback(async (): Promise<Settings> => {
    try {
      const res = await fetch("/api/defaults");
      const data = await res.json();
      if (data.model && !data.modelSlots) {
        data.modelSlots = { main: data.model };
        delete data.model;
      }
      if (data.modelSlots?.main?.includes("[")) {
        const split = splitLegacyModel(data.modelSlots.main);
        data.modelSlots = {
          ...data.modelSlots,
          main: split.model,
          mainContext: data.modelSlots.mainContext ?? split.contextSize,
        };
      }
      const next = { ...defaultSettings, ...data } as Settings;
      setSettings(next);
      setLoaded(true);
      return next;
    } catch {
      setLoaded(true);
      return defaultSettings;
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const updateSetting = useCallback(<K extends keyof Settings>(key: K, value: Settings[K]) => {
    setSettings((prev) => {
      const next = { ...prev, [key]: value };
      fetch("/api/defaults", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [key]: value }),
      }).catch(() => {});
      return next;
    });
  }, []);

  return { settings, updateSetting, loaded, reload };
}
