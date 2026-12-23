import { v4 as uuidv4 } from "uuid";
import type { ChatMessage, InitData, ToolUse } from "@/types";

/**
 * Sentinel passed through a runtime's onError when a 1M-context request fails
 * for lack of usage credits (Sonnet 4.6). The session manager recognises it and
 * drops the session back to 200K rather than surfacing a raw API error. Lives
 * here so both pty-runtime (emitter) and session-manager (handler) can share it
 * without a runtime dependency between them.
 */
export const ONE_M_CREDITS_REQUIRED = "__1m_credits_required__";

/**
 * Sent by pty-runtime with a Stop after which the CLI goes straight on to a
 * message still in its own queue (one typed mid-turn that the turn never
 * reached a tool result for). The turn has ended; the session is still working.
 */
export const TURN_CONTINUES = "__turn_continues";

/**
 * Prefix of the system message pty-runtime sends, followed by a request id,
 * when the CLI decided a permission or question without cockpit (it was
 * answered in the terminal). The session manager drops that request's card.
 */
export const REQUEST_SETTLED = "__request_settled::";

export interface ParsedEvent {
  type:
    | "text_delta"
    | "thinking"
    | "tool_use_start"
    | "tool_done"
    | "tool_result"
    | "message_done"
    | "streaming_snapshot"
    | "permission_request"
    | "system_message"
    | "tool_children"
    | "tool_progress"
    | "rate_limit"
    | "prompt_suggestion"
    | "task_update"
    | "task_sync"
    | "init";
  text?: string;
  toolName?: string;
  toolId?: string;
  toolInput?: string;
  toolOutput?: string;
  filePath?: string;
  message?: ChatMessage;
  messageId?: string;
  assistantMessageId?: string;
  children?: ToolUse[];
  requestId?: string;
  rawToolInput?: Record<string, unknown>;
  permissionSuggestions?: Record<string, unknown>[];
  /** A TUI-only dialog the CLI insists a human answers (frontier-model
   *  self-modification writes). Never auto-approved, even under bypass;
   *  answered with PTY keystrokes rather than the hook response channel. */
  interactiveOnly?: boolean;
  /** The subagent that raised a permission or question request. A
   *  PermissionRequest carries its own `agent_id`/`agent_type`; the tool-call
   *  tie supplies them when it names no agent. A request from the main thread
   *  carries none of these. */
  agentId?: string;
  agentType?: string;
  /** Always non-empty when agentId is set: the runtime falls back to the
   *  agent type, then "Subagent", so no card shows a blank name. */
  agentDescription?: string;
  interrupted?: boolean;
  clearPending?: boolean;
  rateLimitInfo?: { status: string; retryAfterMs?: number };
  suggestions?: string[];
  taskInfo?: {
    taskId: string;
    toolUseId: string;
    /** "progress" is an activity line on a running task; the terminal states
     *  arrive from the CLI's task notification. */
    status: "running" | "progress" | "blocked" | "completed" | "failed" | "killed" | "stopped";
    title?: string;
    description: string;
    summary?: string;
    /** The child's current tool, or "" when it has none. */
    activity?: string;
    startedAt?: number;
    lastActivityAt?: number;
    /** What a blocked row is waiting on. */
    blockedKind?: "permission" | "question";
    /** The request resolved: this update may move a blocked row to running.
     *  An ordinary activity update must not, because a child can keep working
     *  while its own request waits. */
    clearBlocked?: boolean;
    tokens?: number;
    toolUses?: number;
    durationMs?: number;
  };
  /** Full replacement list for task_sync: the CLI's own view of what is
   *  running, including after the turn that launched it has ended. */
  tasks?: Array<{
    taskId: string;
    toolUseId: string;
    status: "running" | "progress" | "blocked" | "completed" | "failed" | "killed" | "stopped";
    title?: string;
    description: string;
    activity?: string;
    summary?: string;
    startedAt?: number;
    lastActivityAt?: number;
    tokens?: number;
    toolUses?: number;
    durationMs?: number;
  }>;
  /** Set only by the user-turn clear, so every open page drops its terminal
   *  rows. */
  clearFinished?: boolean;
  initData?: InitData;
  isMainThread?: boolean;
  tokens?: number;
  durationMs?: number;
  redacted?: boolean;
}

interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | ContentBlock[];
}

interface StreamMessage {
  id?: string;
  content?: ContentBlock[];
  role?: string;
  model?: string;
  usage?: { output_tokens?: number };
}

export class EventParser {
  private lastAssistantModel: string | null = null;

  parseLine(line: string): ParsedEvent[] {
    const trimmed = line.trim();
    if (!trimmed) return [];

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return [];
    }

    const type = event.type as string;

    if (type === "assistant") {
      return this.parseAssistantEvent(event);
    }

    if (type === "user") {
      return this.parseUserEvent(event);
    }

