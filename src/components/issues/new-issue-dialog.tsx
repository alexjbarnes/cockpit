"use client";

import { Loader2, Paperclip, X } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ProjectWorkflows } from "@/hooks/use-project-workflows";
import { resolveProjectStatuses } from "@/lib/issue-display";
import { forgetNewIssueDraft, keepNewIssueDraft, type NewIssueDraft, readNewIssueDraft } from "@/lib/new-issue-draft";
import { statusesFor, trackStops, workflowChoices } from "@/lib/workflow-display";
import type { Issue, Project } from "@/types";

const SELECT_CLASS = "rounded-md border bg-background px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring";

interface NewIssueDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  /** From useProjectWorkflows, so there is no choice while workflows are off. */
  workflows: ProjectWorkflows | null;
  defaultProjectId: string;
  /** The workflow to start on, for the default project. "" is its main one. */
  defaultWorkflowId?: string;
  onCreated: (issue: Issue) => void;
}

/** Creating an issue from either list: the Issues page and the session
 *  header's modal. Shared so the two cannot drift. What is written is kept
 *  until the issue is created or Cancel is pressed, however else the form is
 *  left, and the list being read again behind it leaves it alone. */
export function NewIssueDialog({ open, ...props }: NewIssueDialogProps) {
  return open ? <OpenNewIssueDialog {...props} /> : null;
}

