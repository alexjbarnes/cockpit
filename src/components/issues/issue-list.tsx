"use client";

import {
  type CollisionDetection,
  closestCorners,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  PointerSensor,
  pointerWithin,
  useDndContext,
  useDroppable,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ChevronRight, GripVertical, MessageSquarePlus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CopyIssueKey } from "@/components/issues/copy-issue-key";
import { IssueFlowBadge, IssueWorkflowTag, StatusStageTag } from "@/components/issues/issue-flow";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  dropIndex,
  type IssuePlacement,
  type IssueStatusGroup,
  placementAt,
  priorityLabel,
  sortIssuesByOrder,
  statusColor,
} from "@/lib/issue-display";
import { cn } from "@/lib/utils";
import type { Issue, Project } from "@/types";

/**
 * The item under the pointer decides the target. A row is wider than the list
 * beside it, and closestCorners compares every corner of that row, so a chip
 * or row directly under the pointer lost to one further right. In the gaps
 * between droppables, the corners still give the nearest group.
 */
const underPointer: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length > 0 ? hits : closestCorners(args);
};

/**
 * Past the top or bottom of `view`, the part of the list on show, the target is
 * the row half a row in from that edge. The rows scrolled out of sight are laid
 * out there, and one of them would take the drop where it cannot be seen.
 */
function targetOnShow(args: Parameters<CollisionDetection>[0], view: DOMRect | undefined): ReturnType<CollisionDetection> {
  const { pointerCoordinates: pointer, collisionRect: rect } = args;
  if (!view || !pointer || (pointer.y >= view.top && pointer.y <= view.bottom)) return underPointer(args);
  const edge = pointer.y < view.top ? view.top + rect.height / 2 : view.bottom - rect.height / 2;
  const shift = edge - pointer.y;
  return underPointer({
    ...args,
    // Rows only: a status chip is chosen by being on it.
    droppableContainers: args.droppableContainers.filter((container) => container.data.current?.sortable),
    pointerCoordinates: { x: pointer.x, y: edge },
    collisionRect: { ...rect, top: rect.top + shift, bottom: rect.bottom + shift },
  });
}

/**
 * A row held at the top or bottom of the list, or past it, scrolls it, faster
 * the further out it is. It starts about half a row in, so every row that is
 * wholly on show can be aimed at. dnd-kit's own settings start a fifth of the
 * height in, at several times the speed, and moved the rows being aimed at.
 */
const EDGE_SCROLL = { threshold: { x: 0, y: 0.06 }, acceleration: 1.5 };

export function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

interface RowProps {
  issue: Issue;
  projectName?: string;
  onClick: () => void;
  /** The grip. Absent when the list is not draggable (the project view). */
  handle?: React.ReactNode;
  className?: string;
  /** Show a button that copies the issue's key. The session header's modal
   *  asks for it; the Issues page keeps the row as it was. */
  copyable?: boolean;
  /** Show a button that puts the issue's key in the session's message box. */
  onInsert?: (issue: Issue) => void;
}

/** One issue in a list. Also the drag overlay's content, which is why it is
 *  exported: the overlay draws the same row, minus the handle. */
export function IssueRow({ issue, projectName, onClick, handle, className, copyable, onInsert }: RowProps) {
  const priority = priorityLabel(issue.priority);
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
      className={cn(
        "flex items-center gap-3 px-4 py-3 border-b last:border-b-0 hover:bg-accent/50 transition-colors cursor-pointer",
        className,
      )}
    >
      {handle}
      {/* Key and actions share one column, so the title gets the rest of the
        row. On a phone the icons used to sit beside the title and were what
        truncated it. */}
      <div className="flex shrink-0 flex-col items-start gap-0.5">
        <span className="font-mono text-xs text-muted-foreground">{issue.key}</span>
        {(onInsert || copyable) && (
          <div className="flex items-center">
            {onInsert && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onInsert(issue);
                }}
                onKeyDown={(e) => e.stopPropagation()}
                data-testid={`insert-issue-${issue.key}`}
                aria-label="Put issue ID in the message box"
                title="Put issue ID in the message box"
                className="-mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
              </button>
            )}
            {copyable && <CopyIssueKey value={issue.key} />}
          </div>
        )}
      </div>
      <div className="flex-1 min-w-0">
        <div className="truncate text-sm font-medium">{issue.title}</div>
        {/* A workflow's name is as long as it was made, so its row may take a second line. */}
        <div className={cn("flex items-center gap-x-2 gap-y-0.5 mt-0.5 text-xs text-muted-foreground", issue.workflowId && "flex-wrap")}>
          <IssueFlowBadge issueKey={issue.key} />
          <IssueWorkflowTag issue={issue} className="text-xs" />
          {projectName && <span>{projectName}</span>}
          {priority !== "No priority" && <span>{priority}</span>}
          {issue.labels && issue.labels.length > 0 && <span className="truncate">{issue.labels.join(", ")}</span>}
          <span>{timeAgo(issue.updatedAt)}</span>
        </div>
      </div>
    </div>
  );
}

