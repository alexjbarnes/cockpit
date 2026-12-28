"use client";

import { ClipboardList, Plus, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePageHeader } from "@/components/app-shell";
import { WorkflowFlowsProvider } from "@/components/issues/issue-flow";
import { GroupHeader, IssueList } from "@/components/issues/issue-list";
import { KanbanBoard } from "@/components/issues/kanban-board";
import { NewIssueDialog } from "@/components/issues/new-issue-dialog";
import { RefreshOnFlow } from "@/components/issues/refresh-on-flow";
import { IssuesWorkflowsSwitch } from "@/components/nav/place-switch";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Segmented } from "@/components/ui/segmented";
import { useProjectWorkflows } from "@/hooks/use-project-workflows";
import { useScrollRestoration } from "@/hooks/use-scroll-restoration";
import { useSettings } from "@/hooks/use-settings";
import type { IssuePlacement, IssueProjectGroup, QuickFilter } from "@/lib/issue-display";
import {
  filterByQuickFilter,
  filterIssues,
  groupIssuesByProject,
  groupIssuesByStatus,
  ISSUE_STATUSES,
  labelColor,
  NO_LABEL_GROUP,
  placementAt,
  placeOptimistically,
  resolveProjectStatuses,
  sortIssuesByOrder,
} from "@/lib/issue-display";
import { mergeIssueChanges, sendIssuePlacement } from "@/lib/issue-drag";
import { createStaleGuard } from "@/lib/stale-guard";
import { cn } from "@/lib/utils";
import { statusesFor, workflowChoices } from "@/lib/workflow-display";
import type { Issue, IssueStatus, Project } from "@/types";

type IssueView = "status" | "project" | "board";

/** The workflow filter's value for a project's main workflow, which has no id. */
const MAIN_WORKFLOW = "main";

const SELECT_CLASS = "rounded-md border bg-background px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-ring";
// This was a fourth hand-written copy of the nine status strings until now —
// found while consolidating the other three onto @/types's canonical
// ISSUE_STATUSES (see that file's comment). "" up front is this dropdown's
// own "all statuses" option, not part of the canonical list.
const ALL_STATUSES: (IssueStatus | "")[] = ["", ...ISSUE_STATUSES];

const QUICK_FILTERS: { value: QuickFilter; label: string }[] = [
  { value: "active", label: "Active" },
  { value: "backlog", label: "Backlog" },
  { value: "all", label: "All issues" },
];

// "By status"/"By project" and per-project collapse state, mirroring the
// get/save-a-JSON-map-under-one-key convention SidebarSection already uses
// for its own per-section collapse state (src/components/sidebar-section.tsx)
// — same shape, separate storage key since these are unrelated collapse
// namespaces (nav sections vs. issue project groups).
const VIEW_KEY = "cockpit_issues_view";
const FILTERS_KEY = "cockpit_issues_filters";
const PROJECT_OPEN_KEY = "cockpit_issues_projects_open";
const BOARD_ORDER_KEY = "cockpit_issues_board_order";

function getProjectOpen(id: string): boolean {
  try {
    const raw = localStorage.getItem(PROJECT_OPEN_KEY);
    if (raw) {
      const map = JSON.parse(raw);
      if (id in map) return map[id];
    }
  } catch {}
  return true;
}

function saveProjectOpen(id: string, open: boolean): void {
  try {
    const raw = localStorage.getItem(PROJECT_OPEN_KEY);
    const map = raw ? JSON.parse(raw) : {};
    map[id] = open;
    localStorage.setItem(PROJECT_OPEN_KEY, JSON.stringify(map));
  } catch {}
}

// Deliberately leaner than IssueRow: project + label are already implied by
// where this row sits, so repeating project/priority/labels here would just
// be noise. Matches the reference screenshot: truncated title, small status
// indicator, nothing else.
function ProjectViewIssueRow({ issue, onClick }: { issue: Issue; onClick: () => void }) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      className="flex items-center gap-2 pl-14 pr-4 py-2.5 border-b last:border-b-0 hover:bg-accent/50 transition-colors cursor-pointer"
    >
      <span className="flex-1 min-w-0 truncate text-sm">{issue.title}</span>
      <span className="shrink-0 whitespace-nowrap rounded-full border px-1.5 py-0.5 text-[10px] text-muted-foreground">{issue.status}</span>
    </div>
  );
}

