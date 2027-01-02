import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { splitLegacyModel } from "@/lib/models";
import { assertValidCronExpression } from "@/server/cron-utils";
import { allowedStatusesFor, getProject } from "@/server/issue-storage";
import { removeJobWorktree, worktreeRefusal } from "@/server/job-worktree";
import { getCockpitDir, getJobsScratchpadRoot } from "@/server/paths";
import type { JobRun, JobSchedule, Project, ScheduledJob } from "@/types";
import { SIMPLE_SCHEDULE_FREQUENCIES } from "@/types";

/** Everything a caller may supply when creating a job. */
export type JobInput = Partial<Omit<ScheduledJob, "id" | "createdAt" | "updatedAt">>;

/**
 * Build a stored job from caller input, applying the defaults it needs to be
 * safe to run.
 *
 * Shared because the two creation paths had silently drifted. The REST route
 * assigned all nineteen fields; the MCP create_job tool advertised the same
 * nineteen in its schema and assigned five, so a job the assistant created came
 * out with no tool access, no inbox output and no notification providers, and
 * nothing said so. Anything that creates a job goes through here.
 */
export function buildJob(input: JobInput): ScheduledJob {
  const now = Date.now();
  return {
    id: randomUUID(),
    name: input.name ?? "",
    schedules: input.schedules ?? [],
    prompt: input.prompt ?? "",
    cwd: input.cwd || "",
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
    model: input.model,
    contextSize: input.contextSize,
    thinkingLevel: input.thinkingLevel,
    allowedTools: input.allowedTools,
    mcpServers: input.mcpServers,
    mcpToolFilters: input.mcpToolFilters,
    bypassPermissions: input.bypassPermissions ?? false,
    sandbox: input.sandbox ?? false,
    worktree: input.worktree ?? false,
    maxDurationMinutes: input.maxDurationMinutes ?? 30,
    maxRetries: input.maxRetries,
    retentionDays: input.retentionDays ?? 90,
    skipIfMissed: input.skipIfMissed ?? false,
    inboxOutput: input.inboxOutput ?? false,
    notifyProviders: input.notifyProviders,
    // Stored, not left to the spawn's fallback, so the job says what it runs on.
    runtime: input.runtime ?? "pty",
  };
}

function prefsDir(): string {
  return getCockpitDir();
}
function jobsFile(): string {
  return join(prefsDir(), "scheduled-jobs.json");
}
function runsDir(): string {
  return join(prefsDir(), "job-runs");
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

function runsFile(jobId: string): string {
  return join(runsDir(), `${jobId}.json`);
}

// Pre-deprecation on-disk shape: some jobs may still carry the old singular
// `schedule` field instead of (or in addition to, if written by code from
// before the two were fully unified) `schedules`.
type LegacyJobShape = ScheduledJob & { schedule?: JobSchedule };

function normalizeJob(raw: LegacyJobShape): ScheduledJob {
  let job: LegacyJobShape = raw;
  if (job.model?.includes("[")) {
    const split = splitLegacyModel(job.model);
    job = { ...job, model: split.model, contextSize: job.contextSize ?? split.contextSize };
  }
  if (!job.schedules?.length && job.schedule) {
    job = { ...job, schedules: [job.schedule] };
  }
  const { schedule: _legacySchedule, ...normalized } = job;
  return normalized;
}

export function loadJobs(): ScheduledJob[] {
  try {
    const data = JSON.parse(readFileSync(jobsFile(), "utf-8"));
    const jobs: ScheduledJob[] = data.jobs || [];
    return jobs.map(normalizeJob);
  } catch {
    return [];
  }
}

export function getJob(id: string): ScheduledJob | undefined {
  return loadJobs().find((j) => j.id === id);
}

/**
 * Reject a malformed schedule of any shape before it can persist. saveJob()
 * is the one function every job write funnels through: the REST POST route
 * builds via buildJob() first, but PUT does a raw `{...existing, ...body}`
 * spread with no construction path at all, and the MCP create/update tools'
 * field-picking (cockpit-config-server.ts) only controls which keys survive,
 * never whether their values are any good. Validating in buildJob() alone
 * would miss both of those, so this lives at the actual write boundary — the
 * same lesson issue-storage.ts already paid for once (see its "Value
 * validation" comment and commit 2857515).
 *
 * The failure mode this prevents is the silent one: a schedule with a bogus
 * frequency or a NaN-producing cron expression stores fine and then simply
 * never fires. Callers deserve the error at write time.
 */
function assertValidSchedules(schedules: JobSchedule[] | undefined): void {
  for (const s of schedules ?? []) {
    if (s.type === "simple") {
      if (!(SIMPLE_SCHEDULE_FREQUENCIES as readonly string[]).includes(s.frequency)) {
        throw new Error(
          `simple schedule has an invalid frequency "${s.frequency}"; must be one of: ${SIMPLE_SCHEDULE_FREQUENCIES.join(", ")}`,
        );
      }
      if (s.time !== undefined) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(s.time);
        if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
          throw new Error(`simple schedule has an invalid time "${s.time}"; use 24h HH:MM, e.g. "09:30"`);
        }
      }
      if (s.dayOfWeek !== undefined && (!Number.isInteger(s.dayOfWeek) || s.dayOfWeek < 0 || s.dayOfWeek > 6)) {
        throw new Error(`simple schedule has an invalid dayOfWeek ${s.dayOfWeek}; must be an integer 0-6 (Sunday=0)`);
      }
      if (s.dayOfMonth !== undefined && (!Number.isInteger(s.dayOfMonth) || s.dayOfMonth < 1 || s.dayOfMonth > 31)) {
        throw new Error(`simple schedule has an invalid dayOfMonth ${s.dayOfMonth}; must be an integer 1-31`);
      }
    } else if (s.type === "cron") {
      if (typeof s.expression !== "string" || !s.expression.trim()) {
        throw new Error("cron schedule requires a non-empty expression");
      }
      assertValidCronExpression(s.expression);
    } else if (s.type === "onIssueStatus") {
      // A project's custom statuses are valid triggers too, but only when the
      // schedule names that project — a custom status is project-scoped, so an
      // any-project trigger can only fire on a built-in.
      let project: Project | undefined;
      if (s.project !== undefined) {
        project = getProject(s.project);
        if (!project) throw new Error(`onIssueStatus schedule references unknown project "${s.project}"`);
      }
      const allowed = allowedStatusesFor(project);
      if (!allowed.includes(s.status)) {
        throw new Error(`onIssueStatus schedule has an invalid status "${s.status}"; must be one of: ${allowed.join(", ")}`);
      }
    } else if (s.type === "afterJobs") {
      if (!Array.isArray(s.jobIds) || s.jobIds.length === 0 || !s.jobIds.every((id) => typeof id === "string" && id)) {
        throw new Error("afterJobs schedule needs jobIds: a non-empty list of job ids");
      }
      if (new Set(s.jobIds).size !== s.jobIds.length) throw new Error("afterJobs schedule lists the same job more than once");
    } else {
      throw new Error(
        `schedule has unknown type "${(s as { type?: string }).type}"; must be one of: simple, cron, onIssueStatus, afterJobs`,
      );
    }
  }
}

