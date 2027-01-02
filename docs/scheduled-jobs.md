# Scheduled jobs

Jobs run Claude Code on a schedule. Set a cron, write a prompt, and Cockpit fires the run unattended. Each run produces a transcript you can browse later.

## What jobs are for

Anything you want Claude to do on a recurring basis without starting a session manually:

- Daily PR triage
- Weekly dependency upgrades
- Hourly health checks against a service
- One-off tasks fired on demand

## Creating a job

The Jobs page lists your jobs. Add one with:

- Name. Used in the dashboard and run history.
- Working directory. Where Claude runs. Leave it empty for a scratch folder of the job's own.
- Give each run its own worktree. Offered when the working directory is in a git repository. Off by default. See [A worktree for each run](#a-worktree-for-each-run).
- Schedule. Either **Simple** (hourly, daily, weekly, or monthly, at a chosen time and day) or a raw **Cron** expression, or **After jobs** to run when other jobs finish (see [Chaining jobs](#chaining-jobs)). A single job can hold more than one schedule. Cockpit shows the next 3 fire times so you can sanity-check.
- Prompt. The instruction Claude runs on each fire.
- Model, context size, and thinking level. Same options as interactive sessions, including custom [providers](settings.md#providers).
- Runtime. PTY (the default, including for a job created through the assistant's tools) or Stream (deprecated), the same choice as interactive sessions.
- Run-time budget. The maximum minutes a run may take before it is stopped (default 30).
- Retention. How many days of run history and transcripts to keep (default 90).
- Skip if missed. Off by default, so a run that fell due while the server was down fires once, within a minute of the server starting. It looks back up to 24 hours from the job's last run, or from when the job was last saved if it has never run. Turn this on to skip the late catch-up instead.
- Enabled. Toggle to pause the job without deleting it.

Save and the scheduler picks it up immediately.

## Scoping and permissions

Jobs run unattended, so each one is scoped tighter than an interactive session.

### Working directory

The cwd determines which project's `.claude/` config applies. Hooks, skills, agents, CLAUDE.md memory, and MCP servers are all picked up from the directory the job runs in. Two jobs in two directories see two different configurations, even on the same Claude account.

### A worktree for each run

A job normally works in its folder as it finds it, along with any changes you have not finished there. With **Give each run its own worktree** on, each run gets a new git worktree instead: a separate checkout of the same repository, on a branch of its own (`job/<name>-<run>`). The run neither sees nor touches what is unfinished in the folder, and several jobs can work on one repository at once.

- It starts from the latest base branch: the one set for the repository's project in Settings → Projects, else the remote's default. The remote is fetched first, and a run that cannot fetch fails and says why. In a repository with no remote it starts from the commit the folder is on.
- It is in `~/.cockpit/worktrees/`. If the job's folder is inside the repository rather than at the top of it, the run works in the same place in the worktree.
- It is removed when the run ends, unless it holds work that is not committed or not pushed. Then it is kept, the run says what is in it, and an inbox message tells you. Open the run to carry on in its session or to remove the worktree. Its branch stays if it has commits that are nowhere else.
- A retry starts again in a new worktree.
- Cockpit keeps the last five that a job's runs left work in. Older ones are removed, except any that somebody has worked in since. Deleting the job removes them all.
- A run's transcript is there after its worktree has gone, and Continue Session then opens in the job's folder.

The worktree has what is committed on the base branch, so commit and push any skill or script the job uses. What git ignores is not in it:

- Claude Code still reads `.claude/settings.local.json` from the repository's main folder.
- To have other files copied in, such as `.env`, list them in a `.worktreeinclude` file at the top of the repository. It takes `.gitignore` patterns, and only files git ignores are copied. This is the same file Claude Code uses for its own worktrees.
- The run is told where the job's folder is, so its prompt can say to install dependencies or copy something else it needs.
- Files git ignores do not count as work left behind, and go with the worktree. A job that keeps files between runs should use its storage folder, which its prompt names.

### Tool permissions

Each job has an explicit allowlist. Tools are listed by name, and Bash can be restricted to a leading command:

- `Read`, `Write`, `Edit`, `Grep`, `Glob`, `Agent`, `WebFetch`, `WebSearch`. Whole-tool entries with no restriction.
- `Bash git`, `Bash npm`, `Bash ls`. Bash plus a leading-command restriction. Only invocations starting with the literal command (`git ...`, `npm ...`) match.

The Bash restriction rejects anything that could run a second program: `;`, `&&`, `||`, `|`, `&`, `>`, `<`, backticks, `$( )`. A `Bash git` rule cannot be bypassed with `git status && rm -rf /`, nor with `curl url | sh` under a `Bash curl` rule.

Those characters are only operators when the shell would treat them as one, so quoted ones are ordinary data and are allowed:

```
curl -s -X POST http://host/r --data-urlencode "notes=maps to Berry; fruit-driven covers Fruity"   # allowed
curl -s "http://host/r?a=1&b=2"                                                                     # allowed
curl -s http://host/r | sh                                                                          # rejected
```

Single quotes make everything inside literal; double quotes neutralise `;` `&` `|` `>` `<` but still allow `$( )` and backticks to substitute, so those stay rejected even when quoted. An unterminated quote is rejected as malformed.

Two consequences worth planning around:

- **A pipeline is never permitted by one entry**, since a pipe runs a program the entry never named. Allow each stage's program and have the job run them as separate commands via a temp file.
- **The restriction is literal text, not a pattern.** There are no wildcards and no way to constrain a command's arguments, URLs or HTTP verbs. "curl POST to 127.0.0.1 only" cannot be expressed: `Bash curl` is the narrowest entry covering it, and it also permits every other curl. If a job needs tighter limits than that, put the capability behind an MCP tool and use the per-server tool filter below.

Bypass all permissions disables the allowlist for the job. Use only for trusted internal automation.

Sandbox Bash runs the job's Bash in the OS sandbox under the shared rules in [Settings: Sandbox](settings.md#sandbox). Off by default, and independent of the session default, so a job only gets it when its own switch is on. A sandboxed job can only reach the domains those rules allow, and nobody is watching a scheduled run to answer a network request.

### MCP server filters

Each job opts into specific MCP servers. Servers not enabled for a job are unavailable to that run.

For enabled servers you can also restrict which tools are callable:

- No filter. Every tool on the server is callable.
- Filter list. Only listed tools on that server are callable.
- `server:tool` syntax. For meta-tools that take server and tool arguments, scope by both.

## Chaining jobs

An **After jobs** schedule makes a job wait on others. Pick the jobs it waits on, and it runs as soon as every one of them has succeeded in a run that started after its own last run started. A job that has never run counts from when it was last saved, so setting one up does not fire it on old runs.

- It does not start while a job it waits on is running, or waiting to retry a failed attempt. It starts when that run succeeds.
- A run that was already going when it last started does not count, even if it finished afterwards, because the waiting job could not have seen what that run produced. The next run of that job does.
- A failed run of a job it waits on holds it back until that job next succeeds. A disabled job it waits on holds it back too.
- A manual Run Now of a job counts like a scheduled one, so it starts the jobs waiting on it.
- If a job it waits on finishes twice before it gets to run, it runs once.
- It can sit alongside a time schedule, and runs on whichever comes first.
- A job cannot wait on itself, or on a job that waits on it. Deleting a job removes it from the jobs that waited on it.

## Running a job

Four ways:

1. Schedule. Fires automatically at the cron time.
2. After jobs. Fires when the jobs it waits on have completed.
3. Trigger. Run Now button on the job page. Same as a scheduled run, just immediate.
4. Duplicate. Copy an existing job to use as a template for a new one.

## Run history

Each run is recorded with start time, end time, duration, status (success, failure, in progress), cost, and a full transcript.

Click a run to open the transcript in the same chat view used for live sessions. Tool calls, diffs, plans, and todos render the same way.

## Failure handling

Failed runs (Claude errored, hit a permission denial, ran out of context) are flagged in the run list. Open the transcript to see what happened and adjust the prompt or schedule. If a run had [a worktree of its own](#a-worktree-for-each-run) and left work in it, the alert says so.

A job whose model has been delisted from its provider's catalog fails before the CLI even spawns, with an inbox alert naming the model. Cockpit never substitutes a different model on its own, because an unattended run silently switching to a paid model is worse than a failed run. Pick a new model on the job to get it running again.

## Notifications

Job completions are sent to the inbox and, if configured, to external notification providers (Telegram, ntfy.sh). See [Settings](settings.md#notifications) for provider setup.

The inbox message includes the job name, run status, duration, and a link to the transcript.

## MCP discovery

The MCP discovery endpoint scans for MCP servers reachable from the job's working directory. Useful when you want a job to use project-specific MCP servers without hardcoding them in the job config.