    if (type === "result") {
      return this.parseResultEvent(event);
    }

    if (type === "control_request") {
      return this.parseControlRequest(event);
    }

    if (type === "tool_progress") {
      const toolId = event.tool_use_id as string | undefined;
      const content = event.content as string | undefined;
      if (toolId && content) {
        return [{ type: "tool_progress", toolId, text: content }];
      }
      return [];
    }

    if (type === "rate_limit_event") {
      const info = event.rate_limit_info as { status?: string; retry_after_ms?: number } | undefined;
      if (info) {
        return [{ type: "rate_limit", rateLimitInfo: { status: info.status || "unknown", retryAfterMs: info.retry_after_ms } }];
      }
      return [];
    }

    if (type === "prompt_suggestion") {
      const suggestions = (event.suggestions || event.prompt_suggestions) as string[] | undefined;
      if (suggestions?.length) {
        return [{ type: "prompt_suggestion", suggestions }];
      }
      return [];
    }

    if (type === "auth_status") {
      return [{ type: "system_message", text: `__auth::${event.status || "unknown"}` }];
    }

    // tool_use_summary: dropped because tool_result already provides output
    // stream_event: dropped because we use full assistant events
    if (type === "tool_use_summary" || type === "stream_event") {
      return [];
    }

    // Parse initialize control_response to extract model/account/command data
    if (type === "control_response") {
      const response = event.response as Record<string, unknown> | undefined;
      if (!response) return [];
      const subtype = response.subtype as string | undefined;
      // The initialize response nests data under response.response
      const data = (response.response || response) as Record<string, unknown>;
      if (subtype !== "success" || !data.models) return [];

      const models = (data.models || []) as Array<Record<string, unknown>>;
      const account = data.account as Record<string, unknown> | undefined;
      const commands = (data.commands || []) as Array<Record<string, unknown>>;
      const agents = (data.agents || []) as Array<Record<string, unknown>>;

      return [
        {
          type: "init",
          initData: {
            slashCommands: commands.map((c) => (c.name || "") as string),
            skills: [],
            agents: agents.map((a) => ({
              name: (a.name || "") as string,
              description: (a.description || undefined) as string | undefined,
            })),
            version: "",
            model: "",
            mcpServers: [],
            models: models.map((m) => ({
              value: (m.value || "") as string,
              displayName: (m.displayName || "") as string,
              description: (m.description || "") as string,
              supportsEffort: m.supportsEffort as boolean | undefined,
              supportedEffortLevels: m.supportedEffortLevels as string[] | undefined,
              supportsAdaptiveThinking: m.supportsAdaptiveThinking as boolean | undefined,
              supportsFastMode: m.supportsFastMode as boolean | undefined,
              supportsAutoMode: m.supportsAutoMode as boolean | undefined,
            })),
            account: account
              ? {
                  email: (account.email || "") as string,
                  organization: (account.organization || "") as string,
                  subscriptionType: (account.subscriptionType || "") as string,
                }
              : undefined,
            commands: commands.map((c) => ({
              name: (c.name || "") as string,
              description: (c.description || "") as string,
              argumentHint: c.argumentHint as string | undefined,
            })),
          },
        },
      ];
    }

    if (type === "system") {
      const subtype = event.subtype as string | undefined;
      if (subtype === "compact_boundary") {
        return [{ type: "system_message", text: "__compact_boundary__" }];
      }
      if (subtype === "status" && event.status === "compacting") {
        return [{ type: "system_message", text: "__compact::start" }];
      }
      if (subtype === "status" && event.permissionMode) {
        const mode = event.permissionMode as string;
        return [{ type: "system_message", text: `__permission_mode::${mode}` }];
      }

      // Refined hook subtypes
      if (subtype === "hook_started") {
        const hookName = (event.hook_name || event.name || "unknown") as string;
        return [{ type: "system_message", text: `__hook::started::${hookName}` }];
      }
      if (subtype === "hook_progress") {
        const content = (event.content || "") as string;
        return [{ type: "system_message", text: `__hook::progress::${content}` }];
      }
      if (subtype === "hook_response") {
        return [{ type: "system_message", text: "__hook::done" }];
      }

      // Structured task events
      if (subtype === "task_started") {
        return [
          {
            type: "task_update",
            taskInfo: {
              taskId: (event.task_id || "") as string,
              toolUseId: (event.tool_use_id || "") as string,
              status: "running",
              description: (event.description || "") as string,
            },
          },
        ];
      }
      if (subtype === "task_progress") {
        return [
          {
            type: "task_update",
            taskInfo: {
              taskId: (event.task_id || "") as string,
              toolUseId: (event.tool_use_id || "") as string,
              status: "progress",
              description: (event.description || "") as string,
            },
          },
        ];
      }
      if (subtype === "task_notification") {
        return [
          {
            type: "task_update",
            taskInfo: {
              taskId: (event.task_id || "") as string,
              toolUseId: (event.tool_use_id || "") as string,
              status: "completed",
              description: (event.description || "") as string,
              summary: (event.summary || "") as string,
            },
          },
        ];
      }

      if (subtype === "init") {
        const slashCommands = (event.slash_commands || []) as string[];
        const skills = (event.skills || []) as string[];
        const rawAgents = (event.agents || []) as Array<string | Record<string, unknown>>;
        const agents = rawAgents.map((a) =>
          typeof a === "string" ? { name: a } : { name: (a.name || "") as string, description: a.description as string | undefined },
        );
        const version = (event.claude_code_version || "") as string;
        const model = (event.model || "") as string;
        const rawServers = (event.mcp_servers || []) as Array<{ name?: string; status?: string }>;
        const mcpServers = rawServers.map((s) => ({
          name: (s.name || "") as string,
          status: (s.status || "") as string,
        }));
        return [{ type: "init", initData: { slashCommands, skills, agents, version, model, mcpServers } }];
      }

      // Forward all other system events so the debug log captures them
      if (subtype) {
        return [{ type: "system_message", text: `__system::${subtype}` }];
      }
    }

