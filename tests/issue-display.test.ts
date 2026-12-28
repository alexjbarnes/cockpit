import { describe, expect, it } from "vitest";
import {
  actorHref,
  actorLabel,
  boardColumns,
  commentsNewestFirst,
  describeActivity,
  describeActivityAction,
  dropIndex,
  effectiveOrders,
  filterByQuickFilter,
  filterIssues,
  groupIssuesByProject,
  groupIssuesByStatus,
  ISSUE_STATUSES,
  issueReturnPath,
  LABEL_COLORS,
  labelColor,
  NO_LABEL_GROUP,
  ORDER_STEP,
  placementAt,
  placeOptimistically,
  priorityLabel,
  projectForCwd,
  resolveProjectStatuses,
  STATUS_COLORS,
  sortIssuesByOrder,
  statusColor,
} from "@/lib/issue-display";
import type { Issue, IssueActivity, IssueActor, IssueComment, Project } from "@/types";

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: overrides.id ?? "issue-1",
    key: overrides.key ?? "CK-1",
    projectId: overrides.projectId ?? "proj-1",
    title: overrides.title ?? "Title",
    description: overrides.description ?? "",
    status: overrides.status ?? "Backlog",
    priority: overrides.priority,
    order: overrides.order,
    labels: overrides.labels,
    ...(overrides.workflowId ? { workflowId: overrides.workflowId } : {}),
    createdAt: overrides.createdAt ?? 1,
    updatedAt: overrides.updatedAt ?? 1,
    comments: overrides.comments ?? [],
    attachments: overrides.attachments ?? [],
    activity: overrides.activity ?? [],
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: overrides.id ?? "proj-1",
    name: overrides.name ?? "Project",
    prefix: overrides.prefix ?? "PRJ",
    description: overrides.description,
    repoPath: overrides.repoPath,
    archived: overrides.archived,
    createdAt: overrides.createdAt ?? 1,
    updatedAt: overrides.updatedAt ?? 1,
    nextNumber: overrides.nextNumber ?? 1,
    disabledStatuses: overrides.disabledStatuses,
    customStatuses: overrides.customStatuses,
    statusOrder: overrides.statusOrder,
  };
}

describe("commentsNewestFirst", () => {
  const comment = (id: string, body: string, createdAt: number): IssueComment => ({
    id,
    body,
    author: { kind: "user" },
    createdAt,
  });

  it("puts the last appended comment first and leaves the stored order alone", () => {
    const comments = [comment("1", "oldest", 1), comment("2", "middle", 2), comment("3", "newest", 3)];

    expect(commentsNewestFirst(comments).map((c) => c.body)).toEqual(["newest", "middle", "oldest"]);
    expect(comments.map((c) => c.body)).toEqual(["oldest", "middle", "newest"]);
  });

  it("keeps append order for comments written in the same millisecond", () => {
    const comments = [comment("a", "first", 5), comment("b", "second", 5)];

    expect(commentsNewestFirst(comments).map((c) => c.body)).toEqual(["second", "first"]);
  });

  it("handles an issue with no comments", () => {
    expect(commentsNewestFirst([])).toEqual([]);
  });
});

