"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { disposeTerminalInstance } from "@/components/terminal-panel";
import { pathBasename } from "@/lib/path";
import { openPlanTab, replaceTerminalTabId, restoreSplit, tabLayoutSignature } from "@/lib/tab-restore";

interface ChatTab {
  type: "chat";
  id: "chat";
}

interface FileTab {
  type: "file";
  id: string;
  filePath: string;
  label: string;
}

interface DiffTab {
  type: "diff";
  id: string;
  filePath: string;
  label: string;
}

interface ChangesTab {
  type: "changes";
  id: "changes";
}

interface PlanTab {
  type: "plan";
  id: "plan";
}

export interface TerminalTab {
  type: "terminal";
  id: string;
  terminalId: string;
  label: string;
  /** Attached to the session's own Claude PTY rather than a cockpit shell. */
  sessionTui?: boolean;
}

export interface OpenTerminalOptions {
  sessionTui?: boolean;
}

export type Tab = ChatTab | FileTab | DiffTab | ChangesTab | TerminalTab | PlanTab;

interface TabState {
  tabs: Tab[];
  activeTabId: string;
  splitTabId: string | null;
  rightPaneTabIds: string[];
}

export interface TabContextValue {
  tabs: Tab[];
  activeTabId: string;
  splitTabId: string | null;
  rightPaneTabIds: string[];
  openFile: (filePath: string) => void;
  openDiff: (filePath: string) => void;
  openChanges: () => void;
  openTerminal: (terminalId: string, label?: string, opts?: OpenTerminalOptions) => void;
  /** Open the session's plan. `beside` puts it in the split next to the chat
   *  when nothing is there yet; `quiet` adds the tab without leaving the one
   *  being looked at. */
  openPlan: (opts?: { beside?: boolean; quiet?: boolean }) => void;
  replaceTerminalId: (oldTerminalId: string, newTerminalId: string) => void;
  closeTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;
  setSplitTab: (tabId: string | null) => void;
  moveTab: (tabId: string, toIndex: number) => void;
  moveTabToPane: (tabId: string, pane: "left" | "right") => void;
}

const TabContext = createContext<TabContextValue | null>(null);

const CHAT_TAB: ChatTab = { type: "chat", id: "chat" };
const CHANGES_TAB: ChangesTab = { type: "changes", id: "changes" };
const PLAN_TAB: PlanTab = { type: "plan", id: "plan" };

function fileTabId(filePath: string): string {
  return "file::" + filePath;
}

function diffTabId(filePath: string): string {
  return "diff::" + filePath;
}

function terminalTabId(terminalId: string): string {
  return "terminal::" + terminalId;
}

// Identity of the layout (tabs, order and split). Used to tell a structural
// change (a tab opened or closed, the split moved -> persist immediately) from
// active-tab churn (debounce).
function stateSig(state: TabState): string {
  return tabLayoutSignature(
    state.tabs.map((t) => t.id),
    state.splitTabId,
    state.rightPaneTabIds,
  );
}

const stateCache = new Map<string, TabState>();

const DEFAULT_STATE: TabState = {
  tabs: [CHAT_TAB],
  activeTabId: "chat",
  splitTabId: null,
  rightPaneTabIds: [],
};

export interface PersistedTab {
  type: "file" | "diff" | "changes" | "terminal" | "plan";
  filePath?: string;
  terminalId?: string;
  label?: string;
  sessionTui?: boolean;
}

/** Exported for the restore test: the flag has to survive a reload, or a
 *  Claude TUI tab comes back as an ordinary shell reconnect. */
export function deserializeTabs(persisted: PersistedTab[]): Tab[] {
  const tabs: Tab[] = [CHAT_TAB];
  for (const p of persisted) {
    if (p.type === "changes") {
      tabs.push(CHANGES_TAB);
    } else if (p.type === "plan") {
      tabs.push(PLAN_TAB);
    } else if (p.type === "file" && p.filePath) {
      tabs.push({ type: "file", id: fileTabId(p.filePath), filePath: p.filePath, label: pathBasename(p.filePath) || p.filePath });
    } else if (p.type === "diff" && p.filePath) {
      tabs.push({ type: "diff", id: diffTabId(p.filePath), filePath: p.filePath, label: pathBasename(p.filePath) || p.filePath });
    } else if (p.type === "terminal" && p.terminalId) {
      tabs.push({
        type: "terminal",
        id: terminalTabId(p.terminalId),
        terminalId: p.terminalId,
        label: p.label || "Terminal",
        ...(p.sessionTui ? { sessionTui: true } : {}),
      });
    }
  }
  return tabs;
}

