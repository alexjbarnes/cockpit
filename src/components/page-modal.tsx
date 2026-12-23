"use client";

import { Loader2, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useHistoryModal } from "@/hooks/use-history-modal";
import { PAGE_MODAL_FRAME_NAME, parsePageModalMessage } from "@/lib/page-modal";
import { cn } from "@/lib/utils";

/**
 * Open state for the page modal. The device's Back closes it rather than
 * leaving the page underneath (see useHistoryModal). `onClosed` runs however
 * the modal closed.
 */
export function usePageModal(onClosed?: () => void) {
  const router = useRouter();
  const { value: path, open, close, release } = useHistoryModal<string>(onClosed);

  /** Leave the modal for a page it does not show, such as a session. The
   *  modal's entry becomes that page's, so Back returns to where it opened. */
  const openInApp = useCallback(
    (url: string) => {
      release();
      router.replace(url);
    },
    [release, router],
  );

  return { path, open, close, openInApp };
}

interface PageModalProps {
  /** The page to show, or null when closed. */
  path: string | null;
  onClose: () => void;
  onOpenInApp: (url: string) => void;
}

export function PageModal({ path, onClose, onOpenInApp }: PageModalProps) {
  if (path === null) return null;
  return <PageModalFrame key={path} path={path} onClose={onClose} onOpenInApp={onOpenInApp} />;
}

function PageModalFrame({ path, onClose, onOpenInApp }: { path: string; onClose: () => void; onOpenInApp: (url: string) => void }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Hidden until the page inside says its embedded layout is up, so its first
  // paint (rendered as a full page, sidebar and all) never shows.
  const [ready, setReady] = useState(false);
  // The page inside asked for room: an issue's plan under review gets the box
  // it has on the issue's own page, not the issue's narrow one.
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin || e.source !== frameRef.current?.contentWindow) return;
      const msg = parsePageModalMessage(e.data);
      if (msg?.type === "ready") setReady(true);
      else if (msg?.type === "close") onClose();
      else if (msg?.type === "open-in-app") onOpenInApp(msg.url);
      else if (msg?.type === "expand") setExpanded(msg.expanded);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [onClose, onOpenInApp]);

  // Take focus from the page underneath: left in the composer, the Escape
  // that closes this would also reach it and stop Claude mid-turn.
  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // An issue is opened from the session's own issue modal; match that modal's
  // box exactly so moving between the two does not change the frame.
  const issue = path.startsWith("/issues/");

  return (
    <div
      className={cn(
        "fixed inset-0 z-[60] flex justify-center bg-black/60 sm:p-6",
        expanded ? "items-center p-0" : "p-3",
        !expanded && (issue ? "items-start" : "items-center"),
      )}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className={cn(
          "relative flex w-full flex-col overflow-hidden bg-background outline-none shadow-lg transition-[max-width,height] duration-200 ease-out",
          expanded
            ? "h-full sm:h-[90dvh] sm:max-w-5xl sm:rounded-lg sm:border"
            : issue
              ? "h-[min(85vh,44rem)] max-h-[85vh] max-w-2xl rounded-lg border"
              : "h-full sm:h-[85dvh] sm:max-w-5xl sm:rounded-lg sm:border",
        )}
        data-testid="page-modal"
        data-expanded={expanded || undefined}
      >
        {!ready && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="absolute top-3 right-3 rounded-sm p-1 text-muted-foreground opacity-70 transition-opacity hover:opacity-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}
        <iframe
          ref={frameRef}
          name={PAGE_MODAL_FRAME_NAME}
          src={path}
          title="Cockpit page"
          className={cn("h-full w-full border-0", !ready && "invisible")}
        />
      </div>
    </div>
  );
}
