"use client";

import { Activity, Ban, CheckCircle2, ChevronRight, Loader2, Pause, Square, X, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { isTerminalTaskStatus } from "@/lib/agent-tasks";
import { agentFromTask } from "@/lib/agent-transcript";
import type { BackgroundTask } from "@/types";
import { useAgentTranscripts } from "./agent-transcript-modal";

interface BackgroundTasksButtonProps {
  tasks: BackgroundTask[];
}

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds === 0) return ms > 0 ? "<1s" : "0s";
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

/** The usage the CLI reported for a finished task, or undefined when it
 *  reported none of it. An absent count is left off rather than shown as 0. */
function taskUsage(task: BackgroundTask): string | undefined {
  const parts: string[] = [];
  if (task.toolUses !== undefined) parts.push(`${task.toolUses} tool${task.toolUses === 1 ? "" : "s"}`);
  if (task.tokens !== undefined) parts.push(`${formatTokens(task.tokens)} tokens`);
  if (task.durationMs !== undefined) parts.push(formatDuration(task.durationMs));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

function TaskStatusIcon({ status }: { status: BackgroundTask["status"] }) {
  switch (status) {
    case "completed":
      return <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-green-500" />;
    case "failed":
      return <XCircle className="h-4 w-4 shrink-0 mt-0.5 text-red-500" />;
    case "killed":
      return <Ban className="h-4 w-4 shrink-0 mt-0.5 text-muted-foreground" />;
    case "stopped":
      return <Square className="h-4 w-4 shrink-0 mt-0.5 text-muted-foreground" />;
    case "blocked":
      return <Pause className="h-4 w-4 shrink-0 mt-0.5 text-amber-500" />;
    default:
      return <Loader2 className="h-4 w-4 shrink-0 mt-0.5 animate-spin text-muted-foreground" />;
  }
}

/** What a settled row is, in words the icon alone does not carry. A blocked
 *  row names what it waits on. */
function taskStatusLabel(task: BackgroundTask): string | undefined {
  switch (task.status) {
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "killed":
      return "Killed";
    case "stopped":
      return "Stopped";
    case "blocked":
      return task.blockedKind === "permission"
        ? "Waiting on permission"
        : task.blockedKind === "question"
          ? "Waiting on a question"
          : "Waiting on you";
    default:
      return undefined;
  }
}

export function BackgroundTasksButton({ tasks }: BackgroundTasksButtonProps) {
  const [open, setOpen] = useState(false);
  const agentTranscripts = useAgentTranscripts();

  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [open]);

  // A blocked agent is alive and waiting on the user, not finished: it counts
  // as open work for the badge, and the row says what it is waiting on.
  const running = tasks.filter((t) => t.status === "running" || t.status === "blocked");

  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        className="h-8 w-8 relative"
        onClick={() => setOpen(true)}
        title={`${running.length} background task${running.length !== 1 ? "s" : ""}`}
      >
        <Activity className="h-4 w-4" />
        {running.length > 0 && (
          <span className="absolute -top-0.5 -right-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-primary text-[9px] font-bold text-primary-foreground">
            {running.length}
          </span>
        )}
      </Button>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setOpen(false);
          }}
        >
          <div className="w-full max-w-md mx-4 rounded-lg border bg-background p-5 shadow-lg">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-base font-semibold">Background Tasks</h2>
              <Button variant="ghost" size="icon" onClick={() => setOpen(false)}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            {tasks.length === 0 ? (
              <p className="text-sm text-muted-foreground py-4 text-center">No background tasks</p>
            ) : (
              <div className="space-y-2 max-h-64 overflow-y-auto">
                {tasks.map((task) => {
                  const usage = taskUsage(task);
                  const label = taskStatusLabel(task);
                  return (
                    <button
                      type="button"
                      key={task.taskId}
                      disabled={!agentTranscripts}
                      onClick={() => {
                        // The list closes behind it, so closing the transcript
                        // goes straight back to the chat.
                        setOpen(false);
                        agentTranscripts?.openAgent(agentFromTask(task));
                      }}
                      className="flex w-full items-start gap-3 rounded-md border border-border px-3 py-2.5 text-left enabled:hover:bg-muted/50"
                      data-testid="background-task"
                      data-status={task.status}
                    >
                      <TaskStatusIcon status={task.status} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline gap-2">
                          <div className="text-sm truncate">{task.title || task.description}</div>
                          {label && (
                            <span
                              className={`shrink-0 text-[10px] ${task.status === "blocked" ? "text-amber-600 dark:text-amber-500" : "text-muted-foreground"}`}
                            >
                              {label}
                            </span>
                          )}
                        </div>
                        {task.title && task.description && task.description !== task.title && (
                          <div className="text-xs text-muted-foreground truncate mt-0.5">{task.description}</div>
                        )}
                        {task.activity && task.activity !== (task.title || task.description) && (
                          <div className="text-xs text-muted-foreground truncate mt-0.5">{task.activity}</div>
                        )}
                        {isTerminalTaskStatus(task.status) && task.summary && task.summary !== task.description && (
                          <div className="text-xs text-muted-foreground truncate mt-0.5">{task.summary}</div>
                        )}
                        {usage && <div className="text-xs text-muted-foreground truncate mt-0.5">{usage}</div>}
                      </div>
                      {agentTranscripts && <ChevronRight className="h-4 w-4 shrink-0 mt-0.5 text-muted-foreground" />}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
