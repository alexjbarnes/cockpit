"use client";

import { useEffect, useState } from "react";
import type { ListedProject, ListedWorkflow } from "@/lib/workflow-display";

export type ProjectWorkflows = ReadonlyMap<string, ListedWorkflow[]>;

const NONE: ProjectWorkflows = new Map();

/**
 * Every project's workflows, the main one first, by the project's id. Read
 * each time `enabled` turns on, and null until the answer is here. Empty while
 * it is off, and when they could not be read: an issue goes through its
 * project's main workflow when none is named, so no choice is a safe answer.
 */
export function useProjectWorkflows(enabled: boolean): ProjectWorkflows | null {
  const [workflows, setWorkflows] = useState<ProjectWorkflows | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const take = (next: ProjectWorkflows) => current && setWorkflows(next);
    fetch("/api/workflows")
      .then((res) => (res.ok ? (res.json() as Promise<{ projects?: ListedProject[] }>) : {}))
      .then((data: { projects?: ListedProject[] }) => take(new Map((data.projects ?? []).map((p) => [p.id, p.workflows]))))
      .catch(() => take(NONE));
    return () => {
      current = false;
      setWorkflows(null);
    };
  }, [enabled]);
  return enabled ? workflows : NONE;
}
