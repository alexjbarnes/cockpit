"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";

/** Git is polled rather than pushed: a watcher over a large folder is the very
 *  thing the Files & changes panel used to make expensive. */
const GIT_POLL_MS = 5_000;

export interface GitFileChange {
  path: string;
  status: string;
  additions: number;
  deletions: number;
}

export interface GitStatus {
  branch: string;
  files: GitFileChange[];
}

/**
 * Git status for a session's directory, refreshed when the directory or the
 * route changes and every few seconds while the page is visible. Exactly one
 * component per session page should call this: each caller is its own poller.
 */
export function useGitStatus(cwd: string): { status: GitStatus | null; error: string | null; loading: boolean } {
  const pathname = usePathname();
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;

  const fetchStatus = useCallback(() => {
    // fs_changed fires for every watched session and a session switch can
    // leave an older request in flight; a late answer must not replace the
    // current directory's status.
    const target = cwdRef.current;
    fetch(`/api/git/status?cwd=${encodeURIComponent(target)}`)
      .then((res) => {
        if (!res.ok) throw new Error("Not a git repository");
        return res.json() as Promise<GitStatus>;
      })
      .then((data) => {
        if (cwdRef.current !== target) return;
        setStatus(data);
        setError(null);
      })
      .catch((err: unknown) => {
        if (cwdRef.current !== target) return;
        setStatus(null);
        setError(err instanceof Error ? err.message : "Failed to load");
      })
      .finally(() => {
        if (cwdRef.current === target) setLoading(false);
      });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: cwd and pathname are the triggers; the fetch reads them through cwdRef
  useEffect(() => {
    setLoading(true);
    fetchStatus();
  }, [cwd, pathname, fetchStatus]);

  // Polling only while the page is visible keeps a session the user has left
  // from costing a `git status` every few seconds.
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") fetchStatus();
    }, GIT_POLL_MS);
    return () => clearInterval(timer);
  }, [fetchStatus]);

  return { status, error, loading };
}