describe("filterIssues", () => {
  const issues = [
    makeIssue({ id: "a", projectId: "p1", status: "Backlog" }),
    makeIssue({ id: "b", projectId: "p1", status: "Done" }),
    makeIssue({ id: "c", projectId: "p2", status: "Backlog" }),
  ];

  it("returns every issue when the filter is empty", () => {
    expect(filterIssues(issues, {})).toEqual(issues);
  });

  it("narrows by projectId", () => {
    const result = filterIssues(issues, { projectId: "p1" });
    expect(result.map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("excludes issues from other projects", () => {
    const result = filterIssues(issues, { projectId: "p2" });
    expect(result.map((i) => i.id)).toEqual(["c"]);
  });

  it("narrows by status", () => {
    const result = filterIssues(issues, { status: "Done" });
    expect(result.map((i) => i.id)).toEqual(["b"]);
  });

  it("excludes issues with a different status", () => {
    const result = filterIssues(issues, { status: "Cancelled" });
    expect(result).toEqual([]);
  });

  it("narrows by workflow, null being the main one", () => {
    const given = [...issues, makeIssue({ id: "d", projectId: "p1", workflowId: "w2" })];
    expect(filterIssues(given, { projectId: "p1", workflowId: "w2" }).map((i) => i.id)).toEqual(["d"]);
    expect(filterIssues(given, { projectId: "p1", workflowId: null }).map((i) => i.id)).toEqual(["a", "b"]);
    expect(filterIssues(given, { projectId: "p1", workflowId: undefined })).toHaveLength(3);
  });

  it("combines projectId and status filters", () => {
    const result = filterIssues(issues, { projectId: "p1", status: "Backlog" });
    expect(result.map((i) => i.id)).toEqual(["a"]);
  });
});

describe("groupIssuesByStatus", () => {
  it("returns an empty array for no issues", () => {
    expect(groupIssuesByStatus([])).toEqual([]);
  });

  it("groups multiple issues sharing a status together", () => {
    const issues = [makeIssue({ id: "a", status: "Backlog" }), makeIssue({ id: "b", status: "Backlog" })];
    const groups = groupIssuesByStatus(issues);
    expect(groups).toHaveLength(1);
    expect(groups[0].status).toBe("Backlog");
    expect(groups[0].issues.map((i) => i.id)).toEqual(["a", "b"]);
  });

  it("orders groups by the canonical lifecycle order, not insertion order", () => {
    const issues = [makeIssue({ id: "done", status: "Done" }), makeIssue({ id: "backlog", status: "Backlog" })];
    const groups = groupIssuesByStatus(issues);
    expect(groups.map((g) => g.status)).toEqual(["Backlog", "Done"]);
  });

  it("drops statuses with zero issues", () => {
    const issues = [makeIssue({ status: "Accepted" })];
    const groups = groupIssuesByStatus(issues);
    expect(groups).toHaveLength(1);
    expect(groups[0].status).toBe("Accepted");
  });

  it("can produce every canonical status when every status has an issue", () => {
    const issues = ISSUE_STATUSES.map((status, i) => makeIssue({ id: String(i), status }));
    const groups = groupIssuesByStatus(issues);
    expect(groups.map((g) => g.status)).toEqual([...ISSUE_STATUSES]);
  });
});

describe("filterByQuickFilter", () => {
  const issues = [
    makeIssue({ id: "a", status: "Backlog" }),
    makeIssue({ id: "b", status: "Refining" }),
    makeIssue({ id: "c", status: "Accepted" }),
    makeIssue({ id: "d", status: "Done" }),
    makeIssue({ id: "e", status: "Cancelled" }),
  ];

  it("all returns every issue unchanged", () => {
    expect(filterByQuickFilter(issues, "all")).toEqual(issues);
  });

  it("backlog keeps only Backlog-status issues", () => {
    expect(filterByQuickFilter(issues, "backlog").map((i) => i.id)).toEqual(["a"]);
  });

  it("active keeps started/unstarted work, excluding Backlog, Done, and Cancelled", () => {
    expect(filterByQuickFilter(issues, "active").map((i) => i.id)).toEqual(["b", "c"]);
  });

  it("a custom status tagged not active files with the backlog", () => {
    const project = { id: "p1", customStatuses: [{ name: "Future", active: false }, { name: "Blocked" }] } as unknown as Project;
    const withCustom = [
      ...issues,
      makeIssue({ id: "f", status: "Future", projectId: "p1" }),
      makeIssue({ id: "g", status: "Blocked", projectId: "p1" }),
    ];
    expect(filterByQuickFilter(withCustom, "active", [project]).map((i) => i.id)).toEqual(["b", "c", "g"]);
    expect(filterByQuickFilter(withCustom, "backlog", [project]).map((i) => i.id)).toEqual(["a", "f"]);
  });

  it("decides by the issue's own project", () => {
    const one = { id: "p1", customStatuses: [{ name: "Future", active: false }] } as unknown as Project;
    const two = { id: "p2", customStatuses: [{ name: "Future" }] } as unknown as Project;
    const mixed = [makeIssue({ id: "x", status: "Future", projectId: "p1" }), makeIssue({ id: "y", status: "Future", projectId: "p2" })];
    expect(filterByQuickFilter(mixed, "active", [one, two]).map((i) => i.id)).toEqual(["y"]);
  });
});

describe("groupIssuesByProject", () => {
  it("returns an empty array for no issues", () => {
    expect(groupIssuesByProject([], [makeProject()])).toEqual([]);
  });

  it("excludes projects with zero matching issues", () => {
    const projects = [makeProject({ id: "p1", name: "Alpha" }), makeProject({ id: "p2", name: "Beta" })];
    const issues = [makeIssue({ id: "a", projectId: "p1" })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups.map((g) => g.project.id)).toEqual(["p1"]);
  });

  it("orders project groups by name, not id or insertion order", () => {
    const projects = [makeProject({ id: "p1", name: "Zeta" }), makeProject({ id: "p2", name: "Alpha" })];
    const issues = [makeIssue({ id: "a", projectId: "p1" }), makeIssue({ id: "b", projectId: "p2" })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups.map((g) => g.project.name)).toEqual(["Alpha", "Zeta"]);
  });

  it("drops issues whose projectId matches no known project", () => {
    const projects = [makeProject({ id: "p1", name: "Alpha" })];
    const issues = [makeIssue({ id: "a", projectId: "p1" }), makeIssue({ id: "b", projectId: "ghost" })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups).toHaveLength(1);
    expect(groups[0].issues.map((i) => i.id)).toEqual(["a"]);
  });

  it("carries the project's full issue count alongside its label sub-groups", () => {
    const projects = [makeProject({ id: "p1" })];
    const issues = [makeIssue({ id: "a", projectId: "p1" }), makeIssue({ id: "b", projectId: "p1" })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups[0].issues).toHaveLength(2);
  });

  it("groups an issue under its first label", () => {
    const projects = [makeProject({ id: "p1" })];
    const issues = [makeIssue({ id: "a", projectId: "p1", labels: ["Bug", "UI"] })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups[0].labelGroups.map((g) => g.label)).toEqual(["Bug"]);
  });

  it("never lists a multi-label issue under more than one label", () => {
    const projects = [makeProject({ id: "p1" })];
    const issues = [makeIssue({ id: "a", projectId: "p1", labels: ["Bug", "UI"] })];
    const groups = groupIssuesByProject(issues, projects);
    const allIds = groups[0].labelGroups.flatMap((g) => g.issues.map((i) => i.id));
    expect(allIds).toEqual(["a"]);
  });

  it("skips ALE-<number> import labels when choosing the grouping label", () => {
    const projects = [makeProject({ id: "p1" })];
    const issues = [makeIssue({ id: "a", projectId: "p1", labels: ["ALE-609", "Bug"] })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups[0].labelGroups.map((g) => g.label)).toEqual(["Bug"]);
  });

  it("buckets an issue with only an ALE-<number> label under No label, not the import id", () => {
    const projects = [makeProject({ id: "p1" })];
    const issues = [makeIssue({ id: "a", projectId: "p1", labels: ["ALE-609"] })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups[0].labelGroups.map((g) => g.label)).toEqual([NO_LABEL_GROUP]);
  });

  it("buckets an issue with no labels at all under No label", () => {
    const projects = [makeProject({ id: "p1" })];
    const issues = [makeIssue({ id: "a", projectId: "p1", labels: undefined })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups[0].labelGroups.map((g) => g.label)).toEqual([NO_LABEL_GROUP]);
  });

  it("sorts No label after a real label when the real label is encountered first", () => {
    const projects = [makeProject({ id: "p1" })];
    const issues = [makeIssue({ id: "a", projectId: "p1", labels: ["Bug"] }), makeIssue({ id: "b", projectId: "p1", labels: [] })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups[0].labelGroups.map((g) => g.label)).toEqual(["Bug", NO_LABEL_GROUP]);
  });

  it("sorts No label after a real label when No label is encountered first", () => {
    const projects = [makeProject({ id: "p1" })];
    const issues = [makeIssue({ id: "a", projectId: "p1", labels: [] }), makeIssue({ id: "b", projectId: "p1", labels: ["Bug"] })];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups[0].labelGroups.map((g) => g.label)).toEqual(["Bug", NO_LABEL_GROUP]);
  });

  it("orders label groups by count descending, then name ascending, with No label always last", () => {
    const projects = [makeProject({ id: "p1" })];
    const issues = [
      makeIssue({ id: "a", projectId: "p1", labels: ["Zeta"] }),
      makeIssue({ id: "b", projectId: "p1", labels: ["Bug"] }),
      makeIssue({ id: "c", projectId: "p1", labels: ["Bug"] }),
      makeIssue({ id: "d", projectId: "p1", labels: [] }),
      makeIssue({ id: "e", projectId: "p1", labels: ["Alpha"] }),
      makeIssue({ id: "f", projectId: "p1", labels: ["Alpha"] }),
    ];
    const groups = groupIssuesByProject(issues, projects);
    expect(groups[0].labelGroups.map((g) => g.label)).toEqual(["Alpha", "Bug", "Zeta", NO_LABEL_GROUP]);
    expect(groups[0].labelGroups.map((g) => g.issues.length)).toEqual([2, 2, 1, 1]);
  });
});

describe("labelColor", () => {
  it("is deterministic for the same label", () => {
    expect(labelColor("Bug")).toBe(labelColor("Bug"));
  });

  it("always returns a colour from the fixed palette, including for an empty label", () => {
    expect(LABEL_COLORS).toContain(labelColor("Bug"));
    expect(LABEL_COLORS).toContain(labelColor(""));
  });

  it("varies across different labels", () => {
    const colors = new Set(["Bug", "UI", "Backend", "Docs", "Chore"].map(labelColor));
    expect(colors.size).toBeGreaterThan(1);
  });
});

describe("priorityLabel", () => {
  it("reads undefined as No priority", () => {
    expect(priorityLabel(undefined)).toBe("No priority");
  });

  it("reads 0 as No priority", () => {
    expect(priorityLabel(0)).toBe("No priority");
  });

  it("reads 1 as Urgent", () => {
    expect(priorityLabel(1)).toBe("Urgent");
  });

  it("reads 2 as High", () => {
    expect(priorityLabel(2)).toBe("High");
  });

  it("reads 3 as Medium", () => {
    expect(priorityLabel(3)).toBe("Medium");
  });

  it("reads 4 as Low", () => {
    expect(priorityLabel(4)).toBe("Low");
  });
});

describe("actorLabel", () => {
  it("labels the assistant", () => {
    expect(actorLabel({ kind: "assistant" })).toBe("Cockpit Assistant");
  });

  it("labels a job by its jobName", () => {
    expect(actorLabel({ kind: "job", jobId: "j1", jobName: "Nightly build", runId: "r1" })).toBe("Nightly build");
  });

  it("labels a session generically, never by its auto-generated name", () => {
    expect(actorLabel({ kind: "session", sessionId: "s1", sessionName: "My session" })).toBe("Session");
  });

  it("labels a UI user as You", () => {
    expect(actorLabel({ kind: "user" })).toBe("You");
  });

  it("falls back to Unknown for an actor kind outside the known union (defensive: forward-compat / corrupted data)", () => {
    const bogus = { kind: "future-kind" } as unknown as IssueActor;
    expect(actorLabel(bogus)).toBe("Unknown");
  });
});

describe("describeActivity", () => {
  const user: IssueActor = { kind: "user" };

  it("describes creation", () => {
    const entry: IssueActivity = { id: "1", createdAt: 1, actor: user, kind: "created" };
    expect(describeActivity(entry)).toBe("You created this issue");
  });

  it("describes a comment", () => {
    const entry: IssueActivity = { id: "1", createdAt: 1, actor: user, kind: "commented" };
    expect(describeActivity(entry)).toBe("You commented");
  });

  it("describes an attachment", () => {
    const entry: IssueActivity = { id: "1", createdAt: 1, actor: user, kind: "attachment_added" };
    expect(describeActivity(entry)).toBe("You added an attachment");
  });

  it("describes asking and answering questions", () => {
    const asked: IssueActivity = { id: "1", createdAt: 1, actor: { kind: "assistant" }, kind: "questions_asked" };
    const answered: IssueActivity = { id: "2", createdAt: 1, actor: user, kind: "questions_answered" };
    expect(describeActivity(asked)).toBe("Cockpit Assistant asked questions");
    expect(describeActivity(answered)).toBe("You answered the questions");
  });

  it("describes a status change with from/to", () => {
    const entry: IssueActivity = {
      id: "1",
      createdAt: 1,
      actor: user,
      kind: "field_changed",
      field: "status",
      from: "Backlog",
      to: "Refining",
    };
    expect(describeActivity(entry)).toBe("You changed status from Backlog to Refining");
  });

  it("describes a priority change using priority labels, not raw numbers", () => {
    const entry: IssueActivity = {
      id: "1",
      createdAt: 1,
      actor: user,
      kind: "field_changed",
      field: "priority",
      from: undefined,
      to: 1,
    };
    expect(describeActivity(entry)).toBe("You changed priority from No priority to Urgent");
  });

  it("names the field for a title change", () => {
    const entry: IssueActivity = { id: "1", createdAt: 1, actor: user, kind: "field_changed", field: "title" };
    expect(describeActivity(entry)).toBe("You changed the title");
  });

  it("names the field for a description change", () => {
    const entry: IssueActivity = { id: "1", createdAt: 1, actor: user, kind: "field_changed", field: "description" };
    expect(describeActivity(entry)).toBe("You changed the description");
  });

  it("names the field for a labels change", () => {
    const entry: IssueActivity = { id: "1", createdAt: 1, actor: user, kind: "field_changed", field: "labels" };
    expect(describeActivity(entry)).toBe("You changed the labels");
  });

  it("falls back to 'issue' when field_changed carries no field (defensive: malformed/legacy data)", () => {
    const entry: IssueActivity = { id: "1", createdAt: 1, actor: user, kind: "field_changed", field: undefined };
    expect(describeActivity(entry)).toBe("You changed the issue");
  });

  it("falls back to a generic line for a kind outside the known union (defensive: forward-compat / corrupted data)", () => {
    const entry = { id: "1", createdAt: 1, actor: user, kind: "future-kind" } as unknown as IssueActivity;
    expect(describeActivity(entry)).toBe("You updated this issue");
  });
});

describe("actorLabel", () => {
  const longName =
    "Perfect looks good now. Next sometimes when I go to an article I've never opened before it will be already scrolled half";

  it("labels every session actor generically — the session name is a prompt fragment, the link disambiguates", () => {
    expect(actorLabel({ kind: "session", sessionId: "s1", sessionName: longName })).toBe("Session");
    expect(actorLabel({ kind: "session", sessionId: "s1", sessionName: "Fix login bug" })).toBe("Session");
  });

  it("keeps a short job name untouched", () => {
    expect(actorLabel({ kind: "job", jobId: "j1", jobName: "Nightly roundup", runId: "r1" })).toBe("Nightly roundup");
  });

  it("truncates a long job name and collapses its whitespace", () => {
    const label = actorLabel({ kind: "job", jobId: "j1", jobName: longName, runId: "r1" });
    expect(label.endsWith("…")).toBe(true);
    expect(label.length).toBeLessThanOrEqual(60);
    expect(actorLabel({ kind: "job", jobId: "j1", jobName: "line one\n\nline   two", runId: "r1" })).toBe("line one line two");
  });

  it("flows through describeActivity so the sentence stays readable", () => {
    const line = describeActivity({
      id: "1",
      createdAt: 1,
      actor: { kind: "session", sessionId: "s1", sessionName: longName },
      kind: "commented",
    });
    expect(line).toBe("Session commented");
  });
});

describe("actorHref", () => {
  it("links a session actor to its transcript in history view", () => {
    expect(actorHref({ kind: "session", sessionId: "abc-123", sessionName: "n" })).toBe("/sessions/abc-123?historyView=true");
  });

  it("links a job actor to its job page", () => {
    expect(actorHref({ kind: "job", jobId: "j-9", jobName: "n", runId: "r" })).toBe("/jobs/j-9");
  });

  it("gives user and assistant actors no link", () => {
    expect(actorHref({ kind: "user" })).toBeUndefined();
    expect(actorHref({ kind: "assistant" })).toBeUndefined();
  });
});

describe("describeActivityAction", () => {
  it("is describeActivity minus the actor, for every kind", () => {
    const actor = { kind: "user" as const };
    const entries = [
      { id: "1", createdAt: 1, actor, kind: "created" as const },
      { id: "2", createdAt: 1, actor, kind: "commented" as const },
      { id: "3", createdAt: 1, actor, kind: "attachment_added" as const },
      { id: "4", createdAt: 1, actor, kind: "field_changed" as const, field: "status" as const, from: "Backlog", to: "Refining" },
      { id: "5", createdAt: 1, actor, kind: "field_changed" as const, field: "priority" as const, from: 0, to: 2 },
      { id: "6", createdAt: 1, actor, kind: "field_changed" as const, field: "labels" as const },
      { id: "7", createdAt: 1, actor, kind: "field_changed" as const, field: "workflow" as const, from: "Main", to: "Investigation" },
    ];
    for (const e of entries) {
      expect(describeActivity(e)).toBe(`You ${describeActivityAction(e)}`);
    }
    expect(describeActivityAction(entries[6])).toBe("changed workflow from Main to Investigation");
  });
});

describe("resolveProjectStatuses", () => {
  it("with no project, returns the full built-in lifecycle in order, all built-in", () => {
    const resolved = resolveProjectStatuses();
    expect(resolved.map((s) => s.name)).toEqual([...ISSUE_STATUSES]);
    expect(resolved.every((s) => s.builtin)).toBe(true);
  });

  it("drops disabled built-ins and appends customs in order after the built-ins", () => {
    const project = makeProject({
      disabledStatuses: ["Refining", "Plan Review"],
      customStatuses: [{ name: "Blocked" }, { name: "Waiting" }],
    });
    const names = resolveProjectStatuses(project).map((s) => s.name);
    expect(names).not.toContain("Refining");
    expect(names).not.toContain("Plan Review");
    // customs come after every built-in
    expect(names.slice(-2)).toEqual(["Blocked", "Waiting"]);
    const custom = resolveProjectStatuses(project)
      .filter((s) => !s.builtin)
      .map((s) => s.name);
    expect(custom).toEqual(["Blocked", "Waiting"]);
  });

  it("puts the statuses named by statusOrder first, then the rest in default order", () => {
    const project = makeProject({
      statusOrder: ["Accepted", "Backlog"],
      customStatuses: [{ name: "Blocked" }],
    });
    const names = resolveProjectStatuses(project).map((s) => s.name);
    expect(names.slice(0, 2)).toEqual(["Accepted", "Backlog"]);
    expect(names.slice(2, -1)).toEqual(ISSUE_STATUSES.filter((s) => s !== "Accepted" && s !== "Backlog"));
    // an unnamed custom status still comes after every built-in
    expect(names[names.length - 1]).toBe("Blocked");
  });

  it("can place a custom status in the stored order too", () => {
    const project = makeProject({ customStatuses: [{ name: "Blocked" }], statusOrder: ["Blocked", "Backlog"] });
    expect(
      resolveProjectStatuses(project)
        .slice(0, 2)
        .map((s) => s.name),
    ).toEqual(["Blocked", "Backlog"]);
  });

  it("ignores an order entry for a disabled status", () => {
    const project = makeProject({ disabledStatuses: ["Backlog"], statusOrder: ["Backlog", "Accepted"] });
    const names = resolveProjectStatuses(project).map((s) => s.name);
    expect(names[0]).toBe("Accepted");
    expect(names).not.toContain("Backlog");
  });
});

describe("statusColor", () => {
  it("uses the built-in palette for a built-in status", () => {
    expect(statusColor("Backlog")).toBe(STATUS_COLORS.Backlog);
  });
  it("prefers a custom status's stored colour, else a stable hashed fallback", () => {
    const project = makeProject({ customStatuses: [{ name: "Blocked", color: "bg-red-500" }, { name: "Waiting" }] });
    expect(statusColor("Blocked", project)).toBe("bg-red-500");
    // no stored colour -> deterministic, and non-empty
    expect(statusColor("Waiting", project)).toBe(statusColor("Waiting", project));
    expect(statusColor("Waiting", project)).toMatch(/^bg-/);
  });
});

describe("boardColumns", () => {
  it("is the project's resolved statuses plus any status that still has issues", () => {
    const project = makeProject({ disabledStatuses: ["Backlog"], customStatuses: [{ name: "Blocked" }] });
    // an issue is stranded in the disabled Backlog column
    const issues = [makeIssue({ status: "Backlog" }), makeIssue({ id: "b", status: "Done" })];
    const names = boardColumns(issues, project).map((c) => c.name);
    // Backlog is disabled but still present because it holds an issue
    expect(names).toContain("Backlog");
    expect(names).toContain("Blocked");
    expect(names).toContain("Done");
  });
});

describe("groupIssuesByStatus with a custom status", () => {
  it("lists built-in groups first, then custom-status groups", () => {
    const groups = groupIssuesByStatus([makeIssue({ id: "a", status: "Blocked" }), makeIssue({ id: "b", status: "Backlog" })]);
    expect(groups.map((g) => g.status)).toEqual(["Backlog", "Blocked"]);
  });
});

describe("sortIssuesByOrder", () => {
  it("puts numbered issues first, in their order", () => {
    const issues = [
      makeIssue({ id: "a", key: "A-1" }),
      makeIssue({ id: "b", key: "A-2", order: 2000 }),
      makeIssue({ id: "c", key: "A-3", order: 1000 }),
    ];

    expect(sortIssuesByOrder(issues).map((i) => i.key)).toEqual(["A-3", "A-2", "A-1"]);
  });

  it("keeps unnumbered issues in the order they arrived", () => {
    const issues = [makeIssue({ id: "a", key: "A-1" }), makeIssue({ id: "b", key: "A-2" }), makeIssue({ id: "c", key: "A-3" })];
    expect(sortIssuesByOrder(issues).map((i) => i.key)).toEqual(["A-1", "A-2", "A-3"]);
  });
});

describe("effectiveOrders", () => {
  it("imagines unnumbered issues after the numbered ones, a step apart", () => {
    const ranks = effectiveOrders([
      makeIssue({ id: "a", key: "A-1", order: 5000 }),
      makeIssue({ id: "b", key: "A-2" }),
      makeIssue({ id: "c", key: "A-3" }),
    ]);

    expect(ranks.get("a")).toBe(5000);
    expect(ranks.get("b")).toBe(5000 + ORDER_STEP);
    expect(ranks.get("c")).toBe(5000 + 2 * ORDER_STEP);
  });
});

describe("dropIndex", () => {
  const issues = [
    makeIssue({ id: "a", key: "A-1", order: 1000 }),
    makeIssue({ id: "b", key: "A-2", order: 2000 }),
    makeIssue({ id: "c", key: "A-3", order: 3000 }),
    makeIssue({ id: "d", key: "A-4", order: 4000, status: "Done" }),
  ];

  it("is the hovered row's place in its own status, moved row and all", () => {
    expect(dropIndex(issues, "Backlog", "a")).toBe(0);
    expect(dropIndex(issues, "Backlog", "c")).toBe(2);
  });

  it("reads a row by id too, and the end of a group as null", () => {
    expect(dropIndex(issues, "Backlog", "b")).toBe(1);
    expect(dropIndex(issues, "Backlog", "Done")).toBe(null);
  });

  it("lands a downward drag on the row it was dropped on, not one short", () => {
    // A-1 dragged onto A-3: the row it lands on is the one under the pointer,
    // which is what the list's preview shows. Taken from the group without the
    // moved issue the index came out one less, so every downward drag landed a
    // row above where it was let go.
    const placement = placementAt("Backlog", "A-1", dropIndex(issues, "Backlog", "c") as number, ["A-2", "A-3"]);
    expect(placement).toEqual({ key: "A-1", status: "Backlog", index: 2, afterKey: "A-3" });
  });

  it("lands an upward drag on the row it was dropped on too", () => {
    const placement = placementAt("Backlog", "A-3", dropIndex(issues, "Backlog", "a") as number, ["A-1", "A-2"]);
    expect(placement).toEqual({ key: "A-3", status: "Backlog", index: 0, beforeKey: "A-1" });
  });
});

describe("placementAt", () => {
  it("names the rows either side of the drop", () => {
    expect(placementAt("Backlog", "A-9", 1, ["A-1", "A-2", "A-3"])).toEqual({
      key: "A-9",
      status: "Backlog",
      index: 1,
      afterKey: "A-1",
      beforeKey: "A-2",
    });
  });

  it("leaves a neighbour out at the ends", () => {
    expect(placementAt("Backlog", "A-9", 0, ["A-1"])).toEqual({ key: "A-9", status: "Backlog", index: 0, beforeKey: "A-1" });
    expect(placementAt("Backlog", "A-9", 1, ["A-1"])).toEqual({ key: "A-9", status: "Backlog", index: 1, afterKey: "A-1" });
    expect(placementAt("Backlog", "A-9", 0, [])).toEqual({ key: "A-9", status: "Backlog", index: 0 });
  });
});

describe("placeOptimistically", () => {
  it("puts the moved issue at the position it was dropped", () => {
    const issues = [
      makeIssue({ id: "a", key: "A-1", order: 1000 }),
      makeIssue({ id: "b", key: "A-2", order: 2000 }),
      makeIssue({ id: "c", key: "A-3", order: 3000 }),
    ];

    const next = placeOptimistically(issues, { key: "A-3", status: "Backlog", index: 1, afterKey: "A-1", beforeKey: "A-2" });

    expect(sortIssuesByOrder(next.filter((i) => i.status === "Backlog")).map((i) => i.key)).toEqual(["A-1", "A-3", "A-2"]);
  });

  it("places by the visible neighbours when the group also holds hidden issues", () => {
    // A filtered view dropped A-3 after A-4: its index counts only the shown
    // issues, but this list also holds C issues between them. The neighbours
    // are what the drop means.
    const issues = [
      makeIssue({ id: "c1", key: "C-1", order: 1000 }),
      makeIssue({ id: "a1", key: "A-1", order: 2000 }),
      makeIssue({ id: "c2", key: "C-2", order: 3000 }),
      makeIssue({ id: "a2", key: "A-2", order: 4000 }),
      makeIssue({ id: "c3", key: "C-3", order: 5000 }),
      makeIssue({ id: "a4", key: "A-4", order: 6000 }),
      makeIssue({ id: "a3", key: "A-3", order: 8000 }),
    ];

    const next = placeOptimistically(issues, { key: "A-3", status: "Backlog", index: 3, afterKey: "A-4" });

    expect(sortIssuesByOrder(next.filter((i) => i.status === "Backlog" && i.key.startsWith("A-"))).map((i) => i.key)).toEqual([
      "A-1",
      "A-2",
      "A-4",
      "A-3",
    ]);
  });

  it("numbers the group it landed in, so the sequence is the one dropped into", () => {
    const issues = [makeIssue({ id: "a", key: "A-1", status: "Backlog" }), makeIssue({ id: "b", key: "A-2", status: "Backlog" })];
    const next = placeOptimistically(issues, { key: "A-2", status: "Backlog", index: 0 });

    expect(next.find((i) => i.key === "A-2")?.order).toBe(1000);
    expect(next.find((i) => i.key === "A-1")?.order).toBe(2000);
  });

  it("moves it across statuses and takes a rank from the new group", () => {
    const issues = [makeIssue({ id: "a", key: "A-1", status: "Backlog" }), makeIssue({ id: "b", key: "A-2", status: "Done" })];

    const next = placeOptimistically(issues, { key: "A-1", status: "Done", index: 1 });
    const moved = next.find((i) => i.key === "A-1");

    expect(moved?.status).toBe("Done");
    expect(sortIssuesByOrder(next.filter((i) => i.status === "Done")).map((i) => i.key)).toEqual(["A-2", "A-1"]);
  });

  it("does nothing for a key it does not hold", () => {
    const issues = [makeIssue({ id: "a", key: "A-1" })];
    expect(placeOptimistically(issues, { key: "A-9", status: "Done" })).toBe(issues);
  });
});

describe("groupIssuesByStatus with empties", () => {
  it("renders a status with no issues when asked", () => {
    const groups = groupIssuesByStatus([makeIssue({ status: "Done" })], { includeEmpty: true });
    const done = groups.find((g) => g.status === "Done");
    const backlog = groups.find((g) => g.status === "Backlog");

    expect(done?.issues).toHaveLength(1);
    expect(backlog?.issues).toEqual([]);
  });

  it("takes a project's own status list, and keeps an issue in a status it omits", () => {
    const groups = groupIssuesByStatus([makeIssue({ status: "Cancelled" })], {
      includeEmpty: true,
      statuses: ["Backlog", "Done"],
    });

    expect(groups.map((g) => g.status)).toEqual(["Backlog", "Done", "Cancelled"]);
  });
});

describe("projectForCwd", () => {
  const project = (id: string, repoPath: string | undefined, extra: Partial<Project> = {}): Project =>
    ({ id, name: id, prefix: id.toUpperCase(), createdAt: 0, updatedAt: 0, nextNumber: 1, repoPath, ...extra }) as Project;

  it("matches the directory itself and anything under it", () => {
    const projects = [project("a", "/home/dev/repos/cockpit")];

    expect(projectForCwd(projects, "/home/dev/repos/cockpit")?.id).toBe("a");
    expect(projectForCwd(projects, "/home/dev/repos/cockpit/src/lib")?.id).toBe("a");
    expect(projectForCwd(projects, "/home/dev/repos/cockpit/")?.id).toBe("a");
  });

  it("does not match a sibling that merely shares the prefix", () => {
    const projects = [project("a", "/home/dev/repos/cockpit")];
    expect(projectForCwd(projects, "/home/dev/repos/cockpit-2")).toBeUndefined();
  });

  it("picks the longest path when projects nest", () => {
    const projects = [project("outer", "/home/dev/repos"), project("inner", "/home/dev/repos/cockpit")];
    expect(projectForCwd(projects, "/home/dev/repos/cockpit/src")?.id).toBe("inner");
    expect(projectForCwd(projects, "/home/dev/repos/other")?.id).toBe("outer");
  });

  it("ignores a project with no repo path, a relative one, and an archived one", () => {
    const projects = [
      project("none", undefined),
      project("relative", "repos/cockpit"),
      project("archived", "/home/dev/repos/cockpit", { archived: true }),
    ];

    expect(projectForCwd(projects, "/home/dev/repos/cockpit")).toBeUndefined();
    expect(projectForCwd(projects, undefined)).toBeUndefined();
  });
});

describe("issueReturnPath", () => {
  it("honours a path inside cockpit, query and all", () => {
    expect(issueReturnPath("/sessions/abc?cwd=%2Fhome%2Fdev")).toBe("/sessions/abc?cwd=%2Fhome%2Fdev");
    expect(issueReturnPath("/issues")).toBe("/issues");
  });

  it("falls back to the Issues list for anything that is not one", () => {
    expect(issueReturnPath(null)).toBe("/issues");
    expect(issueReturnPath(undefined)).toBe("/issues");
    expect(issueReturnPath("")).toBe("/issues");
    expect(issueReturnPath("https://example.com/steal")).toBe("/issues");
    expect(issueReturnPath("//example.com/steal")).toBe("/issues");
    expect(issueReturnPath("sessions/abc")).toBe("/issues");
  });
});
