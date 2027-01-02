"use client";

import { ArrowLeft, ChevronDown, ChevronUp, Loader2, Pencil, Play, Square, Trash2 } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { usePageHeader } from "@/components/app-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useJobRuns } from "@/hooks/use-jobs";
import { findModelById } from "@/lib/models";
import { isWorktreeKept, keptWorktreesToo } from "@/lib/run-worktree";
import { describeAllSchedules, getJobSchedules } from "@/server/cron-utils";
import type { ScheduledJob } from "@/types";

const MAX_PROMPT_LINES = 8;

function PromptCard({ prompt }: { prompt: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = prompt.split("\n");
  const needsCollapse = lines.length > MAX_PROMPT_LINES;
  const displayText = needsCollapse && !expanded ? lines.slice(0, MAX_PROMPT_LINES).join("\n") : prompt;

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">Prompt</CardTitle>
      </CardHeader>
      <CardContent>
        <pre className="text-sm whitespace-pre-wrap break-all font-mono bg-muted rounded p-3">{displayText}</pre>
        {needsCollapse && (
          <button
            onClick={() => setExpanded(!expanded)}
            className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground mt-2 transition-colors"
          >
            {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
            {expanded ? "Show less" : `Show all ${lines.length} lines`}
          </button>
        )}
      </CardContent>
    </Card>
  );
}

function formatDuration(ms: number): string {
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
}

// Fixed min-width + centred text so every status pill is the same size.
const STATUS_PILL = "min-w-[5rem] justify-center";

function runStatusBadge(status: string) {
  switch (status) {
    case "success":
      return <Badge className={`${STATUS_PILL} bg-green-600 text-white`}>Success</Badge>;
    case "failure":
      return (
        <Badge variant="destructive" className={STATUS_PILL}>
          Failed
        </Badge>
      );
    case "timeout":
      return <Badge className={`${STATUS_PILL} bg-yellow-600 text-white`}>Timeout</Badge>;
    case "running":
      return <Badge className={`${STATUS_PILL} bg-blue-600 text-white`}>Running</Badge>;
    case "stopped":
      return (
        <Badge variant="secondary" className={STATUS_PILL}>
          Stopped
        </Badge>
      );
    default:
      return (
        <Badge variant="secondary" className={STATUS_PILL}>
          {status}
        </Badge>
      );
  }
}

function formatModel(job: ScheduledJob): string {
  const raw = job.model || "";
  const ext = /\[1m\]$/i.test(raw) ? " (1M)" : "";
  const base = raw.replace(/\[.*\]$/, "");
  const colonIdx = base.indexOf(":");
  if (colonIdx > 0) {
    return `${base.slice(colonIdx + 1)}${ext}`;
  }
  const entry = findModelById(base);
  if (!entry) return raw || "Default";
  const label = entry.alias.charAt(0).toUpperCase() + entry.alias.slice(1);
  return `${label} ${entry.version}${ext}`;
}

export default function JobDetailPage() {
  const params = useParams();
  const id = params.id as string;
  const router = useRouter();

  const [job, setJob] = useState<ScheduledJob | null>(null);
  const [keptWorktrees, setKeptWorktrees] = useState(0);
  const [loading, setLoading] = useState(true);
  const [triggering, setTriggering] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Names for a schedule that waits on other jobs.
  const [jobNames, setJobNames] = useState<Map<string, string>>(new Map());

  usePageHeader(job?.name || "Job", { hideActions: true });

  const { runs, loading: runsLoading, loadingMore, hasMore, refresh: refreshRuns, loadMore } = useJobRuns(id);

  const loadJob = useCallback(async () => {
    try {
      const res = await fetch(`/api/jobs/${id}`);
      if (!res.ok) {
        router.push("/jobs");
        return;
      }
      const data = await res.json();
      setJob(data.job);
      setKeptWorktrees(data.keptWorktrees ?? 0);
    } finally {
      setLoading(false);
    }
  }, [id, router]);

  useEffect(() => {
    loadJob();
  }, [loadJob]);

  useEffect(() => {
    fetch("/api/jobs")
      .then((r) => r.json())
      .then((data: { jobs?: { id: string; name: string }[] }) => setJobNames(new Map((data.jobs ?? []).map((j) => [j.id, j.name]))))
      .catch(() => {});
  }, []);

  async function handleTrigger() {
    setTriggering(true);
    await fetch(`/api/jobs/${id}/trigger`, { method: "POST" });
    setTriggering(false);
    refreshRuns();
  }

  async function handleStop() {
    setStopping(true);
    try {
      const res = await fetch(`/api/jobs/${id}/stop`, { method: "POST" });
      if (res.ok) refreshRuns();
    } finally {
      setStopping(false);
    }
  }

  async function handleDelete() {
    const res = await fetch(`/api/jobs/${id}`, { method: "DELETE" });
    if (res.ok) router.push("/jobs");
  }

  if (loading || !job) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto p-4">
        <p className="text-sm text-muted-foreground">Loading...</p>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4">
      <div className="max-w-2xl mx-auto space-y-4 pb-8">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" onClick={() => router.push("/jobs")}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="font-semibold truncate">{job.name}</h2>
              {job.enabled ? <Badge variant="default">Enabled</Badge> : <Badge variant="secondary">Disabled</Badge>}
            </div>
            <p className="text-xs text-muted-foreground">{describeAllSchedules(getJobSchedules(job), (jobId) => jobNames.get(jobId))}</p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => router.push(`/jobs/${id}/edit`)}>
            <Pencil className="h-4 w-4 mr-1" />
            Edit
          </Button>
          <Button variant="outline" size="sm" onClick={handleTrigger} disabled={triggering}>
            {triggering ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Play className="h-4 w-4 mr-1" />}
            Run Now
          </Button>
          {runs.some((r) => r.status === "running") && (
            <Button variant="outline" size="sm" onClick={handleStop} disabled={stopping}>
              {stopping ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Square className="h-4 w-4 mr-1" />}
              Stop
            </Button>
          )}
          <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => setConfirmDelete(true)}>
            <Trash2 className="h-4 w-4 mr-1" />
            Delete
          </Button>
        </div>

        <PromptCard prompt={job.prompt} />

        <Card>
          <CardContent className="pt-4">
            <div className="grid grid-cols-2 gap-y-2 text-sm">
              <span className="text-muted-foreground">Model</span>
              <span className="text-right">{formatModel(job)}</span>
              {job.thinkingLevel && (
                <>
                  <span className="text-muted-foreground">Thinking</span>
                  <span className="text-right capitalize">{job.thinkingLevel}</span>
                </>
              )}
              <span className="text-muted-foreground">Runtime</span>
              {/* A job with no runtime runs on the server default, PTY. */}
              <span className="text-right uppercase">{job.runtime || "pty"}</span>
              <span className="text-muted-foreground">Max Duration</span>
              <span className="text-right">{job.maxDurationMinutes ?? 30} min</span>
              {job.cwd && (
                <>
                  <span className="text-muted-foreground">Directory</span>
                  <span className="text-right font-mono text-xs truncate">{job.cwd}</span>
                </>
              )}
              {job.worktree && (
                <>
                  <span className="text-muted-foreground">Worktree</span>
                  <span className="text-right">A new one for each run</span>
                </>
              )}
              <span className="text-muted-foreground">Permissions</span>
              <span className="text-right">
                {job.bypassPermissions ? "Bypass all" : `${(job.allowedTools || []).length} tools allowed`}
              </span>
              {(job.mcpServers || []).length > 0 && (
                <>
                  <span className="text-muted-foreground">MCP Servers</span>
                  <span className="text-right text-xs font-mono truncate">{(job.mcpServers || []).join(", ")}</span>
                </>
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Run History</CardTitle>
          </CardHeader>
          <CardContent>
            {runsLoading && <p className="text-sm text-muted-foreground">Loading runs...</p>}
            {!runsLoading && runs.length === 0 && <p className="text-sm text-muted-foreground">No runs yet.</p>}
            <div className="space-y-1">
              {runs.map((run) => (
                <button
                  key={run.id}
                  type="button"
                  className="w-full flex items-center gap-3 rounded px-2 py-2 hover:bg-muted transition-colors text-left"
                  onClick={() => router.push(`/jobs/${id}/runs/${run.id}`)}
                >
                  {runStatusBadge(run.status)}
                  <span className="text-xs text-muted-foreground flex-1">
                    {new Date(run.startedAt).toLocaleString()}
                    {isWorktreeKept(run.worktree) && <span className="block text-amber-600 dark:text-amber-400">Worktree kept</span>}
                  </span>
                  {run.durationMs != null && <span className="text-xs text-muted-foreground">{formatDuration(run.durationMs)}</span>}
                </button>
              ))}
            </div>
            {hasMore && (
              <Button variant="ghost" size="sm" className="w-full mt-2" onClick={loadMore} disabled={loadingMore}>
                {loadingMore ? "Loading..." : "Load more"}
              </Button>
            )}
          </CardContent>
        </Card>

        <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Delete Job</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-muted-foreground mb-4">
              Delete this job and all run history{keptWorktreesToo(keptWorktrees)}? This cannot be undone.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setConfirmDelete(false)}>
                Cancel
              </Button>
              <Button variant="destructive" onClick={handleDelete}>
                Delete
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  );
}
