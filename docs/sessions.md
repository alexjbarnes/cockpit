# Sessions

The session is the unit of conversation in Cockpit. You can run many in parallel, switch between them on any device, and keep them open across days.

## Sessions home

The home page lists every session known to Cockpit, grouped by working directory. Each row shows the session name, working directory, model in use, last activity time, and an unread indicator. Pinned sessions surface at the top so the conversations you care about stay one tap away.

The list is paginated. Large session counts no longer lock the browser.

Click a row to open it. The menu icon opens rename, pin, and delete actions. Delete removes the session and its transcript permanently.

## New session

New session opens in two steps:

- **Where.** Open a directory, or clone a repository from its URL, and name the session. When Settings offers the deprecated Stream runtime, choose PTY or Stream here; otherwise the session runs on PTY.
- **How.** Four rows, each showing what it will use and expanding to change it: notifications (off, or one provider and which events), model with context size and thinking level, permissions, and Sandbox Bash.

**Create with defaults** on the first step skips the second. A clone continues to the second step with the cloned path filled in. Every choice is stored on the session when it is created, so the first turn already runs with it.

## Sidebar

The sidebar is split into collapsible sections. Each section header shows a title, an item count badge, and a chevron to expand or collapse. Section open/closed state is persisted across page loads.

Sections:

- **Sessions.** Pinned and active sessions. Click any row to switch. Drag to reorder pinned sessions.
- **Reviews.** Pinned PR reviews. Each row shows repo, PR number, title, and a status beacon. Hide this section entirely with the Reviews toggle in Settings.
- **Files & changes.** One panel for the active session's working directory, with a Changes/Files switch at the top. Changes lists the working tree's modified, added and deleted files with their status colours and line counts; clicking one opens its diff. Files is the directory's file tree, with changed files still marked; clicking one opens the file. The chosen view is remembered. Git-ignored files are shown muted, generated folders such as `node_modules` and `dist` are left out, and the Open File button opens the same tree to reach anything it does not list. Commit checkboxes live in the full Changes tab. At 1280px or wider this panel is the session's [right rail](#tabbed-layout) and is not in the sidebar; between 768px and 1279px it stays here, and on a phone it is in the drawer.

Status beacons on session and review rows:

- Blue (pulsing): waiting for user input
- Yellow (pulsing): Claude is working
- Green: new unread response
- Gray: idle

The sidebar collapses on mobile, where the bottom nav handles primary navigation.

## Chat view

The chat view streams Claude Code output in real time over a WebSocket connection.

Messages render as they arrive:

- User and assistant messages
- Tool calls (collapsible cards per tool)
- File reads, edits, writes with previews
- Bash invocations and their output
- Diffs for code changes
- Markdown with syntax-highlighted code blocks
- Plans (auto-detected when written to `~/.claude/plans/`)
- Todo list
- Background task status
- Permission prompts

Long histories use windowed rendering. The initial view loads 50 messages, with 30 more fetched as you scroll up.

## Tabbed layout

A session view is a set of tabs. Alongside the chat you can open file, diff, and changes tabs, plus an [embedded terminal](terminal.md). On wider screens you can split into two panes and drag tabs between them. Tabs and the split persist across page refreshes, so your layout comes back when you return.

At 1280px or wider, Files & changes is a right-hand rail beside the tabs rather than a sidebar section. It is open by default, and the tab bar's Files & changes toggle (present even when Chat is the only tab) is the one control that opens and closes it. Drag its left edge to resize it between 220px and a quarter of the window (320px at 1280px, 400px at 1600px, at most 480px). Whether it is open and how wide it is are remembered per session in the browser. Below 1280px, including tablets and phones, there is no rail: the panel stays in the left sidebar, or the drawer on a phone, which still closes after you open a row.

When Claude Code moves into a git worktree (the `EnterWorktree` tool), the session follows it: a Worktree tag above the tabs names it, and the file tree, diffs, changes view and new terminals read from the worktree. The last reported worktree is stored with the session, so a page reload keeps pointing there instead of falling back to the original checkout. A session opened for the first time since the value was introduced recovers it from its transcript, whose newest entry names the directory Claude last wrote from. The session itself keeps the directory it was created in, and a restarted CLI resumes in the worktree it was in, which its next hook reports.

## Session settings

Each session has its own settings, separate from the defaults you set globally. Tap the settings icon next to the message box to change:

- Model. Built-in Haiku, Sonnet, and Opus with a version switcher, plus any models from connected gateways or custom providers (see [Model providers](providers.md)).
- Context size. 200K or 1M, shown as pills for models that support both.
- Thinking level. Low, Medium, High, XHigh, Max. Only the levels the model supports are shown.
- Harness. Switch this session between PTY and Stream (see [Runtime mode](#runtime-mode)). Stream appears only when Settings offers it; a session already on Stream shows it and can switch to PTY.
- Permission mode: Manual, Auto (Anthropic models only) or Bypass. The settings icon is green in Auto and orange in Bypass. It turns red when Claude Code reports a mode other than the one chosen, and the panel says which mode it is in and what that means.
- Sandbox Bash, with extra allowed domains for this session on top of the shared rules (see [Settings: Sandbox](settings.md#sandbox)). Changing either restarts the CLI.

Changes apply on the next turn. A context-size change restarts the underlying CLI, since the 1M switch is applied when the process spawns.

## Runtime mode

Cockpit can drive Claude Code two ways, chosen per session:

- **PTY (interactive).** The default. Cockpit runs the real CLI inside a pseudo-terminal, the same engine you get in a normal terminal. Message content is read from the CLI's JSONL transcript, so the live view matches a reload. Hook events drive status, permissions, compaction progress, and background tasks. This mode also matters for billing: subscription plans bill programmatic and interactive usage differently, and PTY keeps sessions on the interactive side.
- **Stream (headless).** Deprecated. Cockpit runs the CLI in streaming-JSON mode and renders the structured event stream directly. It is hidden unless Settings → Session Defaults turns it on, because the CLI's `-p` flag is moving to bare mode, which skips OAuth and would stop authenticating against a subscription. An existing Stream session or scheduled job keeps working.

Pick the runtime in the new-session dialog when Stream is enabled, or switch it later from the session settings. A session already on Stream keeps its Harness tab showing that, with a button to switch to PTY. The choice is saved and survives a server restart.

## Attachments

Three ways to send files with a message:

1. Paperclip button. Opens a file picker. Accepts images, PDFs, and text files.
2. Drag and drop. Drop files onto the chat area.
3. Paste. Images from the clipboard attach automatically. Long pasted text is auto-collapsed into a file with a detected extension (language detection runs through magika).

Attached files appear as chips above the input. Remove them with the X.

## Pictures from Claude

When a reply names an image file, such as a screenshot Claude took or a chart it drew, the chat shows the picture under the paragraph, list or table that names it. Press it to open it full size. PNG, JPEG, GIF, WebP and SVG files up to 25 MB show, named by a full path, by one relative to the folder Claude was working in, or by file name in a message that also names the folder. One written as a markdown image shows where it was written, with its caption.

The file is not copied. Once it is deleted the message shows only its path, and once it is saved over the message shows the new picture.

## Plan mode

When Claude proposes a plan, a card in the chat offers the ways to answer it, and the plan opens in a **Plan tab**: beside the chat on a wide screen, one tap away on a phone (Settings → Appearance turns the automatic opening off).

In the Plan tab:

- Select text to comment on it, mark it for removal or suggest a replacement. On a phone, **Tap** selects a whole paragraph in one touch. Quick labels cover the common notes.
- Add a note on the whole plan, or **Edit** the plan's text directly.
- **Send to Claude** sends your markup back as the answer to the plan. Claude revises and proposes again in the same turn.
- **Approve** as it stands, or with your notes and edits carried into the plan.
- Every proposal is kept as a version. A revision shows what changed since the last one, **Changes** compares any two, and an earlier version opens with the notes you made on it. A plan for something else starts its own history.

Ways to approve:

- Continue. Claude executes the plan in the same session.
- Clear context. Cockpit clears the conversation, then runs the plan in a fresh context. The previous transcript is preserved (see Session linking below).

Typing in the card's box and sending it is the short way to send a plan back. Dismiss puts the plan aside without answering it.

## Permissions

Tool calls that need approval show an inline prompt. Each prompt names the tool, previews the input (file path, command, etc.), and offers:

- Allow once
- Allow always for this session
- Allow always for this project
- Deny

Permissions are scoped per session, project, or globally. The Settings page has a bypass toggle for power users. Off by default with an orange warning when on.

Two requests about the Bash sandbox always reach you, whatever the permission mode:

- A command retried outside the sandbox. Its card says it runs with no file or network limits, and neither bypass nor plan mode answers it for you.
- A sandboxed command reaching a host that isn't allowed. Claude Code asks this in its terminal, and cockpit shows it as a network access card naming the host: Allow for this session, Always allow (Claude Code saves a rule for the host in the project's local settings), or Deny. A message typed while one is waiting is held back, since the terminal would take it as the answer.

## Slash commands

Type `/` to open the menu. Cockpit supports the same slash commands as Claude Code.

## Prompt history

Press the up arrow in an empty input to open the prompt history modal, Atuin-style. It lists prompts you have sent, newest first, and is searchable. Pick one to drop it back into the input. History is read from the full session transcript, not just the current view.

Typing the start of a prompt you have sent before shows the rest in grey after the caret, the way Fish completes a command; press Right, End or Tab to accept it, or tap the grey text on a phone. Tab only completes while the suggestion is showing; otherwise it keeps toggling Plan/Build. The suggestion is the most recent prompt starting with what you typed, and lowercase typing matches regardless of the history's casing. History from before a `/clear` in the same session is included, after the current one.

## Session linking via /clear

`/clear` starts a fresh CLI conversation, but Cockpit keeps the chat view continuous. The server stitches the new transcript onto the previous one, so you see the full history even though Claude only sees post-clear messages.

This means:

- Long-running threads can `/clear` repeatedly without losing the visual record
- Plan mode "clear and continue" leaves a complete trail
- Search works across pre- and post-clear messages

The CLI session ID changes on each clear. Cockpit tracks the chain via `cliSessionId` in session prefs.

## Diff viewer

Code changes render as diffs:

- Split (side by side) or inline (unified), set in Settings
- Syntax highlighted via shiki
- Expandable context above and below each hunk
- Per-file collapse

The same component renders the changes view and PR reviews.

## File view

Open files referenced by Claude or browse the working directory. Files render with:

- Syntax highlighting via shiki
- Line numbers
- Copy button
- Full-page view for large files
- CodeMirror editor for editing (markdown and YAML language support)

## Usage

The usage button in the header is visible on every page, including PR reviews. Click for a breakdown of token usage by model and message for the current session, plus your overall API spend.

## Background tasks

When Claude runs a long operation (a slow Bash command, a large file scan), a task indicator surfaces in the chat. Keep typing or switch sessions; the indicator stays visible until the task ends.

## Messages sent while Claude works

Sending a message while Claude is mid-response does not interrupt the current turn.

On the PTY runtime the message goes to Claude straight away. The CLI keeps it in its own queue and hands it to Claude with the next tool result, inside the same turn, so Claude can change course without stopping. Until then the message shows "Claude reads this at its next step" under it. If the turn ends before another tool call, the CLI runs the message as the next turn, and the session keeps working through to the end of that turn. Pressing Esc does the same at once: Claude stops what it is doing and takes up the message. A message sent this way has gone to Claude, so it cannot be edited or deleted afterwards.

## Message queue

Cockpit holds a message sent mid-response in its own queue, and delivers it on the next user turn, when it cannot go to Claude straight away: on the stream runtime, for a slash command, while a permission or question card is waiting on you, during a `/compact`, or when earlier messages are already queued.

The queue:

- Lives on the server. Messages survive a browser refresh or device switch.
- Surfaces a queue indicator in the chat. Tap it to open the queue modal.
- Lets you edit (moves the message back to the input area), delete, or reorder queued messages.
- Auto-pauses when you interrupt Claude, so a half-finished thought does not get sent on resume. The modal has a Resume button to release the paused queue.
- Waits behind a `/compact`, and is delivered once it finishes. A `/compact` sent while Claude is working waits its turn in the queue too, so a message sent after it is read after the compaction. Interrupting a compaction cancels it: the chat shows "Compaction cancelled, context not reduced", and the paused queue can be resumed as usual.

Claude Code also compacts by itself when the context is nearly full, and may write the summary in the background while Claude carries on. The chat says "Compacting" only while that holds the turn up, and a message sent meanwhile goes to Claude as it would at any other time.

## Side questions (/btw)

`/btw <question>` asks a quick side question without disturbing the running session. Cockpit spawns a separate, tool-less Claude process that answers from the conversation context only. Useful for "what did that error mean?" or "why did Claude pick this approach?" while the main turn keeps running.

The answer appears in the chat but does not become part of the conversation Claude sees on the next turn.

## Todo list

The todo indicator surfaces Claude's current task list in the chat. As Claude marks items in_progress and completed, the indicator updates in real time. Click for the full list with status.

## Message search

Open the search modal from the toolbar. Matches highlight in place. Search runs server-side over the stitched transcript, so it covers pre-clear messages too.

Multi-select messages and use the selection toolbar to copy a slice of the conversation to your clipboard.

## Global search

Ctrl+Shift+F (Cmd+Shift+F on Mac) opens a search modal that searches across all sessions. Results show the matching message with role, timestamp, session name, and working directory. Click a result to jump to that session.

The search runs server-side across transcript files. Results are paginated.

## Mobile

The chat view works the same on phones as on desktops, with mobile-specific affordances:

- Bottom nav for primary navigation
- Touch-friendly tool cards and modals
- Virtual-keyboard aware input area
- Same WebSocket connection as desktop, so a session opened on your laptop continues from your phone