/** One collapsible project group in the "By project" view: a header row
 *  (name + total count, persisted open/closed via getProjectOpen/
 *  saveProjectOpen) holding its label sub-groups, each independently
 *  collapsible (not persisted — only per-project state was asked for). */
function ProjectGroupCard({ group, onIssueClick }: { group: IssueProjectGroup; onIssueClick: (issue: Issue) => void }) {
  const [open, setOpen] = useState(true);
  const [collapsedLabels, setCollapsedLabels] = useState<Set<string>>(new Set());

  useEffect(() => {
    setOpen(getProjectOpen(group.project.id));
  }, [group.project.id]);

  const toggleProject = () => {
    const next = !open;
    setOpen(next);
    saveProjectOpen(group.project.id, next);
  };

  const toggleLabel = (label: string) => {
    setCollapsedLabels((prev) => {
      const next = new Set(prev);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  };

  return (
    <Card className="py-0 overflow-hidden">
      <CardContent className="p-0">
        <GroupHeader
          open={open}
          onToggle={toggleProject}
          label={group.project.name}
          count={group.issues.length}
          className="pl-4"
          labelClassName="font-semibold"
        />
        {open &&
          group.labelGroups.map((lg) => {
            const labelOpen = !collapsedLabels.has(lg.label);
            return (
              <div key={lg.label} className="border-t">
                <GroupHeader
                  open={labelOpen}
                  onToggle={() => toggleLabel(lg.label)}
                  label={lg.label}
                  count={lg.issues.length}
                  className="pl-8 py-2.5"
                  labelClassName="font-medium"
                  dot={
                    <span
                      className={cn(
                        "h-2.5 w-2.5 rounded-full shrink-0",
                        lg.label === NO_LABEL_GROUP ? "bg-muted-foreground/30" : labelColor(lg.label),
                      )}
                    />
                  }
                />
                {labelOpen &&
                  lg.issues.map((issue) => <ProjectViewIssueRow key={issue.id} issue={issue} onClick={() => onIssueClick(issue)} />)}
              </div>
            );
          })}
      </CardContent>
    </Card>
  );
}

export default function IssuesPage() {
  const headerActions = useMemo(() => <IssuesWorkflowsSwitch side="issues" />, []);
  usePageHeader("Issues", { hideActions: true, actions: headerActions });
  const scrollRef = useScrollRestoration<HTMLDivElement>("issues-scroll");
  const router = useRouter();
  const { settings, loaded: settingsLoaded } = useSettings();

  const [issues, setIssues] = useState<Issue[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [fetching, setFetching] = useState(true);
  const [projectFilter, setProjectFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<IssueStatus | "">("");
  const [newOpen, setNewOpen] = useState(false);
  const [view, setView] = useState<IssueView>("status");
  const [boardOrder, setBoardOrder] = useState<"custom" | "workflow">("custom");
  const [workflowFilter, setWorkflowFilter] = useState("");
  const [quickFilter, setQuickFilter] = useState<QuickFilter>("all");
  const [filtersHydrated, setFiltersHydrated] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);

  useEffect(() => {
    const stored = localStorage.getItem(VIEW_KEY);
    if (stored === "status" || stored === "project" || stored === "board") setView(stored);
    if (localStorage.getItem(BOARD_ORDER_KEY) === "workflow") setBoardOrder("workflow");
    try {
      const raw = localStorage.getItem(FILTERS_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (typeof saved.projectFilter === "string") setProjectFilter(saved.projectFilter);
        if (typeof saved.workflowFilter === "string") setWorkflowFilter(saved.workflowFilter);
        if (
          saved.statusFilter === "" ||
          (typeof saved.statusFilter === "string" && (ISSUE_STATUSES as readonly string[]).includes(saved.statusFilter))
        ) {
          setStatusFilter(saved.statusFilter);
        }
        if (saved.quickFilter === "active" || saved.quickFilter === "backlog" || saved.quickFilter === "all") {
          setQuickFilter(saved.quickFilter);
        }
      }
    } catch {}
    setFiltersHydrated(true);
  }, []);

  useEffect(() => {
    if (!filtersHydrated) return;
    try {
      localStorage.setItem(FILTERS_KEY, JSON.stringify({ projectFilter, workflowFilter, statusFilter, quickFilter }));
    } catch {}
  }, [projectFilter, workflowFilter, statusFilter, quickFilter, filtersHydrated]);

  // Experimental and off by default (see defaults.ts's issuesEnabled) — a
  // stale bookmark or typed URL must not land on a working page. Gated on
  // settingsLoaded first: redirecting on the pre-fetch default (false) would
  // bounce a user who actually has it enabled, since useSettings starts at
  // its own default before /api/defaults resolves.
  useEffect(() => {
    if (settingsLoaded && !settings.issuesEnabled) router.replace("/");
  }, [settingsLoaded, settings.issuesEnabled, router]);

  const changeView = useCallback((next: IssueView) => {
    setView(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {}
  }, []);

  const changeBoardOrder = useCallback((next: "custom" | "workflow") => {
    setBoardOrder(next);
    try {
      localStorage.setItem(BOARD_ORDER_KEY, next);
    } catch {}
  }, []);

  // A dropped row: the list moves it straight away, the server is asked where
  // it belongs (the rows either side of the drop), and its answer — the status
  // renumbered, which may include issues in another group — is merged in.
  const dropGuard = useRef(createStaleGuard()).current;
  const applyPlacement = useCallback(
    async (placement: IssuePlacement) => {
      const stale = dropGuard.begin();
      const previous = issues;
      const optimistic = placeOptimistically(issues, placement);
      setMoveError(null);
      setIssues(optimistic);
      try {
        const changed = await sendIssuePlacement(placement);
        if (stale()) return;
        setIssues((list) => mergeIssueChanges(list, changed));
      } catch (err) {
        if (stale()) return;
        setIssues(previous);
        setMoveError(err instanceof Error ? err.message : "Failed to move the issue");
      }
    },
    [dropGuard, issues],
  );

  const fetchAll = useCallback(async () => {
    const [issuesRes, projectsRes] = await Promise.all([fetch("/api/issues"), fetch("/api/projects")]);
    // Read both bodies before touching state, so the list cannot paint in the
    // canonical status order while the projects that carry a stored order are
    // still missing.
    const [issuesData, projectsData] = await Promise.all([
      issuesRes.ok ? (issuesRes.json() as Promise<{ issues?: Issue[] }>) : Promise.resolve({ issues: [] }),
      projectsRes.ok ? (projectsRes.json() as Promise<{ projects?: Project[] }>) : Promise.resolve({ projects: [] }),
    ]);
    setIssues(issuesData.issues || []);
    setProjects(projectsData.projects || []);
    setFetching(false);
  }, []);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  const projectNames = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);

  // The board's columns are a single project's statuses; with All Projects it
  // falls back to the built-in lifecycle (selectedProject undefined).
  const selectedProject = useMemo(() => projects.find((p) => p.id === projectFilter), [projects, projectFilter]);

  // Which of the project's workflows the page is narrowed to: undefined for all
  // of them, null for its main one. A remembered choice the project does not
  // have, one of another project or one since removed, is all of them.
  const workflows = useProjectWorkflows(settings.workflowsEnabled);
  const projectWorkflows = useMemo(() => workflows?.get(projectFilter) ?? [], [workflows, projectFilter]);
  const choices = useMemo(() => workflowChoices(projectWorkflows), [projectWorkflows]);
  const picked = choices.length > 1 ? choices.find((choice) => (choice.id ?? MAIN_WORKFLOW) === workflowFilter) : undefined;
  const pickedWorkflow = picked?.id;
  // Until they are here a remembered choice cannot be read, and showing every
  // issue first would be the jump the saved filters are waited for to avoid.
  const awaitingWorkflows = workflowFilter !== "" && workflows === null;
  const loading = fetching || awaitingWorkflows;

  // The status dropdown only renders (and only applies) in the status view —
  // the project view replaces it with the quick filter pills, so its stale
  // value must not silently narrow the project view once the user switches.
  const filtered = useMemo(() => {
    if (awaitingWorkflows) return [];
    const byDropdowns = filterIssues(issues, {
      projectId: projectFilter || undefined,
      workflowId: pickedWorkflow,
      status: view === "status" ? statusFilter || undefined : undefined,
    });
    return filterByQuickFilter(byDropdowns, quickFilter, projects);
  }, [issues, projects, projectFilter, pickedWorkflow, awaitingWorkflows, statusFilter, quickFilter, view]);

  // The board reports an index in the column the user saw. Resolve it against
  // the filtered issues, the same list the column was drawn from; the page's
  // full issues can hold another project's rows at that index.
  const handleBoardDrop = useCallback(
    (key: string, targetStatus: string, targetIndex: number) => {
      const group = sortIssuesByOrder(filtered.filter((issue) => issue.status === targetStatus && issue.key !== key)).map(
        (issue) => issue.key,
      );
      void applyPlacement(placementAt(targetStatus, key, targetIndex, group));
    },
    [applyPlacement, filtered],
  );

  // Workflow order is the picked workflow's own, or the main one's while the
  // board shows them all.
  const workflowForBoard = projectWorkflows.find((w) => w.id === (pickedWorkflow ?? null))?.workflow ?? null;
  const canOrderByWorkflow = !!workflowForBoard && Object.keys(workflowForBoard.statuses).length > 0;

  // Narrowed to one workflow, a status where only the others do something is
  // left out, unless an issue is sitting in it.
  const hiddenStatuses = useMemo(() => {
    if (pickedWorkflow === undefined) return undefined;
    const names = resolveProjectStatuses(selectedProject).map((s) => s.name);
    const kept = new Set([...statusesFor(names, projectWorkflows, pickedWorkflow), ...filtered.map((issue) => issue.status)]);
    return new Set(names.filter((name) => !kept.has(name)));
  }, [pickedWorkflow, selectedProject, projectWorkflows, filtered]);

  // Empty statuses are in the list so a drag can drop into one; the list itself
  // renders them only while a drag is in flight. A selected project supplies
  // its own status set and display order; All Projects keeps the canonical one.
  const statusGroups = useMemo(
    () =>
      groupIssuesByStatus(filtered, {
        includeEmpty: true,
        ...(selectedProject
          ? {
              statuses: resolveProjectStatuses(selectedProject)
                .map((s) => s.name)
                .filter((name) => !hiddenStatuses?.has(name)),
            }
          : {}),
      }),
    [filtered, selectedProject, hiddenStatuses],
  );
  const projectGroups = useMemo(() => groupIssuesByProject(filtered, projects), [filtered, projects]);

  const hasFilters = projectFilter !== "" || (view === "status" && statusFilter !== "");

  // Wait for the saved view and filters too: painting the default filter first
  // and then swapping to the saved one is the same jump this page avoids for
  // status order.
  if (!settingsLoaded || !filtersHydrated || !settings.issuesEnabled) return null;

  return (
    <WorkflowFlowsProvider enabled={settings.workflowsEnabled}>
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto p-4 pb-24 space-y-4">
        <RefreshOnFlow onChange={fetchAll} />
        <div className="flex items-center gap-2 flex-wrap">
          <Segmented
            variant="switch"
            label="Issue view"
            testId="issues-view-switch"
            value={view}
            options={[
              { value: "status", label: "By status" },
              { value: "project", label: "By project" },
              { value: "board", label: "Board" },
            ]}
            onChange={changeView}
          />
          <div className="flex flex-wrap items-center gap-1.5">
            {QUICK_FILTERS.map((f) => (
              <button
                key={f.value}
                type="button"
                onClick={() => setQuickFilter(f.value)}
                aria-pressed={quickFilter === f.value}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                  quickFilter === f.value
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-input bg-background text-muted-foreground hover:text-foreground",
                )}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={projectFilter}
            onChange={(e) => {
              setProjectFilter(e.target.value);
              setWorkflowFilter("");
            }}
            className={SELECT_CLASS}
            data-testid="issues-project-filter"
          >
            <option value="">All Projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {choices.length > 1 && (
            <select
              value={picked ? workflowFilter : ""}
              onChange={(e) => setWorkflowFilter(e.target.value)}
              className={SELECT_CLASS}
              aria-label="Workflow"
              data-testid="issues-workflow-filter"
            >
              <option value="">All Workflows</option>
              {choices.map((choice) => (
                <option key={choice.id ?? MAIN_WORKFLOW} value={choice.id ?? MAIN_WORKFLOW}>
                  {choice.name}
                </option>
              ))}
            </select>
          )}
          {view === "board" && canOrderByWorkflow && (
            <Segmented
              label="Board order"
              testId="board-order-switch"
              value={boardOrder}
              options={[
                { value: "custom", label: "Custom order" },
                { value: "workflow", label: "Workflow order" },
              ]}
              onChange={changeBoardOrder}
            />
          )}
          {view === "status" && (
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as IssueStatus | "")} className={SELECT_CLASS}>
              {ALL_STATUSES.map((s) => (
                <option key={s || "all"} value={s}>
                  {s || "All Statuses"}
                </option>
              ))}
            </select>
          )}
          {hasFilters && (
            <button
              type="button"
              onClick={() => {
                setProjectFilter("");
                setWorkflowFilter("");
                setStatusFilter("");
              }}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              <X className="h-3 w-3" />
              Clear filters
            </button>
          )}
        </div>

        {loading && <p className="text-sm text-muted-foreground">Loading issues...</p>}

        {!loading && issues.length === 0 && (
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <ClipboardList className="h-12 w-12 text-muted-foreground/50 mb-4" />
            <p className="text-sm text-muted-foreground">No issues yet.</p>
            <p className="text-xs text-muted-foreground mt-1">
              {projects.length === 0 ? "Create a project first, in Settings > Projects." : "Create one to start tracking work."}
            </p>
          </div>
        )}

        {!loading && issues.length > 0 && filtered.length === 0 && view !== "board" && (
          <p className="text-sm text-muted-foreground py-8 text-center">No issues match these filters.</p>
        )}

        {moveError && (
          <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive">{moveError}</div>
        )}

        {view === "board" ? (
          <KanbanBoard
            issues={filtered}
            project={selectedProject}
            workflow={workflowForBoard}
            narrowedTo={picked?.name}
            hiddenStatuses={hiddenStatuses}
            order={boardOrder}
            projectNames={projectNames}
            showProject={!projectFilter}
            onIssueClick={(issue) => router.push(`/issues/${encodeURIComponent(issue.key)}`)}
            onDrop={handleBoardDrop}
          />
        ) : view === "status" ? (
          <IssueList
            issues={filtered}
            statusGroups={statusGroups}
            project={selectedProject}
            workflow={picked?.name}
            projectNames={projectNames}
            onIssueClick={(issue) => router.push(`/issues/${encodeURIComponent(issue.key)}`)}
            onDrop={applyPlacement}
          />
        ) : (
          <div className="space-y-4">
            {projectGroups.map((group) => (
              <ProjectGroupCard
                key={group.project.id}
                group={group}
                onIssueClick={(issue) => router.push(`/issues/${encodeURIComponent(issue.key)}`)}
              />
            ))}
          </div>
        )}

        <div className="fixed right-6 bottom-[calc(5.125rem+env(safe-area-inset-bottom))] md:bottom-6">
          <Button size="lg" className="rounded-full shadow-lg" onClick={() => setNewOpen(true)}>
            <Plus className="h-5 w-5 mr-1" />
            New Issue
          </Button>
        </div>

        <NewIssueDialog
          open={newOpen}
          onOpenChange={setNewOpen}
          projects={projects}
          workflows={workflows}
          defaultProjectId={projectFilter}
          defaultWorkflowId={pickedWorkflow ?? ""}
          onCreated={(issue) => {
            setIssues((prev) => [...prev, issue]);
            router.push(`/issues/${encodeURIComponent(issue.key)}`);
          }}
        />
      </div>
    </WorkflowFlowsProvider>
  );
}
