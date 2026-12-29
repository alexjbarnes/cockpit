/**
 * The issue being written in New Issue, kept until it is created or cancelled,
 * so that leaving the form does not lose it: a tapped notification, a press
 * outside it, the page reloading. Kept for this tab. Storage holds text and
 * not files, so the pictures last only until a reload.
 */
export interface NewIssueDraft {
  /** This and the two below are null until picked, and follow the page. */
  projectId: string | null;
  /** "" is the project's main workflow. */
  workflowId: string | null;
  status: string | null;
  /** "" is no priority. */
  priority: string;
  title: string;
  description: string;
  images: File[];
}

const DRAFT_KEY = "cockpit_new_issue_draft";

let images: File[] = [];

/** What was being written, or a blank one. */
export function readNewIssueDraft(): NewIssueDraft {
  let kept: Record<string, unknown> | null = null;
  try {
    kept = JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? "null");
  } catch {
    // Storage is off, or holds something else: start blank.
  }
  const text = (name: string): string | null => (typeof kept?.[name] === "string" ? (kept[name] as string) : null);
  return {
    projectId: text("projectId"),
    workflowId: text("workflowId"),
    status: text("status"),
    priority: text("priority") ?? "",
    title: text("title") ?? "",
    description: text("description") ?? "",
    images: kept ? images : [],
  };
}

/** Keep the draft as it now is. With nothing written there is nothing to keep. */
export function keepNewIssueDraft(draft: NewIssueDraft): void {
  if (!draft.title.trim() && !draft.description.trim() && draft.images.length === 0) {
    forgetNewIssueDraft();
    return;
  }
  const { images: files, ...rest } = draft;
  images = files;
  try {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify(rest));
  } catch {
    // Storage is off or full: the form still works, and is not kept.
  }
}

export function forgetNewIssueDraft(): void {
  images = [];
  try {
    sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    // Storage is off, so there is nothing in it.
  }
}
