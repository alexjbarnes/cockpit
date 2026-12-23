"use client";

import { ArrowLeft, ChevronRight, Loader2, MessageSquarePlus, Paperclip, Pencil, Trash2, X } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { usePageHeader } from "@/components/app-shell";
import { CopyIssueKey } from "@/components/issues/copy-issue-key";
import { IssuePlanSection } from "@/components/issues/issue-plan";
import { IssueWorkflowSection } from "@/components/issues/issue-workflow";
import { MarkdownImage } from "@/components/markdown-image";
import { MarkdownRender } from "@/components/markdown-render";
import { QuestionPrompt, QuestionResult } from "@/components/question-card";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useEmbedded } from "@/hooks/use-embedded";
import { useSettings } from "@/hooks/use-settings";
import {
  actorHref,
  actorLabel,
  commentsNewestFirst,
  describeActivityAction,
  issueReturnPath,
  resolveProjectStatuses,
  statusColor,
} from "@/lib/issue-display";
import { attachmentHref, isImagePath } from "@/lib/markdown-images";
import { toggleTaskItem } from "@/lib/markdown-tasks";
import { isModalPath, pageModalMessage } from "@/lib/page-modal";
import { cn } from "@/lib/utils";
import type { Issue, IssueActor, IssueAttachment, Project } from "@/types";

const SELECT_CLASS = "rounded-md border bg-background px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring";
/** What the attach picker offers; the upload route enforces the same list. */
const ATTACHMENT_ACCEPT = ".png,.jpg,.jpeg,.gif,.webp,.pdf,.txt";

/** The actor's name, as a link to its session transcript or job page when it
 *  has one (session/job), plain text otherwise (user, assistant). */
/** A card that folds away, for what is reference rather than reading: closed
 *  until opened, with its count in the heading. `actions` sits beside the
 *  toggle, so a control stays reachable while the card is shut. */
function CollapsibleCard({
  title,
  count,
  testId,
  actions,
  children,
}: {
  title: string;
  count?: number;
  testId?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Card data-testid={testId}>
      <CardHeader className="pb-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
            data-testid={testId ? `${testId}-toggle` : undefined}
          >
            {/* Nudged up so its centre lines up with the cap height of the
                title rather than the middle of its line box, which sits lower
                because of the descenders. */}
            <ChevronRight
              className={cn("h-4 w-4 shrink-0 -translate-y-0.5 text-muted-foreground transition-transform", open && "rotate-90")}
            />
            <CardTitle className="text-base">
              {title}
              {count !== undefined ? ` (${count})` : ""}
            </CardTitle>
          </button>
          {actions}
        </div>
      </CardHeader>
      {open && <CardContent>{children}</CardContent>}
    </Card>
  );
}

function ActorName({ actor, className }: { actor: IssueActor; className?: string }) {
  const href = actorHref(actor);
  const label = actorLabel(actor);
  if (!href) return <span className={className}>{label}</span>;
  return (
    <Link href={href} className={`${className ?? ""} underline-offset-2 hover:underline`.trim()}>
      {label}
    </Link>
  );
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleString();
}

