"use client";

import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { issueKeyMatcher } from "@/lib/issue-keys";

/** What the chat links issue keys with: null when it should not. */
const IssueKeysContext = createContext<RegExp | null>(null);

export const IssueKeysProvider = IssueKeysContext.Provider;

/** The matcher the chat around this component links keys with, if any. */
export function useIssueKeys(): RegExp | null {
  return useContext(IssueKeysContext);
}

/** The last prefixes read, so a second chat on the page starts with them. */
let knownPrefixes: string[] | null = null;

/**
 * The matcher for the keys of every project, read from /api/projects when the
 * chat mounts. Null while issues are switched off, before the projects arrive,
 * or when there are none.
 */
export function useIssueKeyMatcher(enabled: boolean): RegExp | null {
  const [prefixes, setPrefixes] = useState<string[] | null>(knownPrefixes);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetch("/api/projects")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { projects?: Array<{ prefix?: string }> } | null) => {
        if (cancelled || !Array.isArray(data?.projects)) return;
        const read = data.projects.map((project) => project.prefix ?? "").filter(Boolean);
        knownPrefixes = read;
        setPrefixes(read);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return useMemo(() => (enabled && prefixes ? issueKeyMatcher(prefixes) : null), [enabled, prefixes]);
}