    return [];
  }

  private parseAssistantEvent(event: Record<string, unknown>): ParsedEvent[] {
    const msg = event.message as StreamMessage | undefined;
    if (!msg?.content) return [];

    if (msg.model) {
      this.lastAssistantModel = msg.model;
    }

    const assistantMessageId = msg.id || undefined;
    const events: ParsedEvent[] = [];

    for (const block of msg.content) {
      if (block.type === "thinking") {
        const redacted = !block.thinking && !!block.signature;
        if (!block.thinking && !redacted) continue;
        events.push({ type: "thinking", text: block.thinking ?? "", redacted, assistantMessageId });
      } else if (block.type === "text" && block.text) {
        events.push({ type: "text_delta", text: block.text, assistantMessageId });
      } else if (block.type === "tool_use") {
        events.push({
          type: "tool_use_start",
          toolName: block.name || "unknown",
          toolId: block.id,
          toolInput: block.input ? JSON.stringify(block.input) : "",
          assistantMessageId,
        });
      }
    }

    return events;
  }

  private parseUserEvent(event: Record<string, unknown>): ParsedEvent[] {
    const msg = event.message as StreamMessage | undefined;
    if (!msg?.content || !Array.isArray(msg.content)) return [];

    const events: ParsedEvent[] = [];

    for (const block of msg.content) {
      if (block.type === "tool_result" && block.tool_use_id) {
        const output = this.extractToolResultOutput(block);
        const filePath = this.extractFilePath(block);

        events.push({
          type: "tool_result",
          toolId: block.tool_use_id,
          toolOutput: output,
          filePath,
        });
      }
    }

    return events;
  }

  private extractToolResultOutput(block: ContentBlock): string {
    if (typeof block.content === "string") {
      return block.content;
    }

    if (Array.isArray(block.content)) {
      const parts: string[] = [];
      for (const item of block.content) {
        if (typeof item === "string") {
          parts.push(item);
        } else if (item.type === "text" && item.text) {
          parts.push(item.text);
        }
      }
      return parts.join("\n");
    }

    return "";
  }

  private extractFilePath(block: ContentBlock): string | undefined {
    if (!Array.isArray(block.content)) return undefined;

    for (const item of block.content) {
      if (typeof item !== "string") {
        const input = item.input as Record<string, unknown> | undefined;
        if (input) {
          if (typeof input.file_path === "string") return input.file_path;
          if (typeof input.filePath === "string") return input.filePath;
          if (typeof input.path === "string") return input.path;
        }
      }
    }

    return undefined;
  }

  private parseControlRequest(event: Record<string, unknown>): ParsedEvent[] {
    const request = event.request as
      | {
          subtype?: string;
          tool_name?: string;
          input?: Record<string, unknown>;
          permission_suggestions?: Record<string, unknown>[];
        }
      | undefined;

    if (request?.subtype === "can_use_tool") {
      return [
        {
          type: "permission_request",
          requestId: event.request_id as string,
          toolName: request.tool_name || "unknown",
          toolInput: request.input ? JSON.stringify(request.input) : "",
          rawToolInput: request.input,
          permissionSuggestions: request.permission_suggestions,
        },
      ];
    }

    return [];
  }

  private parseResultEvent(event: Record<string, unknown>): ParsedEvent[] {
    const result = event.result as string | undefined;
    const uuid = event.uuid as string | undefined;
    const subtype = event.subtype as string | undefined;

    const message: ChatMessage = {
      id: uuid || uuidv4(),
      role: "assistant",
      content: result || "",
      toolUses: [],
      blocks: [],
      timestamp: Date.now(),
      model: this.lastAssistantModel ?? undefined,
    };

    return [{ type: "message_done", message, interrupted: subtype === "error_during_execution" }];
  }
}