function SortableIssueRow({
  issue,
  projectName,
  onClick,
  copyable,
  onInsert,
}: {
  issue: Issue;
  projectName?: string;
  onClick: () => void;
  copyable?: boolean;
  onInsert?: (issue: Issue) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: issue.id });
  return (
    <div ref={setNodeRef} style={{ transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.4 : 1 }}>
      <IssueRow
        issue={issue}
        projectName={projectName}
        onClick={onClick}
        copyable={copyable}
        onInsert={onInsert}
        handle={
          // A real button so the gesture has something to grab: the row itself is
          // a button too (it opens the issue), and a drag must not be a click.
          <button
            type="button"
            {...attributes}
            {...listeners}
            onClick={(e) => e.stopPropagation()}
            title="Drag to reorder"
            aria-label="Drag to reorder"
            className="-ml-2 shrink-0 cursor-grab touch-none rounded p-1 text-muted-foreground hover:bg-accent active:cursor-grabbing"
          >
            <GripVertical className="h-3.5 w-3.5" />
          </button>
        }
      />
    </div>
  );
}

/** A status heading plus the card its rows live in. While a drag is in flight
 *  it is also a drop target, and the group body is a drop target even with no
 *  rows in it, so an issue can be moved into a status that has none. */
function StatusGroup({
  group,
  project,
  workflow,
  projectNames,
  onIssueClick,
  dragging,
  copyable,
  onInsert,
  collapsible,
  collapsedGroups,
  onToggleGroup,
}: {
  group: IssueStatusGroup;
  project?: Project;
  workflow?: string;
  projectNames: Map<string, string>;
  onIssueClick: (issue: Issue) => void;
  dragging: boolean;
  copyable?: boolean;
  onInsert?: (issue: Issue) => void;
  collapsible?: boolean;
  collapsedGroups?: ReadonlySet<string>;
  onToggleGroup?: (status: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: group.status, data: { status: group.status } });
  if (group.issues.length === 0) return null;
  const closed = !!collapsible && !!collapsedGroups?.has(group.status);

  const heading = (
    <>
      <span className={cn("h-2.5 w-2.5 shrink-0 rounded-full", statusColor(group.status, project))} />
      <h2 className="text-sm font-semibold">{group.status}</h2>
      <Badge variant="secondary">{group.issues.length}</Badge>
      <StatusStageTag status={group.status} projectId={project?.id} workflow={workflow} />
    </>
  );

  return (
    <div data-testid={`issue-group-${group.status}`}>
      {collapsible ? (
        <button
          type="button"
          onClick={() => onToggleGroup?.(group.status)}
          aria-expanded={!closed}
          data-testid={`issue-status-toggle-${group.status}`}
          className="mb-1.5 flex w-full items-center gap-2 rounded px-1 py-0.5 text-left hover:bg-accent/40"
        >
          <ChevronRight className={cn("h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform", !closed && "rotate-90")} />
          {heading}
        </button>
      ) : (
        <div className="flex items-center gap-2 mb-1.5 px-1">{heading}</div>
      )}
      {!closed && (
        <Card className={cn("py-0 overflow-hidden", dragging && "border-dashed", dragging && isOver && "ring-1 ring-primary")}>
          <CardContent ref={setNodeRef} className="p-0">
            {/* The id is the status: dnd-kit reports it as the hovered item's
              containerId, which is how a drop knows which status it landed in. */}
            <SortableContext id={group.status} items={group.issues.map((issue) => issue.id)} strategy={verticalListSortingStrategy}>
              {group.issues.map((issue) => (
                <SortableIssueRow
                  key={issue.id}
                  issue={issue}
                  projectName={projectNames.get(issue.projectId)}
                  onClick={() => onIssueClick(issue)}
                  copyable={copyable}
                  onInsert={onInsert}
                />
              ))}
            </SortableContext>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

/** One empty status a dragged row can be dropped into. */
function EmptyStatusTarget({ status, project }: { status: string; project?: Project }) {
  const { setNodeRef, isOver } = useDroppable({ id: status, data: { status } });
  return (
    <div
      ref={setNodeRef}
      data-testid={`issue-empty-target-${status}`}
      className={cn("inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs", isOver && "border-primary bg-accent")}
    >
      <span className={cn("h-2 w-2 shrink-0 rounded-full", statusColor(status, project))} />
      {status}
    </div>
  );
}

/**
 * Empty statuses while a row is dragged, as one compact block after the last
 * group. Inserting each as a full group moved every row below it by the height
 * of all the empty groups, so a row aimed at the group it could see landed
 * somewhere else entirely. Adding it at the end changes no existing row's
 * position, and it costs one short row instead of a screenful.
 */
function EmptyStatusTargets({ statuses, project }: { statuses: string[]; project?: Project }) {
  if (statuses.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-dashed px-2.5 py-2" data-testid="issue-empty-targets">
      <span className="mr-0.5 text-xs text-muted-foreground">Move to</span>
      {statuses.map((status) => (
        <EmptyStatusTarget key={status} status={status} project={project} />
      ))}
    </div>
  );
}

/**
 * The empty targets mount with the drag, so their rectangles are not in the
 * set dnd-kit measured when it started. Measure them once they are in the DOM;
 * without this the pointers over them are never recognised and a drop there
 * does nothing.
 */
function MeasureEmptyTargets({ ids, active }: { ids: string[]; active: boolean }) {
  const { measureDroppableContainers } = useDndContext();
  useEffect(() => {
    if (active && ids.length > 0) measureDroppableContainers(ids);
  }, [active, ids, measureDroppableContainers]);
  return null;
}

export interface IssueListProps {
  /** Every issue the list is allowed to show, any status. */
  issues: Issue[];
  /** Statuses to render, in order. Empty ones are not groups: while a row is
   *  dragged they appear as drop targets in a bar of their own. */
  statusGroups: IssueStatusGroup[];
  project?: Project;
  /** The name of the one workflow the list is narrowed to. */
  workflow?: string;
  projectNames: Map<string, string>;
  onIssueClick: (issue: Issue) => void;
  /** The neighbours the user saw around the drop. Resolved here, from the
   *  issues this list was given, so a filtered view cannot be read against the
   *  unfiltered list by the caller. */
  onDrop: (placement: IssuePlacement) => void;
  /** Shown while the server is being told; the row is dragged either way. */
  className?: string;
  /** Give every row a button that copies its key. */
  copyable?: boolean;
  /** Give every row a button that puts its key in the session's message box. */
  onInsert?: (issue: Issue) => void;
  /** Make each status heading fold its rows away. The session's list keeps
   *  which ones are closed; the Issues page leaves this off. */
  collapsible?: boolean;
  collapsedGroups?: ReadonlySet<string>;
  onToggleGroup?: (status: string) => void;
}

/**
 * The status-grouped list of issues, draggable: reorder inside a group, or drop
 * a row into another group to change its status. Shared by the Issues page and
 * the session header's modal so the two cannot drift.
 */
export function IssueList({
  issues,
  statusGroups,
  project,
  workflow,
  projectNames,
  onIssueClick,
  onDrop,
  className,
  copyable,
  onInsert,
  collapsible,
  collapsedGroups,
  onToggleGroup,
}: IssueListProps) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { delay: 150, tolerance: 5 } }));
  // The caller's container, with nothing between, is what scrolls the list.
  const collisionDetection = useCallback<CollisionDetection>(
    (args) => targetOnShow(args, rootRef.current?.parentElement?.getBoundingClientRect()),
    [],
  );
  const byId = useMemo(() => new Map(issues.map((issue) => [issue.id, issue])), [issues]);
  const emptyStatuses = useMemo(
    () => statusGroups.filter((group) => group.issues.length === 0).map((group) => group.status),
    [statusGroups],
  );

  // Some browsers (notably Safari) do not scroll an overflow container from
  // the wheel while a pointer drag is active, which strands a row near the
  // edge of a long list. Scroll the list ourselves during the drag.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!draggingRef.current) return;
      const scroller = el.parentElement;
      if (!scroller || scroller.scrollHeight <= scroller.clientHeight) return;
      scroller.scrollTop += event.deltaY;
      event.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const endDrag = useCallback(
    (event: DragEndEvent) => {
      setDraggingId(null);
      const { active, over } = event;
      if (!over) return;

      // `over` is a row while hovering one, and a status name while hovering a
      // group's empty body — the container id is what a drop means either way.
      const overData = over.data.current as { sortable?: { containerId?: string }; status?: string } | undefined;
      const targetStatus = overData?.sortable?.containerId ?? overData?.status;
      if (!targetStatus) return;

      const activeIssue = byId.get(String(active.id));
      if (!activeIssue) return;
      // Dropped on itself: the row never left its slot.
      if (String(over.id) === String(active.id)) return;

      // The index is the hovered row's place in its group as shown, taken with
      // the moved row still in it — see dropIndex. Reading it off the shortened
      // group made every downward drag land a row short.
      const group = sortIssuesByOrder(issues.filter((issue) => issue.status === targetStatus && issue.id !== activeIssue.id));
      const overIndex = dropIndex(issues, targetStatus, String(over.id));
      const targetIndex = overIndex ?? group.length;

      // Read the neighbours off this list's own issues. The caller's state can
      // hold issues from other projects the filter hid, and the same index in
      // that longer group names a different pair of neighbours.
      onDrop(
        placementAt(
          targetStatus,
          activeIssue.key,
          targetIndex,
          group.map((issue) => issue.key),
        ),
      );
    },
    [byId, issues, onDrop],
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      autoScroll={EDGE_SCROLL}
      onDragStart={(event: DragStartEvent) => {
        draggingRef.current = true;
        setDraggingId(String(event.active.id));
      }}
      onDragEnd={(event) => {
        draggingRef.current = false;
        endDrag(event);
      }}
      onDragCancel={() => {
        draggingRef.current = false;
        setDraggingId(null);
      }}
    >
      <div ref={rootRef} className={cn("space-y-4", className)} data-testid="issue-list">
        {statusGroups
          // An empty StatusGroup would still register its useDroppable under
          // the status name with no node behind it, shadowing the matching
          // empty-target chip that exists to receive that drop.
          .filter((group) => group.issues.length > 0)
          .map((group) => (
            <StatusGroup
              key={group.status}
              group={group}
              project={project}
              workflow={workflow}
              projectNames={projectNames}
              onIssueClick={onIssueClick}
              dragging={draggingId !== null}
              copyable={copyable}
              onInsert={onInsert}
              collapsible={collapsible}
              collapsedGroups={collapsedGroups}
              onToggleGroup={onToggleGroup}
            />
          ))}
        {draggingId !== null && <EmptyStatusTargets statuses={emptyStatuses} project={project} />}
      </div>
      <MeasureEmptyTargets ids={emptyStatuses} active={draggingId !== null} />
      {/* No drop animation: dnd-kit aims the overlay at the slot its own
        sorted preview computed, which can be the neighbouring row while the
        placement resolved here (and the list that settles) is the one under
        the pointer. The overlay used to fly to that neighbouring slot and
        snap to the real one. */}
      <DragOverlay dropAnimation={null}>
        {draggingId && byId.get(draggingId) ? (
          <div className="rounded-md border bg-card shadow-lg">
            <IssueRow
              issue={byId.get(draggingId) as Issue}
              projectName={projectNames.get((byId.get(draggingId) as Issue).projectId)}
              onClick={() => {}}
            />
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}

/** Chevron + label + count, shared by the page's project and label groups. */
export function GroupHeader({
  open,
  onToggle,
  label,
  count,
  dot,
  className,
  labelClassName,
}: {
  open: boolean;
  onToggle: () => void;
  label: string;
  count: number;
  dot?: React.ReactNode;
  className?: string;
  labelClassName?: string;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className={cn("flex w-full items-center gap-2 py-3 pr-4 text-left hover:bg-accent/50 transition-colors min-w-0", className)}
    >
      <ChevronRight className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
      {dot}
      <span className={cn("flex-1 min-w-0 truncate text-sm", labelClassName)}>{label}</span>
      <Badge variant="secondary">{count}</Badge>
    </button>
  );
}