function waitsOn(job: ScheduledJob): string[] {
  return job.schedules.flatMap((s) => (s.type === "afterJobs" ? s.jobIds : []));
}

/**
 * The jobs an afterJobs schedule waits on must exist, and the waiting must not
 * come back round to this job: a job that waits on itself, or on one that
 * (through others) waits on it, would never start, and after a manual run
 * would set off each other for ever.
 */
function assertValidDependencies(job: ScheduledJob, jobs: ScheduledJob[]): void {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  byId.set(job.id, job);
  for (const id of waitsOn(job)) {
    if (id === job.id) throw new Error("afterJobs schedule cannot wait on the job itself");
    if (!byId.has(id)) throw new Error(`afterJobs schedule references unknown job "${id}"`);
  }
  const seen = new Set<string>();
  const stack = [...waitsOn(job)];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id === job.id) {
      throw new Error(`afterJobs schedule makes a loop: "${job.name}" would end up waiting on itself`);
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const dep = byId.get(id);
    if (dep) stack.push(...waitsOn(dep));
  }
}

/**
 * A worktree can only be made of a folder in a git repository. Asked when the
 * setting or the folder changes and not on every save, so a job whose folder
 * has since gone can still be disabled or renamed.
 */
function assertValidWorktree(job: ScheduledJob, stored: ScheduledJob | undefined): void {
  if (!job.worktree) return;
  if (job.worktree !== true) throw new Error("worktree must be true or false");
  if (stored?.worktree === true && stored.cwd === job.cwd) return;
  const refused = worktreeRefusal(job.cwd);
  if (refused) throw new Error(refused);
}

export function saveJob(job: ScheduledJob): void {
  assertValidSchedules(job.schedules);
  const jobs = loadJobs();
  assertValidDependencies(job, jobs);
  const idx = jobs.findIndex((j) => j.id === job.id);
  assertValidWorktree(job, jobs[idx]);
  if (idx >= 0) {
    jobs[idx] = job;
  } else {
    jobs.push(job);
  }
  ensureDir(prefsDir());
  writeFileSync(jobsFile(), JSON.stringify({ jobs }, null, 2) + "\n");
}

/**
 * Remove a job's scratchpad, the directory it persisted state between runs in.
 * Deleting a job used to leave it behind, so `~/.cockpit/jobs` accumulated
 * orphan directories with no job left to explain them.
 *
 * `id` has already been matched against a stored job by the time this runs, so
 * it is one cockpit generated. The containment check is belt and braces so a
 * crafted id could never resolve outside the scratchpad root and take an
 * unrelated directory with it.
 */
