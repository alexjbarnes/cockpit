# Workflows

A workflow says what happens to a project's issues at each status on its board. At some statuses nothing happens. At others an agent works on it, or it waits for you. Moving an issue into a status an agent works in is what starts things: an agent picks it up, does the work, and moves the issue on to whatever comes next, which may be another agent or you. A stage is one status, not two.

Workflows are experimental. Turn the issue tracker on in Settings → Appearance, then open Settings → Workflows and turn on **Switch workflows on**.

## The shape of it

A project has a main workflow, which its issues go through, and can have [others beside it](#more-than-one-workflow) for different kinds of work. Each is either the project's own or a reusable one it selects. Either way the statuses are the project's own board, and a reusable workflow's statuses are added to every project using it. Every status is one of three things:

- **Nothing happens.** The issue stays until someone moves it. Backlog and Done are usually this.
- **An agent works on it.** While the issue is in this status an agent runs one of the project's skills on it, and the status is also where it waits for one. The status lists where the issue may go when the agent finishes. Moving it to one of those is how the agent's work ends, and the only status change it is allowed.
- **It waits for you.** Its choices are buttons on the issue. If it is where the plan is reviewed, approving the plan or sending it back makes the move.

A typical one:

| Status | What happens | Then the issue goes to |
|---|---|---|
| Refining | An agent runs `plan-issue` | Plan Review, or Needs Detail |
| Plan Review | Waits for you | Implementation, or back to Refining |
| Implementation | An agent runs `implement-issue` | Code Review, or back to Refining |
| Code Review | Waits for you | Accepted, or back to Implementation |
| Accepted | An agent runs `merge-issue`, one at a time | Done, or back to Code Review |

Being in an agent's status is what asks for the work: moving an issue there by hand starts it, and so does a previous step sending it on. When the work is done the agent moves the issue to the next status, so a stage that has finished is one the issue has left. Its badge says whether it is waiting for an agent, running, asking you something, or held.

## More than one workflow

Not every issue needs the same treatment. An investigation has nothing to implement, and a job done over and over, such as onboarding a supplier, has skills of its own. Give each kind of work its own workflow: **Settings → Workflows**, **Add** beside the project, then a name.

For example, beside a project's main workflow:

| Workflow | Status | What happens | Then the issue goes to |
|---|---|---|---|
| Onboarding | Onboarding | An agent runs `onboard-supplier` | Validation |
| | Validation | An agent runs `check-supplier` | Done, or back to Onboarding |
| Investigation | Investigating | An agent runs `investigate` | Done |

**New Issue** asks which workflow the issue goes through when its project has more than one, and starts on the main one. The choice can be changed on the issue's page, in its Workflow card, unless an agent is working on it. The issue stays at the status it is in, and what happens there is then the new workflow's to say.

All of a project's workflows share its board, and two can use the same status for different things. In the example the main workflow can have a Validation of its own, running a different skill. An issue goes only through the workflow it has: at a status only another one uses, nothing happens to it.

A kind of work often starts at a status the board does not have. **Add a status** on the workflow's page names one, and it joins the board when you save.

Removing a workflow leaves its issues where they are, going through none until you choose another for them. The main one does not take them over.

## Reusable workflows

When several projects should work the same way, define the workflow once. **Settings → Workflows → New** creates a reusable workflow outside any project. Give it a name, then set what happens at each status exactly as for a project's own workflow.

A project takes one as its main workflow in **Settings → Projects**, under **Main workflow**. Its own main workflow is kept, and comes back if the project stops using the shared one. To have one beside the main workflow instead, press **Add** beside the project in **Settings → Workflows** and choose it there. Either way the workflow's statuses are added to the project's board.

A status added to a reusable workflow is added to every project using it. Nothing is ever removed from a project's board, so an issue in a status the workflow no longer names is not orphaned. A project whose custom status differs from the shared spelling only by case is refused when it selects the workflow, because the shared spelling cannot be changed for one project.

Both limits count in each project. **Issues worked at once** is per project using the workflow, and a status's **At once** is per project too. **Run this workflow** is the exception: switching it off pauses every project using it.

A reusable workflow that a project still uses cannot be removed. Stop using it in those projects first.

## Skills

An agent does its work by running a skill from the project's own repo: a folder under `.claude/skills` with a `SKILL.md` in it. The skill is the project's own description of how that work is done, so it is versioned with the code and can name the repo's branches, commands and conventions. If the repo, or the issue's worktree, has no skill of that name, Cockpit falls back to your user skills at `~/.claude/skills/<name>/SKILL.md`, which Claude Code loads in every session. The repo's copy wins when both exist. If neither has it, nothing starts there, and the workflow page says which skill is missing and where to add it.

A skill a workflow runs has nobody watching it, so it must:

- take the issue it is told the key of, and no other;
- read the issue with `get_issue`: the description is the requirement, `plan` the plan with any review feedback, the comments what came before;
- work in the directory it is given, and make no worktree or branch of its own;
- write the plan with `set_issue_plan`, if planning is its job, and leave the description alone;
- give long text it already has in a file as the file's path (`contentFile` for a plan, `bodyFile` for a comment, `descriptionFile` for a description), rather than writing it out again;
- ask, with `add_issue_questions`, only when the outcome depends on the answer, then stop without moving the issue;
- finish by moving the issue with `update_issue` to one of the statuses it is told it may use, and say itself which of them fits which outcome.

If the agent works in the issue's own worktree (see below), a repo skill must be committed and on the project's base branch, since the worktree is cut from it. A user skill is available in the worktree without being committed.

## Questions

An agent that cannot settle something that changes the outcome posts all its questions on the issue with `add_issue_questions` and stops. The card is in the issue's Comments, the run is saved as stopped rather than failed, and the issue is held out of the queue. Saving the answers releases the hold and the stage is queued again, starting a fresh run when there is a slot; the answers are in the issue's comments for it to read. The held issue arrives in Inbox under Waiting on you and with an inbox message and push.

A held issue takes no slot while it waits, and its stage starts again from the queue once you answer. The run does not wait itself: it has already ended, so the answer is not needed until the next run.

## Talking to a running agent

The running card on the issue has a box to send the agent a message while it works. The message is kept as a comment, and only once the agent has taken it. It is refused when the agent cannot take one at that moment (it is compacting or has just finished), and the box is absent for a run that cannot take one at all. Try again in a moment.

## Setting one up

1. **Settings → Projects.** The project needs a repo path, which is where its skills are read from. Choose its **Main workflow**: its own, or a reusable one.
2. **Settings → Workflows.** Press **Set up** beside the project. Its page lists the project's statuses. Press a status and say what happens there, or press **Add a status** for one the board does not have. A reusable workflow is edited from its own card instead, once for every project using it.
3. Create an issue and move it to the first status an agent works in, or press the button on its page that does.

A workflow with nothing in it yet can start as a copy of another, from the same project or a different one. It arrives as unsaved changes, so you can read it before it runs. A status the workflow names that the project does not have is added to its board when you save.

### Or ask an agent to

Everything on those pages can be set through Cockpit's tools, so an agent working in a project's repo can write the skills and set the workflow up:

- `list_workflows`: every project with its main workflow, where that comes from, and the others beside it.
- `get_workflow`: one of a project's workflows, its statuses in board order, the skills it can run, and what stands in the way of it running. The main one, unless `workflow` names another.
- `update_workflow`: create or change the project's main workflow, or the one `workflow` names. A new `name` with no `workflow` adds one beside the main one. `reusable` selects a reusable one, as the main workflow or, with `alongside`, beside it. Statuses merge by name, and `null` clears one.
- `delete_workflow`: remove the project's own main workflow, or the one `workflow` names.
- `list_reusable_workflows`: every reusable workflow and the projects using it.
- `get_reusable_workflow`: one reusable workflow, the projects using it, its skills and what each project is missing.
- `update_reusable_workflow`: create one, or change it. Its changes reach every project using it.
- `delete_reusable_workflow`: remove one that no project uses.

`create_issue` and `update_issue` take a `workflow`, by name, for the one the issue goes through.

These are for the assistant and for sessions of yours. An agent a workflow started cannot change the workflow it is running in, or which one an issue goes through. Turning a workflow on, and widening what its agents may do, are your decisions. One reusable workflow can reach many projects at once, so check its permissions as carefully as you would a job's.

## The plan

An issue's plan is its own document, kept beside the description. The description stays the requirement as you wrote it.

An agent writes the plan and hands the issue to you. Open it from the issue's Plan section: select text to comment on it, mark it for removal or suggest a replacement, add notes on the whole plan, or edit it directly. Then approve it, with your notes carried into the plan, or send it back. Sent back, the agent revises it and you get the next version with what changed marked, and every earlier version with its notes is still there to open and compare.

## Pictures

A comment and a plan can carry pictures. An agent writes one as a markdown image whose target is the file's absolute path, with a caption: `![Settings at phone width](/tmp/shots/settings-phone.png)`. Cockpit copies the file into the issue, shows it where it was written, and opens it full size over the page when you press it. PNG, JPEG, GIF and WebP.

Two uses are worth writing into a project's skills. The agent that builds or checks a change puts its screenshots in the comment that hands the work over, so you can judge it from the issue without opening a running copy. The agent that plans can offer designs to choose between, one captioned picture each: select a caption in the plan review and comment on it to say which you want.

An agent that reads the issue later is given each picture as a file it can open.

## How many at once

Three limits apply together:

- **Agents working at once** in Settings → Workflows: across everything. Each is a full Claude session, about 350 MB.
- **Issues worked at once** on a workflow, counted for that workflow alone and in each project using it. A reusable workflow's number is per project, not shared between them.
- **At once** on a status an agent works in: for work that must not overlap, such as merging. It counts every run of that skill at that status in the project, whichever of its workflows the issues go through.

Issues waiting are taken most urgent first, then in board order, then oldest.

An agent set to work in **the issue's own worktree** gets a git worktree and branch for that issue, which every agent on the issue shares. That is what lets several issues be worked in one repository at once. Cockpit makes it on the first run, starting from the project's base branch, and removes it when the issue is Done or Cancelled. The branch is left. Each run also gets a port of its own in `$COCKPIT_RUN_PORT`, for a skill that starts a server.

Before each later run Cockpit merges the base branch into the issue's branch, unless the worktree has uncommitted work. It skips the repository's hooks that check a commit, since nobody is there to answer one. When both sides changed the same code, the merge is undone and the issue is held, naming the files. When only the notes in `.graphene/` conflict, what both sides wrote is kept and the run goes ahead.

An agent can also be set to **carry on in the same session** when an issue comes back to its status, so a plan sent back is revised by the session that wrote it. If you are in the middle of a turn in that session yourself, it takes a fresh one.

## When a run does not end well

- A session that stops without moving its issue is asked once to finish.
- A run that fails is tried again, as many times as its status allows.
- After that, or when a run uses up its time, the issue is **held**: it stays in its status, shows the reason, is in your inbox, and nothing more starts on it until you press **Run it again** or move it yourself.
- Two statuses that keep sending an issue back to each other are stopped after five runs, and the issue is held. Sending it back yourself starts the count over.
- You can **Stop** a run from the issue, which holds it too, or **Peek** at it: its latest messages open over the issue. A run's session is an ordinary session you can open too. Opening it does not start the agent again.

**Pause everything**, in Settings → Workflows, holds every workflow. Runs already going finish.

## Following an issue

The issue's page has a track with one bar for each status where something happens to it, in the order its workflow goes through them. Bars it has passed are ticked, and the one it is at is coloured: blue while an agent has it, amber when it is yours, red when it is held. Press a bar to see what that status is. Under the track is what is happening now, with the buttons that go with it. A workflow's notifications open the issue here.

On the issues list and the board, each status's heading says what happens there (the skill an agent runs, or yours), and each issue carries a mark: waiting, running, asking you, yours or held. An issue that is not on its project's main workflow carries the name of the one it is on. With a project selected that has several, a second choice narrows the list or the board to one of them, and the board then leaves out the columns only the others use.

When the engine is paused, a waiting issue's card and mark read "Paused", and the Workflows page says nothing new starts.

At a status that waits for you (other than a plan review), a choice that sends the issue back to earlier work asks what needs changing first, and saves your note as a comment before it moves the issue.

## Permissions

An agent works with nobody watching, so choose what its session may do:

- **Everything.** Nothing is asked.
- **Only what I list.** The tools and MCP servers you list, and nothing else. The session carries on without what it was refused.
- **Ask me.** Each permission prompt comes to you, on the issue and by notification, and the run waits.

The session can always run its skill and reach the issue it is working on: read it, comment, attach, write its plan, and move it to one of the statuses its workflow lists. It cannot move any other issue, and it cannot change workflows, jobs or settings.

## Scheduled jobs and workflows

A job set to run "On issue status" still works for projects without a workflow. For an issue whose workflow is on, the workflow does the work and such a job is not started.
