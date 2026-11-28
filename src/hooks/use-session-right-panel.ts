"use client";

import { useCallback, useEffect, useState } from "react";
import { clampRightPanelWidth, type RightPanelState, readRightPanelState, writeRightPanelState } from "@/lib/session-right-panel";

interface StoredState extends RightPanelState {
  sessionId: string;
}

/**
 * The right rail's open flag and width for one session, remembered in
 * localStorage. The state carries the session id it belongs to, so a switch to
 * another session reads that session's state in the same render and the
 * previous session's flag is never written under the new key.
 */
export function useSessionRightPanel(sessionId: string) {
  const [stored, setStored] = useState<StoredState>(() => ({ sessionId, ...readRightPanelState(sessionId) }));

  let state = stored;
  if (stored.sessionId !== sessionId) {
    state = { sessionId, ...readRightPanelState(sessionId) };
    setStored(state);
  }

  useEffect(() => {
    if (stored.sessionId !== sessionId) return;
    writeRightPanelState(sessionId, { open: stored.open, width: stored.width });
  }, [sessionId, stored]);

  const setOpen = useCallback(
    (open: boolean) => setStored((prev) => (prev.sessionId === sessionId ? { ...prev, open } : prev)),
    [sessionId],
  );
  // A resize drag keeps the handler it started with, so it needs the previous
  // width rather than the one it closed over.
  const setWidth = useCallback(
    (width: number | ((prev: number) => number)) =>
      setStored((prev) => {
        if (prev.sessionId !== sessionId) return prev;
        const next = typeof width === "function" ? width(prev.width) : width;
        return { ...prev, width: clampRightPanelWidth(next, window.innerWidth) };
      }),
    [sessionId],
  );
  const toggle = useCallback(() => setStored((prev) => (prev.sessionId === sessionId ? { ...prev, open: !prev.open } : prev)), [sessionId]);

  return { open: state.open, width: state.width, setOpen, setWidth, toggle };
}