function deleteJobScratchpad(id: string): void {
  const root = resolve(getJobsScratchpadRoot());
  const dir = resolve(root, id);
  if (dir === root || !dir.startsWith(root + sep)) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

export function deleteJob(id: string): boolean {
  const jobs = loadJobs();
  const filtered = jobs.filter((j) => j.id !== id);
  if (filtered.length === jobs.length) return false;
  // Jobs that waited on it stop waiting on it, and a schedule left waiting on
  // nothing goes, rather than naming a job that no longer exists.
  for (const job of filtered) {
    if (!waitsOn(job).includes(id)) continue;
    job.schedules = job.schedules.flatMap((s): JobSchedule[] => {
      if (s.type !== "afterJobs") return [s];
      const jobIds = s.jobIds.filter((j) => j !== id);
      return jobIds.length > 0 ? [{ ...s, jobIds }] : [];
    });
  }
  ensureDir(prefsDir());
  writeFileSync(jobsFile(), JSON.stringify({ jobs: filtered }, null, 2) + "\n");

  // Nothing will be left to say what is in them, or that they are there. A run
  // still going sees to its own when it ends.
  for (const { worktree } of loadRuns(id)) {
    if (worktree?.left && !worktree.removedAt) removeJobWorktree(worktree).catch(() => {});
  }

  const rf = runsFile(id);
  try {
    if (existsSync(rf)) {
      const { unlinkSync } = require("node:fs");
      unlinkSync(rf);
    }
  } catch {}

  deleteJobScratchpad(id);

  return true;
}

export function loadRuns(jobId: string): JobRun[] {
  try {
    const data = JSON.parse(readFileSync(runsFile(jobId), "utf-8"));
    return data.runs || [];
  } catch {
    return [];
  }
}

export function getRun(jobId: string, runId: string): JobRun | undefined {
  return loadRuns(jobId).find((r) => r.id === runId);
}

/**
 * Every session id recorded across all job runs. Used to hide scheduled-job
 * sessions from the all-sessions feed: a job spawns a real CLI session whose
 * transcript lands in the project dir like any other, so the run's recorded
 * sessionId (which equals the transcript filename) is the only reliable join.
 * A session reappears in the feed if its run record is pruned by retention.
 */
export function getJobSessionIds(): Set<string> {
  const ids = new Set<string>();
  let files: string[];
  try {
    files = readdirSync(runsDir());
  } catch {
    return ids; // no runs dir yet
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const data = JSON.parse(readFileSync(join(runsDir(), file), "utf-8"));
      for (const run of data.runs || []) {
        if (run.sessionId) ids.add(run.sessionId);
      }
    } catch {
      // skip unreadable/corrupt run files
    }
  }
  return ids;
}

export function saveRun(run: JobRun): void {
  const runs = loadRuns(run.jobId);
  const idx = runs.findIndex((r) => r.id === run.id);
  if (idx >= 0) {
    runs[idx] = run;
  } else {
    runs.push(run);
  }

  const job = getJob(run.jobId);
  const maxAgeDays = job?.retentionDays ?? 90;
  pruneRuns(runs, 500, maxAgeDays);

  ensureDir(runsDir());
  writeFileSync(runsFile(run.jobId), JSON.stringify({ runs }, null, 2) + "\n");
}

/** Drop the runs past their time or number. Not one whose worktree is still
 *  there, which nothing else would say. */
function pruneRuns(runs: JobRun[], maxCount: number, maxAgeDays: number): void {
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  const holds = (run: JobRun) => !!run.worktree && !run.worktree.removedAt;

  for (let i = runs.length - 1; i >= 0; i--) {
    if (runs[i].startedAt < cutoff && !holds(runs[i])) {
      runs.splice(i, 1);
    }
  }

  if (runs.length > maxCount) {
    runs.sort((a, b) => b.startedAt - a.startedAt);
    const kept = runs.filter((run, i) => i < maxCount || holds(run));
    runs.splice(0, runs.length, ...kept);
  }
}

export function pruneAllRuns(): void {
  const jobs = loadJobs();
  for (const job of jobs) {
    const runs = loadRuns(job.id);
    const before = runs.length;
    pruneRuns(runs, 500, job.retentionDays ?? 90);
    if (runs.length < before) {
      ensureDir(runsDir());
      writeFileSync(runsFile(job.id), JSON.stringify({ runs }, null, 2) + "\n");
    }
  }
}

export function latestOf(runs: JobRun[]): JobRun | undefined {
  if (runs.length === 0) return undefined;
  return runs.reduce((latest, r) => (r.startedAt > latest.startedAt ? r : latest));
}

export function getLatestRun(jobId: string): JobRun | undefined {
  return latestOf(loadRuns(jobId));
}

export function getRecentFailureCount(): number {
  const jobs = loadJobs();
  let count = 0;
  for (const job of jobs) {
    const latest = getLatestRun(job.id);
    if (latest && (latest.status === "failure" || latest.status === "timeout")) {
      count++;
    }
  }
  return count;
}
