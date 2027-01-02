"use client";

import { ArrowLeft, ChevronDown, ChevronRight, ChevronUp, FileText, Loader2, MessageSquare, Square, Trash2, X } from "lucide-react";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentTranscriptProvider } from "@/components/agent-transcript-modal";
import { usePageHeader } from "@/components/app-shell";
import { MessageBubble } from "@/components/message-bubble";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { describeBase, describeLeft, isWorktreeKept, runSessionFolder } from "@/lib/run-worktree";
import type { ChatMessage, JobRun, JobRunToolUse, JobRunWorktree } from "@/types";

const MAX_PROMPT_LINES = 8;

function CollapsiblePrompt({ prompt }: { prompt: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = prompt.split("\n");
  const needsCollapse = lines.length > MAX_PROMPT_LINES;
  const displayText = needsCollapse && !expanded ? lines.slice(0, MAX_PROMPT_LINES).join("\n") : prompt;

  return (
    <div className="mt-2">
      <span className="text-muted-foreground">Prompt:</span>
      <pre className="mt-1 text-xs bg-muted rounded p-2 whitespace-pre-wrap">{displayText}</pre>
      {needsCollapse && (
        <button
          onClick={() => setExpanded(!expanded)}
          className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground mt-1 transition-colors"
        >
          {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          {expanded ? "Show less" : `Show all ${lines.length} lines`}
        </button>
      )}
    </div>
  );
}

function statusBadge(status: string) {
  switch (status) {
    case "success":
      return <Badge className="bg-green-600 text-white">Success</Badge>;
    case "failure":
      return <Badge variant="destructive">Failed</Badge>;
    case "timeout":
      return <Badge className="bg-yellow-600 text-white">Timeout</Badge>;
    case "running":
      return <Badge className="bg-blue-600 text-white">Running</Badge>;
    case "stopped":
      return <Badge variant="secondary">Stopped</Badge>;
    default:
      return <Badge variant="secondary">{status}</Badge>;
  }
}

function ToolEntry({ tool }: { tool: JobRunToolUse }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="border rounded-md">
      <button
        type="button"
        className="w-full flex items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted/50 transition-colors"
        onClick={() => setExpanded(!expanded)}
      >
        {expanded ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
        <span className="font-mono font-medium truncate min-w-0">{tool.name}</span>
        {tool.permitted !== undefined && (
          <Badge variant={tool.permitted ? "secondary" : "destructive"} className="text-[10px]">
            {tool.permitted ? "Allowed" : "Denied"}
          </Badge>
        )}
        {tool.durationMs != null && <span className="text-xs text-muted-foreground ml-auto shrink-0">{tool.durationMs}ms</span>}
      </button>
      {expanded && (
        <div className="border-t px-3 py-2 space-y-2">
          {tool.input && (
            <div>
              <p className="text-xs font-medium text-muted-foreground mb-1">Input</p>
              <pre className="text-xs bg-muted rounded p-2 overflow-x-auto max-h-48 whitespace-pre-wrap">{tool.input}</pre>
            </div>
          )}
          {tool.output && (
            <div>
              <p className="text-xs font-medium text-muted-foreground mb-1">Output</p>
              <pre className="text-xs bg-muted rounded p-2 overflow-x-auto max-h-48 whitespace-pre-wrap">{tool.output}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** What became of the worktree a run had, once the run was over. */
function worktreeOutcome(worktree: JobRunWorktree): string {
  const { left, removedAt } = worktree;
  const held = left ? describeLeft(left) : "";
  if (removedAt) {
    const gone = held ? `The run left ${held}. The worktree has since been removed.` : "It was removed when the run ended.";
    return `${gone} The session continues in the job's folder.`;
  }
  if (!left) return "";
  if (left.problem) return `The worktree could not be cleared away: ${left.problem}`;
  if (!held) return "The run's worktree is still here. Everything in it has since been committed and pushed.";
  return `The run left ${held}, so its worktree was kept. Continue the session to finish the work, or remove the worktree.`;
}

function RunWorktree({ run, onRemoved }: { run: JobRun; onRemoved: (run: JobRun) => void }) {
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const worktree = run.worktree;
  if (!worktree) return null;
  const kept = isWorktreeKept(worktree);
  const outcome = worktreeOutcome(worktree);

  async function remove() {
    setRemoving(true);
    setError(null);
    try {
      const res = await fetch(`/api/jobs/${run.jobId}/runs/${run.id}/worktree`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Could not remove the worktree (HTTP ${res.status})`);
      onRemoved(data.run);
      setConfirming(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the worktree");
    } finally {
      setRemoving(false);
    }
  }

  return (
    <div className="space-y-2" data-testid="run-worktree">
      <p className="text-xs text-muted-foreground break-words">
        A worktree of <span className="font-mono break-all">{worktree.repo}</span>
        {worktree.base && (
          <>
            , started from {describeBase(worktree.base)} at <span className="font-mono">{worktree.commit.slice(0, 7)}</span>
          </>
        )}
        . {!kept && outcome}
      </p>
      {kept && (
        <div className="space-y-2 rounded-md border border-amber-500/50 bg-amber-500/10 p-2.5 text-xs" data-testid="run-worktree-kept">
          <p className="break-words">
            {outcome}
            {worktree.left?.commits ? (
              <>
                {" "}
                Its branch is <span className="font-mono break-all">{worktree.branch}</span>.
              </>
            ) : null}
          </p>
          <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
            <Trash2 className="h-3 w-3 mr-1" />
            Remove Worktree
          </Button>
        </div>
      )}
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove Worktree</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground mb-4">
            {worktree.left?.files
              ? "What is not committed in it will be lost. This cannot be undone."
              : "Nothing in it will be lost that is not committed."}
            {worktree.left?.commits ? ` Its commits stay on the branch ${worktree.branch}.` : ""}
          </p>
          {error && <p className="text-sm text-destructive mb-4">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={remove} disabled={removing}>
              {removing ? "Removing..." : "Remove"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function TranscriptModal({
  jobId,
  runId,
  sessionId,
  cwd,
  onClose,
}: {
  jobId: string;
  runId: string;
  sessionId: string;
  cwd: string;
  onClose: () => void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const expandedToolIds = useRef<Set<string>>(new Set());

  useEffect(() => {
    fetch(`/api/jobs/${jobId}/runs/${runId}/transcript`)
      .then((res) => {
        if (!res.ok) throw new Error("Failed to load transcript");
        return res.json();
      })
      .then((data) => {
        setMessages(data.messages);
        setLoading(false);
      })
      .catch((err) => {
        setError(err.message);
        setLoading(false);
      });
  }, [jobId, runId]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [onClose]);

  const handleOverlayClick = useCallback(
    (e: React.MouseEvent) => {
      if (e.target === e.currentTarget) onClose();
    },
    [onClose],
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={handleOverlayClick}>
      <Card className="w-full max-w-3xl flex flex-col" style={{ maxHeight: "calc(100dvh - 2rem)" }}>
        <div className="flex items-center justify-between px-4 py-2 border-b shrink-0">
          <span className="text-sm font-medium text-muted-foreground">Run transcript</span>
          <Button variant="ghost" size="icon" className="h-6 w-6" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {loading && (
            <div className="flex justify-center py-12">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          )}
          {error && <div className="text-center text-sm text-red-500 py-12">{error}</div>}
          {!loading && messages.length === 0 && !error && (
            <div className="text-center text-sm text-muted-foreground py-12">No transcript found for this run.</div>
          )}
          {/* The run's agents are looked up in the run's own session. */}
          <AgentTranscriptProvider sessionId={sessionId} cwd={cwd}>
            {!loading &&
              messages.map((msg) => (
                <div key={msg.id}>
                  <MessageBubble message={msg} expandedToolIds={expandedToolIds} />
                </div>
              ))}
          </AgentTranscriptProvider>
        </div>
      </Card>
    </div>
  );
}

export default function RunDetailPage() {
  const params = useParams();
  const jobId = params.id as string;
  const runId = params.runId as string;
  const router = useRouter();

  usePageHeader("Run Detail", { hideActions: true });

  const [run, setRun] = useState<JobRun | null>(null);
  const [loading, setLoading] = useState(true);
  const [showTranscript, setShowTranscript] = useState(false);
  const [stopping, setStopping] = useState(false);

  const loadRun = useCallback(async () => {
    try {
      const res = await fetch(`/api/jobs/${jobId}/runs/${runId}`);
      if (!res.ok) {
        router.push(`/jobs/${jobId}`);
        return;
      }
      const data = await res.json();
      setRun(data.run);
    } finally {
      setLoading(false);
    }
  }, [jobId, runId, router]);

  useEffect(() => {
    loadRun();
  }, [loadRun]);

  async function handleStop() {
    setStopping(true);
    try {
      const res = await fetch(`/api/jobs/${jobId}/stop`, { method: "POST" });
      if (res.ok) {
        await loadRun();
      }
      setStopping(false);
    } catch {
      setStopping(false);
    }
  }

  if (loading || !run) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto p-4">
        <p className="text-sm text-muted-foreground">Loading...</p>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon" onClick={() => router.push(`/jobs/${jobId}`)}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            Run Summary
            {statusBadge(run.status)}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <span className="text-muted-foreground">Started:</span> {new Date(run.startedAt).toLocaleString()}
            </div>
            {run.completedAt && (
              <div>
                <span className="text-muted-foreground">Completed:</span> {new Date(run.completedAt).toLocaleString()}
              </div>
            )}
            {run.durationMs != null && (
              <div>
                <span className="text-muted-foreground">Duration:</span> {Math.round(run.durationMs / 1000)}s
              </div>
            )}
            <div>
              <span className="text-muted-foreground">Messages:</span> {run.messageCount}
            </div>
          </div>
          {run.error && <div className="mt-2 p-2 rounded bg-destructive/10 text-destructive text-xs">{run.error}</div>}
          <CollapsiblePrompt prompt={run.prompt} />
          <div>
            <span className="text-muted-foreground">Working Directory:</span> <span className="font-mono text-xs break-all">{run.cwd}</span>
          </div>
          <RunWorktree run={run} onRemoved={setRun} />
          <div className="pt-2 flex flex-wrap gap-2">
            {/* A run that never got as far as a session has none to show. */}
            {run.sessionId && (
              <>
                <Button variant="outline" size="sm" onClick={() => setShowTranscript(true)}>
                  <FileText className="h-3 w-3 mr-1" />
                  View Transcript
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => router.push(`/sessions/${run.sessionId}?cwd=${encodeURIComponent(runSessionFolder(run))}`)}
                >
                  <MessageSquare className="h-3 w-3 mr-1" />
                  Continue Session
                </Button>
              </>
            )}
            {run.status === "running" && (
              <Button variant="destructive" size="sm" onClick={handleStop} disabled={stopping}>
                {stopping ? <Loader2 className="h-3 w-3 mr-1 animate-spin" /> : <Square className="h-3 w-3 mr-1" />}
                Stop Now
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Tool Usage ({run.toolsUsed.length})</CardTitle>
        </CardHeader>
        <CardContent>
          {run.toolsUsed.length === 0 && <p className="text-sm text-muted-foreground">No tool invocations recorded.</p>}
          <div className="space-y-1">
            {run.toolsUsed.map((tool, i) => (
              <ToolEntry key={`${tool.name}-${tool.timestamp}-${i}`} tool={tool} />
            ))}
          </div>
        </CardContent>
      </Card>

      {showTranscript && (
        <TranscriptModal jobId={jobId} runId={runId} sessionId={run.sessionId} cwd={run.cwd} onClose={() => setShowTranscript(false)} />
      )}
    </div>
  );
}