async function patchIssue(key: string, patch: Record<string, unknown>): Promise<{ ok: true; issue: Issue } | { ok: false; error: string }> {
  try {
    const res = await fetch(`/api/issues/${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: data.error || "Failed to save" };
    return { ok: true, issue: data.issue };
  } catch {
    return { ok: false, error: "Failed to connect" };
  }
}

export default function IssueDetailPage() {
  const { key } = useParams<{ key: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const backTo = issueReturnPath(searchParams.get("from"));
  const embedded = useEmbedded();
  // Inside the page modal, an issue opened over a session goes back by
  // closing the modal, which reveals the session's own issue list: the frame
  // cannot show a session. One opened from a page the modal does show (the
  // Issues list, reached from the sidebar) goes back to that page inside it.
  const goBack = useCallback(() => {
    if (embedded && !isModalPath(backTo.split("?")[0])) {
      window.parent.postMessage(pageModalMessage({ type: "close" }), window.location.origin);
      return;
    }
    router.push(backTo);
  }, [embedded, backTo, router]);

  /** From the session's list, put the key in the composer behind the modal and
   *  close both the issue modal and the list. */
  const insertIntoSession = useCallback(() => {
    if (!key) return;
    window.parent.dispatchEvent(new CustomEvent("cockpit:insert-issue", { detail: { key } }));
    window.parent.postMessage(pageModalMessage({ type: "close" }), window.location.origin);
  }, [key]);
  usePageHeader("Issue", { hideActions: true });
  const { settings, loaded: settingsLoaded } = useSettings();

  const [issue, setIssue] = useState<Issue | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  // Counts loads of the issue, so the plan beside it is read again with each.
  const [revision, setRevision] = useState(0);
  const [notFound, setNotFound] = useState(false);

  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [descriptionDraft, setDescriptionDraft] = useState("");
  const [savingDetails, setSavingDetails] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);

  const [savingStatus, setSavingStatus] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [savingPriority, setSavingPriority] = useState(false);
  const [priorityError, setPriorityError] = useState<string | null>(null);

  const [labelInput, setLabelInput] = useState("");
  const [savingLabels, setSavingLabels] = useState(false);
  const [labelsError, setLabelsError] = useState<string | null>(null);

  const [commentDraft, setCommentDraft] = useState("");
  const [savingComment, setSavingComment] = useState(false);
  // Comments start open; this only remembers the ones the reader folded away.
  const [collapsedComments, setCollapsedComments] = useState<Record<string, boolean>>({});
  // A failed answer save remounts that question card (its retry count is part
  // of its key), so the reader can try again rather than the card locking on
  // its first failed submit.
  const [answerErrors, setAnswerErrors] = useState<Record<string, string>>({});
  const [answerAttempts, setAnswerAttempts] = useState<Record<string, number>>({});
  const [answering, setAnswering] = useState<string | null>(null);

  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const commentRef = useRef<HTMLTextAreaElement>(null);

  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [commentError, setCommentError] = useState<string | null>(null);

  const fetchIssue = useCallback(async () => {
    const res = await fetch(`/api/issues/${encodeURIComponent(key)}`);
    if (!res.ok) {
      setNotFound(true);
      setLoading(false);
      return;
    }
    const data = await res.json();
    setIssue(data.issue);
    setRevision((n) => n + 1);
    setLoading(false);
  }, [key]);

  useEffect(() => {
    fetchIssue();
  }, [fetchIssue]);

  // An agent may have written a plan, commented or moved the issue while this
  // page sat in the background; coming back to it shows what is there now.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") fetchIssue();
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [fetchIssue]);

  useEffect(() => {
    fetch("/api/projects")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setProjects(d.projects || []))
      .catch(() => {});
  }, []);

  // See issues/page.tsx's identical guard for why this waits on settingsLoaded.
  useEffect(() => {
    if (settingsLoaded && !settings.issuesEnabled) router.replace("/");
  }, [settingsLoaded, settings.issuesEnabled, router]);

  function startEditing() {
    if (!issue) return;
    setTitleDraft(issue.title);
    setDescriptionDraft(issue.description);
    setDetailsError(null);
    setEditing(true);
  }

  async function saveDetails() {
    if (!issue || !titleDraft.trim()) return;
    setSavingDetails(true);
    setDetailsError(null);
    const result = await patchIssue(issue.key, { title: titleDraft.trim(), description: descriptionDraft });
    if (result.ok) {
      setIssue(result.issue);
      setEditing(false);
    } else {
      setDetailsError(result.error);
    }
    setSavingDetails(false);
  }

  /** Tick or untick a task in the rendered description, saving the markdown
   *  immediately. The optimistic value is what the next click reads, so rapid
   *  toggles accumulate instead of overwriting each other; a failed save puts
   *  back the text only if no later toggle has replaced it. */
  async function toggleDescriptionTask(index: number, checked: boolean) {
    if (!issue) return;
    const next = toggleTaskItem(issue.description, index, checked);
    if (next === issue.description) return;
    const previous = issue.description;
    setDetailsError(null);
    setIssue({ ...issue, description: next });
    const result = await patchIssue(issue.key, { description: next });
    if (!result.ok) {
      setIssue((current) => (current && current.description === next ? { ...current, description: previous } : current));
      setDetailsError(result.error);
      return;
    }
    setIssue((current) => (current && current.description === next ? result.issue : current));
  }

  /** True when the move was saved. */
  async function changeStatus(status: string): Promise<boolean> {
    if (!issue || status === issue.status) return false;
    setSavingStatus(true);
    setStatusError(null);
    const result = await patchIssue(issue.key, { status });
    if (result.ok) setIssue(result.issue);
    else setStatusError(result.error);
    setSavingStatus(false);
    return result.ok;
  }

  async function changePriority(priority: number) {
    if (!issue) return;
    setSavingPriority(true);
    setPriorityError(null);
    const result = await patchIssue(issue.key, { priority });
    if (result.ok) setIssue(result.issue);
    else setPriorityError(result.error);
    setSavingPriority(false);
  }

  async function addLabel() {
    const trimmed = labelInput.trim();
    if (!issue || !trimmed) return;
    const current = issue.labels || [];
    if (current.includes(trimmed)) {
      setLabelInput("");
      return;
    }
    setSavingLabels(true);
    setLabelsError(null);
    const result = await patchIssue(issue.key, { labels: [...current, trimmed] });
    if (result.ok) {
      setIssue(result.issue);
      setLabelInput("");
    } else {
      setLabelsError(result.error);
    }
    setSavingLabels(false);
  }

  async function removeLabel(label: string) {
    if (!issue) return;
    setSavingLabels(true);
    setLabelsError(null);
    const result = await patchIssue(issue.key, { labels: (issue.labels || []).filter((l) => l !== label) });
    if (result.ok) setIssue(result.issue);
    else setLabelsError(result.error);
    setSavingLabels(false);
  }

  async function submitComment() {
    if (!issue || !commentDraft.trim()) return;
    setSavingComment(true);
    setCommentError(null);
    try {
      const res = await fetch(`/api/issues/${encodeURIComponent(issue.key)}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body: commentDraft.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setCommentError(data.error || "Failed to add comment");
        return;
      }
      setIssue(data.issue);
      setCommentDraft("");
    } catch {
      setCommentError("Failed to connect");
    } finally {
      setSavingComment(false);
    }
  }

  async function submitAnswers(commentId: string, answers: Record<string, string>) {
    if (!issue) return;
    setAnswering(commentId);
    setAnswerErrors((prev) => ({ ...prev, [commentId]: "" }));
    try {
      const res = await fetch(`/api/issues/${encodeURIComponent(issue.key)}/comments/${commentId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answers }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAnswerErrors((prev) => ({ ...prev, [commentId]: data.error || "Failed to save answers" }));
        setAnswerAttempts((prev) => ({ ...prev, [commentId]: (prev[commentId] ?? 0) + 1 }));
        return;
      }
      setIssue(data.issue);
      // Answers can release a workflow stage that was held waiting on them.
      setRevision((n) => n + 1);
    } catch {
      setAnswerErrors((prev) => ({ ...prev, [commentId]: "Failed to connect" }));
      setAnswerAttempts((prev) => ({ ...prev, [commentId]: (prev[commentId] ?? 0) + 1 }));
    } finally {
      setAnswering(null);
    }
  }

  async function uploadAttachments(files: File[], inline: boolean): Promise<{ added: IssueAttachment[]; error: string | null }> {
    if (!issue || files.length === 0) return { added: [], error: null };
    setUploading(true);
    const added: IssueAttachment[] = [];
    let error: string | null = null;
    try {
      // One at a time: each response carries the whole issue, so overlapping
      // writes would let an older answer put the list back.
      for (const file of files) {
        const form = new FormData();
        form.append("file", file);
        if (inline) form.append("inline", "1");
        const res = await fetch(`/api/issues/${encodeURIComponent(issue.key)}/attachments`, { method: "POST", body: form });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          error = data.error || `Upload failed (${res.status})`;
          continue;
        }
        setIssue(data.issue);
        if (data.attachment) added.push(data.attachment as IssueAttachment);
      }
    } catch {
      error = "Failed to connect";
    } finally {
      setUploading(false);
    }
    return { added, error };
  }

  async function handleAttachmentFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    // Cleared now, so choosing the same file again still fires a change.
    e.target.value = "";
    const { error } = await uploadAttachments(files, false);
    setUploadError(error);
  }

  // A pasted screenshot is stored as an inline picture and written into the
  // comment as markdown, so it reads where it was pasted rather than only
  // turning up in the Attachments card.
  async function handleCommentPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
    if (!issue || files.length === 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = el.selectionStart ?? commentDraft.length;
    const end = el.selectionEnd ?? start;
    const { added, error } = await uploadAttachments(files, true);
    setCommentError(error);
    if (added.length === 0) return;
    const markdown = added.map((a) => `![${a.title}](${attachmentHref(issue.key, a.id)})`).join("\n");
    setCommentDraft((draft) => draft.slice(0, start) + markdown + draft.slice(end));
    requestAnimationFrame(() => {
      const pos = start + markdown.length;
      commentRef.current?.focus();
      commentRef.current?.setSelectionRange(pos, pos);
    });
  }

  async function deleteIssue() {
    if (!issue) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/issues/${encodeURIComponent(issue.key)}`, { method: "DELETE" });
      if (!res.ok) {
        // Staying on the page with the reason beats bouncing to a list that
        // still shows the issue, which is what a silent failure looks like.
        const body = await res.json().catch(() => ({}));
        setDeleteError(body.error || `Delete failed (${res.status})`);
        return;
      }
      // The session's list sits behind the page modal and did not remount, so
      // tell it which row to drop before the modal closes.
      (embedded ? window.parent : window).dispatchEvent(new CustomEvent("cockpit:issue-deleted", { detail: { key: issue.key } }));
      goBack();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setDeleting(false);
    }
  }

  if (!settingsLoaded || loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!settings.issuesEnabled) return null;

  if (notFound || !issue) {
    return (
      <div className="flex-1 p-4">
        <Button variant="ghost" size="sm" onClick={goBack}>
          <ArrowLeft className="h-4 w-4 mr-1" />
          Back
        </Button>
        <p className="text-sm text-muted-foreground mt-8 text-center">Issue not found.</p>
      </div>
    );
  }

  const project = projects.find((p) => p.id === issue.projectId);
  // The project's enabled statuses, plus the issue's current status if it sits
  // in a disabled/removed one — so it's always visible and changeable.
  const statusNames = resolveProjectStatuses(project).map((s) => s.name);
  const statusOptions = statusNames.includes(issue.status) ? statusNames : [issue.status, ...statusNames];

  // A picture written into a comment or the plan is shown there, so it is not
  // listed again. A stored file is only reachable through the serving route; a
  // remote address links directly.
  const listed = issue.attachments.filter((a) => !a.inline);
  const attachmentSrc = (a: IssueAttachment) => (a.url.startsWith("/") ? attachmentHref(issue.key, a.id) : a.url);
  const pictures = listed.filter((a) => isImagePath(a.url));
  const files = listed.filter((a) => !isImagePath(a.url));

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4">
      <div className="max-w-3xl mx-auto space-y-4 pb-8">
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" onClick={goBack} aria-label="Back">
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <span className="font-mono text-sm text-muted-foreground">{issue.key}</span>
          <CopyIssueKey value={issue.key} />
          {embedded && backTo.startsWith("/sessions/") && (
            <Button
              variant="ghost"
              size="icon"
              onClick={insertIntoSession}
              title="Put issue ID in the session's message box"
              aria-label="Put issue ID in the session's message box"
              data-testid={`insert-issue-${issue.key}`}
              className="shrink-0"
            >
              <MessageSquarePlus className="h-4 w-4" />
            </Button>
          )}
          {project && <span className="min-w-0 truncate text-sm text-muted-foreground">{project.name}</span>}
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto shrink-0 text-destructive hover:text-destructive"
            onClick={() => setConfirmDelete(true)}
            title="Delete issue"
          >
            <Trash2 className="h-4 w-4" />
          </Button>
        </div>

        <Card>
          <CardContent className="pt-6 space-y-4">
            {!editing ? (
              <div className="flex items-start justify-between gap-2">
                <h1 className="text-lg font-semibold flex-1 min-w-0 break-words">{issue.title}</h1>
                <Button variant="ghost" size="icon" className="shrink-0" onClick={startEditing} title="Edit title & description">
                  <Pencil className="h-4 w-4" />
                </Button>
              </div>
            ) : (
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Title</label>
                <Input value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)} />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", statusColor(issue.status, project))} />
              <select
                value={issue.status}
                disabled={savingStatus}
                onChange={(e) => changeStatus(e.target.value)}
                className={SELECT_CLASS}
                data-testid="issue-status"
              >
                {statusOptions.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <select
                value={issue.priority ?? 0}
                disabled={savingPriority}
                onChange={(e) => changePriority(Number(e.target.value))}
                className={SELECT_CLASS}
              >
                <option value={0}>No priority</option>
                <option value={1}>Urgent</option>
                <option value={2}>High</option>
                <option value={3}>Medium</option>
                <option value={4}>Low</option>
              </select>
            </div>
            {statusError && <p className="text-xs text-destructive">{statusError}</p>}
            {priorityError && <p className="text-xs text-destructive">{priorityError}</p>}

            <div>
              {(issue.labels || []).length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-1.5">
                  {(issue.labels || []).map((label) => (
                    <span key={label} className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-md bg-primary/10 text-primary">
                      {label}
                      <button type="button" onClick={() => removeLabel(label)} className="hover:text-destructive">
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="flex gap-2">
                <Input
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addLabel();
                    }
                  }}
                  placeholder="Add a label"
                  className="flex-1"
                />
                <Button variant="outline" size="sm" onClick={addLabel} disabled={!labelInput.trim() || savingLabels}>
                  Add
                </Button>
              </div>
              {labelsError && <p className="text-xs text-destructive mt-1">{labelsError}</p>}
            </div>

            {!editing ? (
              <div className="border-t pt-4">
                <MarkdownRender content={issue.description || "*No description.*"} variant="full" onTaskToggle={toggleDescriptionTask} />
              </div>
            ) : (
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Description</label>
                <textarea
                  value={descriptionDraft}
                  onChange={(e) => setDescriptionDraft(e.target.value)}
                  placeholder="Markdown supported"
                  className="w-full min-h-[160px] rounded-md border bg-background px-3 py-2 text-sm font-mono resize-y focus:outline-none focus:ring-2 focus:ring-ring"
                />
              </div>
            )}
            {detailsError && <p className="text-xs text-destructive">{detailsError}</p>}
            {editing && (
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => setEditing(false)} disabled={savingDetails}>
                  Cancel
                </Button>
                <Button size="sm" onClick={saveDetails} disabled={savingDetails || !titleDraft.trim()}>
                  {savingDetails ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : null}
                  Save
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        <IssuePlanSection issueKey={issue.key} status={issue.status} revision={revision} onIssueChange={setIssue} />

        {settings.workflowsEnabled && (
          <IssueWorkflowSection
            issueKey={issue.key}
            status={issue.status}
            revision={revision}
            onMove={changeStatus}
            onChanged={fetchIssue}
          />
        )}

        <CollapsibleCard
          title="Attachments"
          count={listed.length}
          testId="issue-attachments"
          actions={
            <>
              <input
                ref={attachmentInputRef}
                type="file"
                multiple
                accept={ATTACHMENT_ACCEPT}
                className="hidden"
                data-testid="issue-attachment-input"
                onChange={handleAttachmentFiles}
              />
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0"
                title="Add a picture or file"
                aria-label="Add a picture or file"
                data-testid="issue-attachment-add"
                disabled={uploading}
                onClick={() => attachmentInputRef.current?.click()}
              >
                {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Paperclip className="h-4 w-4" />}
              </Button>
            </>
          }
        >
          <div className="space-y-3">
            {uploadError && <p className="text-xs text-destructive">{uploadError}</p>}
            {listed.length === 0 && <p className="text-sm text-muted-foreground">No attachments yet.</p>}
            {pictures.length > 0 && (
              <div data-testid="issue-attachment-images">
                {pictures.map((a) => (
                  <MarkdownImage key={a.id} src={attachmentSrc(a)} alt={a.title} />
                ))}
              </div>
            )}
            {files.length > 0 && (
              <div className="space-y-1.5">
                {files.map((a) => (
                  <a
                    key={a.id}
                    href={attachmentSrc(a)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-2 text-sm text-primary hover:underline"
                  >
                    <Paperclip className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{a.title}</span>
                  </a>
                ))}
              </div>
            )}
          </div>
        </CollapsibleCard>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Comments ({issue.comments.length})</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {issue.comments.length === 0 && <p className="text-sm text-muted-foreground">No comments yet.</p>}
            {commentsNewestFirst(issue.comments).map((c) => {
              const answered = c.questions?.length ? c.answers : undefined;
              const open = !collapsedComments[c.id];
              return (
                <div
                  key={`${c.id}-${answerAttempts[c.id] ?? 0}`}
                  className="border rounded-md p-3"
                  data-testid={`issue-comment-card-${c.id}`}
                >
                  <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
                    <button
                      type="button"
                      onClick={() => setCollapsedComments((prev) => ({ ...prev, [c.id]: !prev[c.id] }))}
                      aria-expanded={open}
                      aria-label={open ? "Collapse comment" : "Expand comment"}
                      className="shrink-0 rounded p-0.5 hover:bg-muted/60 focus:outline-none focus:ring-1 focus:ring-ring"
                      data-testid={`issue-comment-toggle-${c.id}`}
                    >
                      <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-90")} />
                    </button>
                    <ActorName actor={c.author} className="font-medium text-foreground" />
                    <span>{formatDate(c.createdAt)}</span>
                  </div>
                  {/* Kept mounted while collapsed: a half-answered question
                      card must not lose the reader's selections. */}
                  <div className={open ? undefined : "hidden"} data-testid={`issue-comment-body-${c.id}`}>
                    {/* The description's rendering, not the lite one: comments carry
                        the same long paths and code, and lite has nothing to wrap
                        them, so on a phone they ran off the card. */}
                    {c.body && <MarkdownRender content={c.body} variant="full" />}
                    {c.questions?.length ? (
                      answered ? (
                        <div className="mt-2 space-y-3 rounded-lg border border-border bg-background/50 p-3" data-testid="issue-answers">
                          <QuestionResult questions={c.questions} answers={new Map(Object.entries(answered))} />
                          {c.answeredAt && <div className="text-[11px] text-muted-foreground">Answered {formatDate(c.answeredAt)}</div>}
                        </div>
                      ) : (
                        <div className="mt-2" data-testid="issue-question-prompt">
                          <QuestionPrompt questions={c.questions} requestId={c.id} onSubmit={submitAnswers} submitLabel="Save answers" />
                          {answering === c.id && <p className="mt-1 text-xs text-muted-foreground">Saving...</p>}
                          {answerErrors[c.id] && <p className="mt-1 text-xs text-destructive">{answerErrors[c.id]}</p>}
                        </div>
                      )
                    ) : null}
                  </div>
                </div>
              );
            })}

            <div className="space-y-2 pt-2 border-t">
              <textarea
                ref={commentRef}
                data-testid="comment-input"
                value={commentDraft}
                onChange={(e) => setCommentDraft(e.target.value)}
                onPaste={handleCommentPaste}
                placeholder="Add a comment (markdown supported; paste a screenshot to attach it)"
                className="w-full min-h-[80px] rounded-md border bg-background px-3 py-2 text-sm resize-y focus:outline-none focus:ring-2 focus:ring-ring"
              />
              {commentError && <p className="text-xs text-destructive">{commentError}</p>}
              <div className="flex justify-end">
                <Button size="sm" onClick={submitComment} disabled={savingComment || uploading || !commentDraft.trim()}>
                  {savingComment ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : null}
                  Comment
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

        <CollapsibleCard title="Activity" count={issue.activity.length} testId="issue-activity">
          <div className="space-y-2">
            {[...issue.activity].reverse().map((entry) => (
              <div key={entry.id} className="flex items-center gap-2 text-xs text-muted-foreground">
                <span>
                  <ActorName actor={entry.actor} /> {describeActivityAction(entry)}
                </span>
                <span>·</span>
                <span>{formatDate(entry.createdAt)}</span>
              </div>
            ))}
          </div>
        </CollapsibleCard>
      </div>

      <Dialog open={confirmDelete} onOpenChange={(open) => !deleting && setConfirmDelete(open)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete {issue.key}?</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              This removes the issue, its comments, its activity trail and its attachments. It cannot be undone, and{" "}
              <span className="font-mono">{issue.key}</span> will not be reused. To retire an issue while keeping the record, set its status
              to Cancelled instead.
            </p>
            {deleteError && <p className="text-sm text-destructive">{deleteError}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setConfirmDelete(false)} disabled={deleting}>
                Cancel
              </Button>
              <Button variant="destructive" onClick={deleteIssue} disabled={deleting}>
                {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : "Delete"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