function OpenNewIssueDialog({
  onOpenChange,
  projects,
  workflows,
  defaultProjectId,
  defaultWorkflowId = "",
  onCreated,
}: Omit<NewIssueDialogProps, "open">) {
  const [draft, setDraft] = useState(readNewIssueDraft);
  const { priority, title, description, images } = draft;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  function addImages(files: File[]): void {
    if (files.length === 0) return;
    if (images.length + files.length > 10) {
      setError("Attach at most 10 images");
      return;
    }
    change({ images: [...images, ...files] });
    setError(null);
  }

  // The project, workflow and status follow the page until they are picked: its
  // projects and workflows can arrive after the dialog has opened. A kept draft
  // can also name one that has been removed since.
  const picked = projects.find((p) => p.id === draft.projectId);
  const projectId = picked?.id ?? (defaultProjectId || projects[0]?.id || "");
  const boardStatuses = resolveProjectStatuses(projects.find((p) => p.id === projectId)).map((entry) => entry.name);
  const flows = workflows?.get(projectId) ?? [];
  const choices = workflowChoices(flows);
  const offered = workflows === null || choices.some((choice) => (choice.id ?? "") === draft.workflowId);
  const workflowId = (offered ? draft.workflowId : null) ?? (projectId === defaultProjectId ? defaultWorkflowId : "");
  const rules = flows.find((flow) => flow.id === (workflowId || null))?.workflow?.statuses ?? {};
  const path = trackStops(rules, boardStatuses).map((stop) => stop.status);
  // A status where only the project's other workflows do something is not on
  // offer, and one picked before the workflow was changed goes back to the start.
  const statusOptions = statusesFor(boardStatuses, flows, workflowId || null);
  const firstStatus = statusOptions.includes("Backlog") ? "Backlog" : (statusOptions[0] ?? "Backlog");
  const status = draft.status !== null && statusOptions.includes(draft.status) ? draft.status : firstStatus;

  /** The draft goes with the project and workflow it was written under, so the
   *  form comes back the same wherever it is opened next. */
  function change(patch: Partial<NewIssueDraft>): void {
    const next = { ...draft, projectId, ...(choices.length > 1 ? { workflowId } : {}), ...patch };
    setDraft(next);
    keepNewIssueDraft(next);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!projectId || !title.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("projectId", projectId);
      form.append("title", title.trim());
      form.append("status", status);
      if (workflowId) form.append("workflow", workflowId);
      if (priority) form.append("priority", priority);
      if (description.trim()) form.append("description", description.trim());
      for (const image of images) form.append("files", image, image.name);
      const res = await fetch("/api/issues", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Failed to create issue");
        return;
      }
      forgetNewIssueDraft();
      onCreated(data.issue);
      onOpenChange(false);
    } catch {
      setError("Failed to connect");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent onClose={() => onOpenChange(false)} data-testid="new-issue-dialog">
        <DialogHeader>
          <DialogTitle>New Issue</DialogTitle>
        </DialogHeader>
        {projects.length === 0 ? (
          <p className="text-sm text-muted-foreground mt-2">Create a project first, in Settings &gt; Projects.</p>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3 mt-2">
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Project</label>
              <select
                value={projectId}
                onChange={(e) => change({ projectId: e.target.value, workflowId: null, status: null })}
                data-testid="new-issue-project"
                className={`w-full ${SELECT_CLASS}`}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.prefix})
                  </option>
                ))}
              </select>
            </div>
            {choices.length > 1 && (
              <div className="space-y-1.5">
                <label className="text-sm font-medium" htmlFor="new-issue-workflow">
                  Workflow
                </label>
                <select
                  id="new-issue-workflow"
                  value={workflowId}
                  onChange={(e) => change({ workflowId: e.target.value })}
                  data-testid="new-issue-workflow"
                  className={`w-full ${SELECT_CLASS}`}
                >
                  {choices.map((choice) => (
                    <option key={choice.id ?? ""} value={choice.id ?? ""}>
                      {choice.name}
                    </option>
                  ))}
                </select>
                <p className="text-xs text-muted-foreground" data-testid="new-issue-workflow-path">
                  {path.length > 0 ? path.join(" → ") : "Nothing happens to the issue by itself."}
                </p>
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Status</label>
                <select
                  value={status}
                  onChange={(e) => change({ status: e.target.value })}
                  data-testid="new-issue-status"
                  className={`w-full ${SELECT_CLASS}`}
                >
                  {statusOptions.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">Priority</label>
                <select
                  value={priority}
                  onChange={(e) => change({ priority: e.target.value })}
                  data-testid="new-issue-priority"
                  className={`w-full ${SELECT_CLASS}`}
                >
                  <option value="">No priority</option>
                  <option value="1">Urgent</option>
                  <option value="2">High</option>
                  <option value="3">Medium</option>
                  <option value="4">Low</option>
                </select>
              </div>
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Title</label>
              <Input
                value={title}
                onChange={(e) => change({ title: e.target.value })}
                placeholder="What needs doing?"
                required
                autoFocus
                data-testid="new-issue-title"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-sm font-medium">Description (optional)</label>
              <textarea
                value={description}
                onChange={(e) => change({ description: e.target.value })}
                onPaste={(e) => {
                  const pasted = Array.from(e.clipboardData.files).filter((file) => file.type.startsWith("image/"));
                  if (pasted.length === 0) return;
                  e.preventDefault();
                  addImages(pasted);
                }}
                placeholder="Markdown supported. You can also paste an image here."
                data-testid="new-issue-description"
                className="w-full min-h-[100px] rounded-md border bg-background px-3 py-2 text-sm resize-y focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => fileInput.current?.click()} data-testid="new-issue-attach">
                  <Paperclip className="mr-1 h-3.5 w-3.5" />
                  Attach image
                </Button>
                <span className="text-xs text-muted-foreground">PNG, JPEG, GIF or WebP. You can also paste one into the description.</span>
              </div>
              <input
                ref={fileInput}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                multiple
                className="hidden"
                data-testid="new-issue-images"
                onChange={(e) => {
                  const picked = Array.from(e.target.files ?? []).filter((file) => file.type.startsWith("image/"));
                  e.target.value = "";
                  addImages(picked);
                }}
              />
              {images.length > 0 && (
                <ul className="space-y-1" data-testid="new-issue-image-list">
                  {images.map((file, index) => (
                    <li key={`${file.name}-${file.size}-${index}`} className="flex items-center gap-2 rounded border px-2 py-1 text-xs">
                      <Paperclip className="h-3 w-3 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{file.name}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${file.name}`}
                        onClick={() => change({ images: images.filter((_, i) => i !== index) })}
                        className="shrink-0 text-muted-foreground hover:text-destructive"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {error && <p className="text-sm text-destructive">{error}</p>}
            <div className="flex justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  forgetNewIssueDraft();
                  onOpenChange(false);
                }}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={saving || !title.trim()} data-testid="new-issue-create">
                {saving ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> : null}
                Create
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