export function serializeTabs(tabs: Tab[]): PersistedTab[] {
  const out: PersistedTab[] = [];
  for (const t of tabs) {
    if (t.type === "chat") continue;
    if (t.type === "changes") {
      out.push({ type: "changes" });
    } else if (t.type === "plan") {
      out.push({ type: "plan" });
    } else if (t.type === "terminal") {
      out.push({
        type: "terminal",
        terminalId: t.terminalId,
        label: t.label,
        ...(t.sessionTui ? { sessionTui: true } : {}),
      });
    } else {
      out.push({ type: t.type, filePath: t.filePath });
    }
  }
  return out;
}

export function TabProvider({ sessionId, children }: { sessionId: string; children: React.ReactNode }) {
  const [state, setState] = useState<TabState>(() => stateCache.get(sessionId) || DEFAULT_STATE);
  const loadedForRef = useRef<string | null>(stateCache.has(sessionId) ? sessionId : null);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lastTabSigRef = useRef<string>(stateSig(stateCache.get(sessionId) ?? DEFAULT_STATE));

  useEffect(() => {
    if (loadedForRef.current === sessionId) return;
    if (stateCache.has(sessionId)) {
      const cached = stateCache.get(sessionId)!;
      setState(cached);
      lastTabSigRef.current = stateSig(cached);
      loadedForRef.current = sessionId;
      return;
    }
    let cancelled = false;
    fetch(`/api/sessions/${sessionId}/tabs`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (data?.openTabs?.length) {
          const tabs = deserializeTabs(data.openTabs);
          const activeTabId = data.activeTabId && tabs.some((t: Tab) => t.id === data.activeTabId) ? data.activeTabId : "chat";
          // The split is restored too: a reload should land on the layout the
          // user left, not just the same tabs.
          const { splitTabId, rightPaneTabIds } = restoreSplit(
            data.splitTabId,
            data.rightPaneTabIds,
            tabs.map((t) => t.id),
          );
          const loaded: TabState = { tabs, activeTabId, splitTabId, rightPaneTabIds };
          setState(loaded);
          stateCache.set(sessionId, loaded);
          lastTabSigRef.current = stateSig(loaded);
        }
        loadedForRef.current = sessionId;
      })
      .catch(() => {
        loadedForRef.current = sessionId;
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: specific sub-properties avoid re-saving on every render
  useEffect(() => {
    if (loadedForRef.current !== sessionId) return;
    stateCache.set(sessionId, state);

    const sig = stateSig(state);
    const structural = sig !== lastTabSigRef.current;
    lastTabSigRef.current = sig;

    const persist = () => {
      const openTabs = serializeTabs(state.tabs);
      fetch(`/api/sessions/${sessionId}/tabs`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          openTabs,
          activeTabId: state.activeTabId,
          splitTabId: state.splitTabId,
          rightPaneTabIds: state.rightPaneTabIds,
        }),
        // Survive a teardown right after the write is issued (reload, or a
        // trackpad swipe-back the instant a terminal opens).
        keepalive: true,
      }).catch(() => {});
    };

    clearTimeout(saveTimer.current);
    // A tab opened or closed -> persist now so a navigation inside the 300ms
    // debounce window can't drop a just-opened terminal tab. Active-tab-only
    // churn stays debounced.
    if (structural) {
      persist();
    } else {
      saveTimer.current = setTimeout(persist, 300);
    }
    return () => clearTimeout(saveTimer.current);
  }, [sessionId, state.tabs, state.activeTabId, state.splitTabId, state.rightPaneTabIds]);

  const openFile = useCallback((filePath: string) => {
    const id = fileTabId(filePath);
    setState((prev) => {
      const existing = prev.tabs.find((t) => t.id === id);
      if (existing) {
        return { ...prev, activeTabId: id };
      }
      const tab: FileTab = {
        type: "file",
        id,
        filePath,
        label: pathBasename(filePath) || filePath,
      };
      return { ...prev, tabs: [...prev.tabs, tab], activeTabId: id };
    });
  }, []);

  const openDiff = useCallback((filePath: string) => {
    const id = diffTabId(filePath);
    setState((prev) => {
      const existing = prev.tabs.find((t) => t.id === id);
      if (existing) {
        return { ...prev, activeTabId: id };
      }
      const tab: DiffTab = {
        type: "diff",
        id,
        filePath,
        label: pathBasename(filePath) || filePath,
      };
      return { ...prev, tabs: [...prev.tabs, tab], activeTabId: id };
    });
  }, []);

  const openChanges = useCallback(() => {
    setState((prev) => {
      const existing = prev.tabs.find((t) => t.id === "changes");
      if (existing) {
        return { ...prev, activeTabId: "changes" };
      }
      return { ...prev, tabs: [...prev.tabs, CHANGES_TAB], activeTabId: "changes" };
    });
  }, []);

  const openTerminal = useCallback((termId: string, label?: string, opts?: OpenTerminalOptions) => {
    const id = terminalTabId(termId);
    setState((prev) => {
      const existing = prev.tabs.find((t) => t.id === id);
      if (existing) {
        return { ...prev, activeTabId: id };
      }
      const tab: TerminalTab = {
        type: "terminal",
        id,
        terminalId: termId,
        label: label || "Terminal",
        ...(opts?.sessionTui ? { sessionTui: true } : {}),
      };
      return { ...prev, tabs: [...prev.tabs, tab], activeTabId: id };
    });
  }, []);

  const openPlan = useCallback((opts?: { beside?: boolean; quiet?: boolean }) => {
    setState((prev) => openPlanTab(prev, PLAN_TAB, opts));
  }, []);

  const replaceTerminalId = useCallback((oldTerminalId: string, newTerminalId: string) => {
    setState((prev) => replaceTerminalTabId(prev, oldTerminalId, newTerminalId));
  }, []);

  const closeTab = useCallback((tabId: string) => {
    if (tabId === "chat") return;
    setState((prev) => {
      const closingTab = prev.tabs.find((t) => t.id === tabId);
      if (closingTab?.type === "terminal") {
        disposeTerminalInstance(closingTab.terminalId);
        fetch(`/api/terminal/${closingTab.terminalId}`, { method: "DELETE" }).catch(() => {});
      }
      const idx = prev.tabs.findIndex((t) => t.id === tabId);
      if (idx < 0) return prev;
      const next = prev.tabs.filter((t) => t.id !== tabId);
      let activeTabId = prev.activeTabId;
      if (activeTabId === tabId) {
        const leftTabs = next.filter((t) => !prev.rightPaneTabIds.includes(t.id));
        const nearIdx = Math.min(idx, leftTabs.length - 1);
        activeTabId = leftTabs[Math.max(0, nearIdx)]?.id || "chat";
      }
      const rightPaneTabIds = prev.rightPaneTabIds.filter((id) => id !== tabId);
      let splitTabId = prev.splitTabId === tabId ? rightPaneTabIds[0] || null : prev.splitTabId;
      if (rightPaneTabIds.length === 0) splitTabId = null;
      return { tabs: next, activeTabId, splitTabId, rightPaneTabIds };
    });
  }, []);

  const setActiveTab = useCallback((tabId: string) => {
    setState((prev) => ({ ...prev, activeTabId: tabId }));
  }, []);

  const setSplitTab = useCallback((tabId: string | null) => {
    setState((prev) => {
      if (tabId === null) {
        return { ...prev, splitTabId: null, rightPaneTabIds: [] };
      }
      const rightPaneTabIds = prev.rightPaneTabIds.includes(tabId) ? prev.rightPaneTabIds : [...prev.rightPaneTabIds, tabId];
      return { ...prev, splitTabId: tabId, rightPaneTabIds };
    });
  }, []);

  const moveTab = useCallback((tabId: string, toIndex: number) => {
    setState((prev) => {
      const fromIdx = prev.tabs.findIndex((t) => t.id === tabId);
      if (fromIdx < 1 || fromIdx === toIndex) return prev;
      const tabs = [...prev.tabs];
      const [tab] = tabs.splice(fromIdx, 1);
      const adjusted = toIndex > fromIdx ? toIndex - 1 : toIndex;
      const clamped = Math.max(1, Math.min(tabs.length, adjusted));
      tabs.splice(clamped, 0, tab);
      return { ...prev, tabs };
    });
  }, []);

  const moveTabToPane = useCallback((tabId: string, pane: "left" | "right") => {
    if (tabId === "chat") return;
    setState((prev) => {
      const isRight = prev.rightPaneTabIds.includes(tabId);
      if (pane === "right" && !isRight) {
        const rightPaneTabIds = [...prev.rightPaneTabIds, tabId];
        let activeTabId = prev.activeTabId;
        if (activeTabId === tabId) {
          const leftTabs = prev.tabs.filter((t) => !rightPaneTabIds.includes(t.id));
          activeTabId = leftTabs[0]?.id || "chat";
        }
        return { ...prev, rightPaneTabIds, activeTabId, splitTabId: prev.splitTabId || tabId };
      }
      if (pane === "left" && isRight) {
        const rightPaneTabIds = prev.rightPaneTabIds.filter((id) => id !== tabId);
        let splitTabId = prev.splitTabId;
        if (splitTabId === tabId) splitTabId = rightPaneTabIds[0] || null;
        if (rightPaneTabIds.length === 0) splitTabId = null;
        return { ...prev, rightPaneTabIds, splitTabId, activeTabId: tabId };
      }
      return prev;
    });
  }, []);

  return (
    <TabContext.Provider
      value={{
        tabs: state.tabs,
        activeTabId: state.activeTabId,
        splitTabId: state.splitTabId,
        rightPaneTabIds: state.rightPaneTabIds,
        openFile,
        openDiff,
        openChanges,
        openTerminal,
        openPlan,
        replaceTerminalId,
        closeTab,
        setActiveTab,
        setSplitTab,
        moveTab,
        moveTabToPane,
      }}
    >
      {children}
    </TabContext.Provider>
  );
}

export function useTabContext(): TabContextValue | null {
  return useContext(TabContext);
}
