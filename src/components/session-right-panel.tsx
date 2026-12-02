"use client";

import { FilesChangesPanel } from "@/components/sidebar-files-changes";
import { useGitStatus } from "@/hooks/use-git-status";

/**
 * Files & changes as a rail on the right of a session, from 1280px up. The
 * parent mounts it only while it is open and the viewport is wide, and the
 * left sidebar's section is unmounted at the same widths, so there is only
 * ever one git-status poller. The tab bar's right-panel toggle is the only way
 * in and out: a second close button here read as a third split-view control.
 */
export function SessionRightPanel({ cwd, width }: { cwd: string; width: number }) {
  const { status, error, loading } = useGitStatus(cwd);
  return (
    <aside
      id="session-right-panel"
      data-testid="session-right-panel"
      aria-label="Files & changes"
      className="flex h-full min-h-0 shrink-0 flex-col border-l bg-background"
      style={{ width }}
    >
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-xs font-semibold uppercase tracking-wide text-muted-foreground">Files & changes</span>
      </div>
      <FilesChangesPanel cwd={cwd} status={status} error={error} loading={loading} fill />
    </aside>
  );
}
