"use client";

import {
  Bell,
  Box,
  Brain,
  ChevronRight,
  Cpu,
  Eye,
  FileText,
  Hammer,
  Loader2,
  MessageSquare,
  Moon,
  Paperclip,
  Plug,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  ShieldOff,
  Square,
  Terminal,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { type ClipboardEvent, type DragEvent, type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { CodeBlock, languageFromPath } from "@/components/code-block";
import { ImageLightbox } from "@/components/image-lightbox";
import { MarkdownRender } from "@/components/markdown-render";
import { McpStatusModal } from "@/components/mcp-status-modal";
import { type MentionItem, MentionMenu } from "@/components/mention-menu";
import { ModelSettings } from "@/components/model-settings";
import { SlashCommandMenu } from "@/components/slash-command-menu";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useLongPress } from "@/hooks/use-long-press";
import { useWebSocket } from "@/hooks/use-websocket";
import type { SlashCommand } from "@/lib/commands";
import { THINKING_LEVELS } from "@/lib/model-picker";
import { CONTEXT_SIZES, type ContextSize, describeModelSelection, modelOneMRequiresCredits, resolveProviderId } from "@/lib/models";
import { detectLanguage, extensionForLabel, shouldCollapsePaste } from "@/lib/paste-detect";
import { effectivePermissionMode, permissionModeMismatch } from "@/lib/permission-mode";
import { type PromptSuggestion, suggestCompletion } from "@/lib/prompt-suggestion";
import type {
  ContextUsage,
  DocumentAttachment,
  ImageAttachment,
  InitData,
  NotificationProviderEntry,
  Provider,
  SandboxConfig,
  SandboxSupport,
  SendOptions,
  SessionNotifications,
  SessionPermissionMode,
  TextFileAttachment,
  ThinkingLevel,
} from "@/types";
import { ContextIndicator } from "./context-indicator";
import { PromptHistoryModal } from "./prompt-history-modal";
import { QueueModal } from "./queue-modal";
import { SendModeModal } from "./send-mode-modal";
import { SessionNotificationsSettings } from "./session-notifications";

const RECENT_MODELS_KEY = "cockpit-recent-models";

/** How tall the textarea may grow when there is plenty of room. */
const TEXTAREA_MAX_PX = 200;
/** Never shrink it below roughly two lines, however cramped the container. */
const TEXTAREA_MIN_PX = 72;
/** Always leave this much of the conversation visible above the input. */
const MIN_MESSAGES_PX = 56;

/**
 * The height ceiling for the auto-growing textarea.
 *
 * A flat 200px is fine on a full page, where the input row owns the whole
 * viewport width and height it needs. Inside the assistant modal the chat
 * column is a fraction of the viewport tall, the input row is `shrink-0`, and
 * the modal is `overflow-hidden`: once the row outgrew the column the excess
 * was silently clipped, taking the caret off screen while you typed. Cap by
 * what the surrounding column can actually spare instead, measuring the row's
 * non-textarea chrome (attachment chips, toolbar, padding) so a pasted file
 * shrinks the writing area rather than pushing it out of view.
 */
/** Add a key to the draft, keeping a single space before it. */
function appendToDraft(text: string, key: string): string {
  const base = text.replace(/\s+$/, "");
  return base ? `${base} ${key}` : key;
}

function maxTextareaHeight(el: HTMLTextAreaElement | null): number {
  const row = el?.closest<HTMLElement>("[data-input-row]");
  // Not row.parentElement: that wrapper is sized by the row itself, so it would
  // report the row's own height and the cap would collapse to the floor.
  const bounds = row?.closest<HTMLElement>("[data-input-bounds]");
  if (!el || !row || !bounds) return TEXTAREA_MAX_PX;
  const chrome = row.offsetHeight - el.offsetHeight;
  const room = bounds.clientHeight - chrome - MIN_MESSAGES_PX;
  return Math.max(TEXTAREA_MIN_PX, Math.min(TEXTAREA_MAX_PX, room));
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".py",
  ".js",
  ".ts",
  ".tsx",
  ".jsx",
  ".json",
  ".csv",
  ".xml",
  ".yaml",
  ".yml",
  ".html",
  ".css",
  ".log",
  ".sh",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".rb",
  ".swift",
  ".kt",
  ".toml",
  ".cfg",
  ".ini",
  ".env",
  ".sql",
  ".r",
  ".lua",
  ".pl",
  ".php",
]);

function getFileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

// 5MB API limit on base64. Use 3.5MB raw file size as threshold since base64 is ~133% of raw.
const MAX_RAW_IMAGE_BYTES = 3_500_000;
const MAX_BASE64_BYTES = 4_500_000;

function readFileAsBase64(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result.split(",")[1] || null);
    };
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

function processImageFile(file: File): Promise<ImageAttachment | null> {
  if (file.size <= MAX_RAW_IMAGE_BYTES) {
    return readFileAsBase64(file).then((data) => (data ? { mediaType: file.type as ImageAttachment["mediaType"], data } : null));
  }
  return resizeImageFile(file);
}

function resizeImageFile(file: File): Promise<ImageAttachment | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const canvas = document.createElement("canvas");
      // Scale dimensions based on how far over the limit we are
      const ratio = Math.sqrt(MAX_RAW_IMAGE_BYTES / file.size);
      const width = Math.round(img.width * ratio);
      const height = Math.round(img.height * ratio);

      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(null);
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);

      let quality = 0.85;
      let result = canvas.toDataURL("image/jpeg", quality).split(",")[1] || "";

      while (result.length > MAX_BASE64_BYTES && quality > 0.3) {
        quality -= 0.1;
        result = canvas.toDataURL("image/jpeg", quality).split(",")[1] || "";
      }

      resolve({ mediaType: "image/jpeg", data: result });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function readFileAsText(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => resolve(null);
    reader.readAsText(file);
  });
}

const FILE_ACCEPT = ["image/*", ".pdf", ...Array.from(TEXT_EXTENSIONS)].join(",");

interface InputAreaProps {
  sessionId: string;
  promptHistory?: string[];
  /** promptHistory plus prompts from other sessions; only the suggestion
   *  reads it. Recall and the history modal keep using promptHistory. */
  suggestionHistory?: string[];
  onSend: (
    text: string,
    images?: ImageAttachment[],
    documents?: DocumentAttachment[],
    textFiles?: TextFileAttachment[],
    opts?: SendOptions,
  ) => void;
  onInterrupt: () => void;
  isResponding: boolean;
  bypassActive: boolean;
  onSetBypass: (enabled: boolean) => void;
  permissionMode: SessionPermissionMode;
  /** The mode the server last said it applied; permissionMode until it has. */
  appliedPermissionMode?: SessionPermissionMode;
  /** The mode the CLI reports; null until it has. */
  cliPermissionMode?: string | null;
  onSetPermissionMode: (mode: SessionPermissionMode) => void;
  sandbox: SandboxConfig;
  onSetSandbox: (config: SandboxConfig) => void;
  sandboxSupport: SandboxSupport | null;
  planMode: boolean;
  onSetPlanMode: (enabled: boolean) => void;
  showPlanToggle?: boolean;
  isCockpitAgent?: boolean;
  thinkingLevel: ThinkingLevel;
  onSetThinking: (level: ThinkingLevel) => void;
  currentModel: string;
  currentContextSize: ContextSize;
  onSetModel: (model: string, contextSize?: ContextSize) => void;
  allowSonnet1m?: boolean;
  contextUsage: ContextUsage | null;
  dismissKeyboard: boolean;
  /** Show the rest of a previously sent prompt in grey as the user types its
   *  start. On by default; Settings → Appearance can turn it off. */
  promptSuggestions?: boolean;
  cwd?: string;
  onCompact?: () => void;
  initData?: InitData | null;
  hasQueuedMessage?: boolean;
  queuedMessages?: Array<{ id: string; text: string }>;
  queuePaused?: boolean;
  onCancelQueued?: () => void;
  onDeleteQueued?: (id: string) => void;
  onEditQueued?: (id: string) => void;
  onResumeQueue?: () => void;
  restoredText?: string | null;
  onClearRestoredText?: () => void;
  btw?: { question: string; answer: string | null; loading: boolean; error: string | null } | null;
  onDismissBtw?: () => void;
  currentRuntime?: "pty" | "stream";
  onSetRuntime?: (runtime: "pty" | "stream") => void;
  /** Whether Settings offers the deprecated Stream runtime. A session already
   *  on Stream still shows its current runtime so it can switch back. */
  streamEnabled?: boolean;
  onRestart?: () => void;
  notifications?: SessionNotifications | null;
  onSetNotifications?: (notifications: SessionNotifications | null) => void;
  providers?: Provider[];
}

const sessionDrafts = new Map<string, string>();

function getMentionContext(text: string, cursorPos: number): { active: boolean; query: string; start: number } {
  const before = text.slice(0, cursorPos);
  const match = before.match(/@([^\s]*)$/);
  if (!match) return { active: false, query: "", start: 0 };
  return { active: true, query: match[1], start: cursorPos - match[0].length };
}

function getSlashContext(text: string, cursorPos: number): { active: boolean; query: string; start: number } {
  const before = text.slice(0, cursorPos);
  const match = before.match(/(?:^|\s)\/([^\s]*)$/);
  if (!match) return { active: false, query: "", start: 0 };
  return { active: true, query: match[1], start: cursorPos - 1 - match[1].length };
}

export function InputArea({
  sessionId,
  promptHistory = [],
  suggestionHistory,
  onSend,
  onInterrupt,
  isResponding,
  bypassActive,
  onSetBypass,
  permissionMode,
  appliedPermissionMode = permissionMode,
  cliPermissionMode = null,
  onSetPermissionMode,
  sandbox,
  onSetSandbox,
  sandboxSupport,
  planMode,
  onSetPlanMode,
  showPlanToggle = true,
  isCockpitAgent = false,
  thinkingLevel,
  onSetThinking,
  currentModel,
  currentContextSize,
  onSetModel,
  allowSonnet1m,
  contextUsage,
  dismissKeyboard,
  promptSuggestions = true,
  cwd,
  onCompact,
  initData,
  hasQueuedMessage,
  queuedMessages,
  queuePaused,
  onDeleteQueued,
  onEditQueued,
  onResumeQueue,
  restoredText,
  onClearRestoredText,
  btw,
  onDismissBtw,
  currentRuntime,
  onSetRuntime,
  streamEnabled = false,
  onRestart,
  notifications = null,
  onSetNotifications,
  providers,
}: InputAreaProps) {
  const { connected } = useWebSocket();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const insertParam = searchParams.get("insert");
  const handledInsert = useRef<string | null>(null);
  const [text, setText] = useState(() => sessionDrafts.get(sessionId) || "");
  const [queueModalOpen, setQueueModalOpen] = useState(false);
  const [sendModeOpen, setSendModeOpen] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);

  // The session's Issues list hands an issue key over as ?insert=KEY. Append
  // it to whatever is already drafted, then clear the parameter without adding
  // a history entry so a reload does not paste it again.
  useEffect(() => {
    if (!insertParam) {
      handledInsert.current = null;
      return;
    }
    if (handledInsert.current === insertParam) return;
    handledInsert.current = insertParam;
    setText((prev) => appendToDraft(prev, insertParam));
    const params = new URLSearchParams(searchParams.toString());
    params.delete("insert");
    const query = params.toString();
    router.replace(`${pathname}${query ? `?${query}` : ""}`, { scroll: false });
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [insertParam, pathname, router, searchParams]);

  // The issue page opened over this session dispatches the same hand-off from
  // inside the page-modal iframe.
  useEffect(() => {
    const onInsert = (event: Event) => {
      const key = (event as CustomEvent<{ key?: string }>).detail?.key;
      if (!key) return;
      setText((prev) => appendToDraft(prev, key));
      requestAnimationFrame(() => textareaRef.current?.focus());
    };
    window.addEventListener("cockpit:insert-issue", onInsert);
    return () => window.removeEventListener("cockpit:insert-issue", onInsert);
  }, []);

  useEffect(() => {
    setText(sessionDrafts.get(sessionId) || "");
  }, [sessionId]);

  useEffect(() => {
    sessionDrafts.set(sessionId, text);
  }, [sessionId, text]);

  useEffect(() => {
    if (restoredText) {
      setText(restoredText);
      onClearRestoredText?.();
      textareaRef.current?.focus();
    }
  }, [restoredText, onClearRestoredText]);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [sleeping, setSleeping] = useState(false);
  const [sleepError, setSleepError] = useState<string | null>(null);
  const [inputFocused, setInputFocused] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"model" | "runtime" | "notifications">("model");
  const [notifyProviders, setNotifyProviders] = useState<NotificationProviderEntry[]>([]);
  const [recentModels, setRecentModels] = useState<string[]>([]);
  useEffect(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(RECENT_MODELS_KEY) ?? "[]");
      if (Array.isArray(raw)) setRecentModels(raw.filter((v): v is string => typeof v === "string"));
    } catch {
      // corrupt or absent — start empty
    }
  }, []);

  async function sleepSession() {
    setSleeping(true);
    setSleepError(null);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/sleep`, { method: "POST" });
      if (res.ok) {
        setOptionsOpen(false);
        return;
      }
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setSleepError(data.error || "Could not sleep this session.");
    } catch {
      setSleepError("Could not connect.");
    } finally {
      setSleeping(false);
    }
  }

  // The provider list only matters for the Notifications tab, so it is fetched
  // when that tab is opened rather than on every composer mount.
  useEffect(() => {
    if (!optionsOpen || settingsTab !== "notifications") return;
    let cancelled = false;
    fetch("/api/notifications")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { providers?: NotificationProviderEntry[] } | null) => {
        if (!cancelled && data?.providers) setNotifyProviders(data.providers);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [optionsOpen, settingsTab]);
  const selectModel = useCallback(
    (value: string) => {
      onSetModel(value);
      setRecentModels((prev) => {
        const next = [value, ...prev.filter((v) => v !== value)].slice(0, 4);
        try {
          localStorage.setItem(RECENT_MODELS_KEY, JSON.stringify(next));
        } catch {
          // storage full/unavailable — recents just don't persist
        }
        return next;
      });
    },
    [onSetModel],
  );
  const [mentionSelectedIndex, setMentionSelectedIndex] = useState(0);
  const [cursorPos, setCursorPos] = useState(0);
  const [caretAtEnd, setCaretAtEnd] = useState(false);
  const [composing, setComposing] = useState(false);
  const [pendingImages, setPendingImages] = useState<ImageAttachment[]>([]);
  const [pendingDocs, setPendingDocs] = useState<DocumentAttachment[]>([]);
  const [pendingTextFiles, setPendingTextFiles] = useState<TextFileAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [preview, setPreview] = useState<
    { type: "image"; src: string; index: number } | { type: "text"; content: string; name: string; index: number } | null
  >(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const suggestionRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mentionItemsRef = useRef<MentionItem[]>([]);
  const slashItemsRef = useRef<SlashCommand[]>([]);
  const isPastingRef = useRef(false);

  const slash = getSlashContext(text, cursorPos);
  const showMenu = slash.active;
  const query = slash.query;

  const mention = getMentionContext(text, cursorPos);
  const showMention = !showMenu && mention.active && !!cwd;

  // Fish-style completion: the rest of the most recent prompt that starts with
  // what is typed, shown in the input and accepted with Right or End. Only at
  // the end of the text, while focused, and never over a menu or an IME
  // composition.
  const suggestion =
    promptSuggestions && inputFocused && caretAtEnd && !composing && !showMenu && !showMention && !historyOpen
      ? suggestCompletion(text, suggestionHistory ?? promptHistory)
      : null;

  const handleSelectCommand = useCallback(
    (cmd: SlashCommand) => {
      const before = text.slice(0, slash.start);
      const after = text.slice(cursorPos);
      const newText = before + cmd.command + " " + after;
      setText(newText);
      setSelectedIndex(0);
      const newCursor = slash.start + cmd.command.length + 1;
      setCursorPos(newCursor);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(newCursor, newCursor);
        }
      });
    },
    [text, slash.start, cursorPos],
  );

  const handleSelectMention = useCallback(
    (path: string) => {
      const before = text.slice(0, mention.start);
      const after = text.slice(cursorPos);
      const newText = before + "@" + path + " " + after;
      setText(newText);
      setMentionSelectedIndex(0);
      const newCursor = mention.start + 1 + path.length + 1;
      setCursorPos(newCursor);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(newCursor, newCursor);
        }
      });
    },
    [text, mention.start, cursorPos],
  );

  const hasAttachments = pendingImages.length > 0 || pendingDocs.length > 0 || pendingTextFiles.length > 0;

  const handleSend = useCallback(
    (opts?: SendOptions, ui?: { keepKeyboard?: boolean }) => {
      const trimmed = text.trim();
      if (!trimmed && !hasAttachments) return;
      if (!connected) return;

      // Intercept /mcp to open the MCP status modal
      if (/^\/mcp\s*$/i.test(trimmed)) {
        setText("");
        setMcpOpen(true);
        return;
      }

      // A message ending in an @-mention (no trailing space) leaves the CLI REPL's
      // autocomplete menu open in PTY mode, so the submit Enter is consumed selecting a
      // completion instead of sending — the turn never starts and the session hangs
      // "running" with the bubble vanishing on reload. The @-menu selection appends a
      // trailing space for exactly this reason, but trim() above strips it, so re-add a
      // single space when the message ends in a dangling @-token. The CLI then closes
      // the menu and submits the literal text (verified against the real CLI 2.1.x: it
      // submits "@name" literally, accepting/rewriting nothing).
      const toSend = /@\S+$/.test(trimmed) ? `${trimmed} ` : trimmed;

      onSend(
        toSend,
        pendingImages.length > 0 ? pendingImages : undefined,
        pendingDocs.length > 0 ? pendingDocs : undefined,
        pendingTextFiles.length > 0 ? pendingTextFiles : undefined,
        opts,
      );
      setText("");
      setPendingImages([]);
      setPendingDocs([]);
      setPendingTextFiles([]);
      setSelectedIndex(0);
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
        // A send chosen from the long-press menu keeps the keyboard: it is a
        // mid-turn action taken while composing, and dropping the keyboard
        // under it hides the composer the user is still working in.
        if (dismissKeyboard && "ontouchstart" in window && !ui?.keepKeyboard) {
          textareaRef.current.blur();
        } else {
          textareaRef.current.focus();
        }
      }
    },
    [text, hasAttachments, pendingImages, pendingDocs, pendingTextFiles, onSend, dismissKeyboard, connected],
  );

  // While Claude works, a long press or right-click on Send offers holding the
  // message for the turn's end instead of handing it over now.
  const openSendMode = useCallback(() => setSendModeOpen(true), []);
  const sendModePress = useLongPress(openSendMode, isResponding);

  const handleInput = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    // An inactive tab hides the chat (display:none), where scrollHeight reads
    // zero. Measuring then wrote height 0, and the composer came back as one
    // squeezed line until a focus opened the keyboard and re-measured it.
    // Leave a hidden composer alone; the observer below sizes it on show.
    if (el.getClientRects().length === 0) return;
    // Measure the cap BEFORE collapsing to auto, since it reads the row's
    // current chrome height against the textarea's current height.
    const cap = maxTextareaHeight(el);
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, cap) + "px";
  }, []);

  // The keyboard opening (or any viewport change) shrinks the room the input
  // has without firing an input event, so re-apply the cap on resize.
  useEffect(() => {
    const target: { addEventListener: typeof window.addEventListener; removeEventListener: typeof window.removeEventListener } =
      window.visualViewport ?? window;
    target.addEventListener("resize", handleInput);
    return () => target.removeEventListener("resize", handleInput);
  }, [handleInput]);

  // A hidden composer is not measured (see handleInput), so catch it coming
  // back, and any width change that re-wraps the text: the height written for
  // the old width no longer fits.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.getClientRects().length === 0 || el.clientWidth === lastWidth) return;
      lastWidth = el.clientWidth;
      handleInput();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [handleInput]);

  // The ghost layer sits over the textarea rather than inside it, so it has to
  // follow the textarea when the text outgrows the visible rows.
  const syncSuggestionScroll = useCallback(() => {
    const el = textareaRef.current;
    const mirror = suggestionRef.current;
    if (!el || !mirror) return;
    mirror.scrollTop = el.scrollTop;
    mirror.scrollLeft = el.scrollLeft;
  }, []);

  const acceptSuggestion = useCallback(
    (completion: PromptSuggestion) => {
      // A prefix keeps what was typed and appends only the rest, so the typed
      // casing survives a case-insensitive match. A fuzzy match replaces the
      // text with the whole prompt.
      const next = completion.prefix ? text + completion.prompt.slice(text.length) : completion.prompt;
      setText(next);
      setCaretAtEnd(true);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.length, next.length);
        handleInput();
      });
    },
    [text, handleInput],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (showMenu) {
        const items = slashItemsRef.current;
        if (items.length > 0) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setSelectedIndex((i) => (i + 1) % items.length);
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            setSelectedIndex((i) => (i - 1 + items.length) % items.length);
            return;
          }
          if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            handleSelectCommand(items[selectedIndex]);
            return;
          }
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          const before = text.slice(0, slash.start);
          const after = text.slice(cursorPos);
          setText(before + after);
          const newPos = slash.start;
          setCursorPos(newPos);
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (el) {
              el.setSelectionRange(newPos, newPos);
            }
          });
          return;
        }
      }

      if (showMention && mentionItemsRef.current.length > 0) {
        const count = mentionItemsRef.current.length;
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMentionSelectedIndex((i) => (i + 1) % count);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setMentionSelectedIndex((i) => (i - 1 + count) % count);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          handleSelectMention(mentionItemsRef.current[mentionSelectedIndex].value);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          const before = text.slice(0, mention.start);
          const after = text.slice(cursorPos);
          setText(before + after);
          const newPos = mention.start;
          setCursorPos(newPos);
          requestAnimationFrame(() => {
            const el = textareaRef.current;
            if (el) {
              el.setSelectionRange(newPos, newPos);
            }
          });
          return;
        }
      }

      // Right at the end of the text is where Fish accepts its suggestion, and
      // End lands there too. Tab does as well while a ghost is showing; without
      // one it keeps its Plan/Build toggle. Shift/Alt/Ctrl keep the textarea's
      // own behaviour.
      if (
        suggestion &&
        (e.key === "ArrowRight" || e.key === "End" || e.key === "Tab") &&
        !e.shiftKey &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey
      ) {
        e.preventDefault();
        acceptSuggestion(suggestion);
        return;
      }

      if (e.key === "Tab" && !e.shiftKey && showPlanToggle) {
        e.preventDefault();
        onSetPlanMode(!planMode);
        return;
      }

      if (e.key === "Escape" && isResponding) {
        e.preventDefault();
        onInterrupt();
        return;
      }

      if (e.key === "ArrowUp" && !text.trim() && promptHistory.length > 0) {
        e.preventDefault();
        setHistoryOpen(true);
        return;
      }

      if (e.key === "Enter" && !e.shiftKey && !isPastingRef.current) {
        e.preventDefault();
        handleSend();
      }
    },
    [
      showMenu,
      showMention,
      selectedIndex,
      mentionSelectedIndex,
      handleSend,
      handleSelectCommand,
      handleSelectMention,
      suggestion,
      acceptSuggestion,
      text,
      mention.start,
      slash.start,
      cursorPos,
      isResponding,
      onInterrupt,
      planMode,
      onSetPlanMode,
      showPlanToggle,
      promptHistory,
    ],
  );

  const pasteCountRef = useRef(0);

  const collapseText = useCallback((pastedText: string) => {
    pasteCountRef.current += 1;
    const count = pasteCountRef.current;
    const suffix = count > 1 ? `-${count}` : "";
    const tempName = `paste${suffix}`;
    setPendingTextFiles((prev) => [...prev, { name: tempName, content: pastedText }]);

    detectLanguage(pastedText).then((label) => {
      if (!label) return;
      const ext = extensionForLabel(label);
      if (!ext) return;
      const newName = `paste${suffix}.${ext}`;
      setPendingTextFiles((prev) =>
        prev.map((f) => (f.name === tempName && f.content === pastedText ? { ...f, name: newName, language: label } : f)),
      );
    });
  }, []);

  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const newValue = e.target.value;

      // Detect large insertions from keyboard paste suggestions (bypass paste event)
      const inserted = newValue.length - text.length;
      if (inserted > 0) {
        const cursor = e.target.selectionStart ?? newValue.length;
        const insertedText = newValue.slice(cursor - inserted, cursor);
        if (shouldCollapsePaste(insertedText)) {
          const before = newValue.slice(0, cursor - inserted);
          const after = newValue.slice(cursor);
          setText(before + after);
          collapseText(insertedText);
          setCursorPos(before.length);
          setCaretAtEnd(false);
          setSelectedIndex(0);
          setMentionSelectedIndex(0);
          return;
        }
      }

      const start = e.target.selectionStart ?? newValue.length;
      const end = e.target.selectionEnd ?? start;
      setText(newValue);
      setCursorPos(start);
      setCaretAtEnd(start === newValue.length && end === newValue.length);
      setSelectedIndex(0);
      setMentionSelectedIndex(0);
    },
    [text, collapseText],
  );

  const addFiles = useCallback(async (files: File[]) => {
    for (const file of files) {
      if (IMAGE_TYPES.has(file.type)) {
        const attachment = await processImageFile(file);
        if (attachment) {
          setPendingImages((prev) => [...prev, attachment]);
        }
      } else if (file.type === "application/pdf") {
        const base64 = await readFileAsBase64(file);
        if (base64) {
          setPendingDocs((prev) => [...prev, { mediaType: "application/pdf", data: base64, name: file.name }]);
        }
      } else if (TEXT_EXTENSIONS.has(getFileExtension(file.name)) || file.type.startsWith("text/")) {
        const content = await readFileAsText(file);
        if (content !== null) {
          setPendingTextFiles((prev) => [...prev, { name: file.name, content }]);
        }
      }
    }
  }, []);

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      isPastingRef.current = true;
      requestAnimationFrame(() => {
        isPastingRef.current = false;
      });

      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      // Fallback: check clipboardData.files (Android often populates this instead of items)
      if (files.length === 0 && e.clipboardData?.files?.length) {
        for (let i = 0; i < e.clipboardData.files.length; i++) {
          files.push(e.clipboardData.files[i]);
        }
      }

      // Fallback: check for image in HTML content (Android pastes images as <img> tags)
      if (files.length === 0) {
        const html = e.clipboardData?.getData("text/html");
        if (html) {
          const match = html.match(/<img[^>]+src="(data:image\/[^;]+;base64,[^"]+)"/);
          if (match) {
            const dataUrl = match[1];
            const [header, b64] = dataUrl.split(",");
            const mimeMatch = header.match(/data:([^;]+)/);
            if (mimeMatch && b64) {
              const mime = mimeMatch[1];
              const binary = atob(b64);
              const bytes = new Uint8Array(binary.length);
              for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
              const blob = new Blob([bytes], { type: mime });
              files.push(new File([blob], `pasted-image.${mime.split("/")[1] || "png"}`, { type: mime }));
            }
          }
        }
      }

      if (files.length > 0) {
        e.preventDefault();
        addFiles(files);
        return;
      }

      const pastedText = e.clipboardData?.getData("text/plain");
      if (pastedText && shouldCollapsePaste(pastedText)) {
        e.preventDefault();
        collapseText(pastedText);
      }
    },
    [addFiles, collapseText],
  );

  const handleDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(true);
  }, []);

  const handleDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragOver(false);
      const files: File[] = [];
      if (e.dataTransfer?.files) {
        for (let i = 0; i < e.dataTransfer.files.length; i++) {
          files.push(e.dataTransfer.files[i]);
        }
      }
      if (files.length > 0) addFiles(files);
    },
    [addFiles],
  );

  const removeImage = useCallback((index: number) => {
    setPendingImages((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const removeDoc = useCallback((index: number) => {
    setPendingDocs((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const removeTextFile = useCallback((index: number) => {
    setPendingTextFiles((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const handleFilePick = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = e.target.files;
      if (!files || files.length === 0) return;
      addFiles(Array.from(files));
      e.target.value = "";
    },
    [addFiles],
  );

  const effectiveContextSize: ContextSize =
    currentContextSize === "1m" && modelOneMRequiresCredits(currentModel) && !allowSonnet1m ? "200k" : currentContextSize;
  const modelSelection = describeModelSelection(currentModel, thinkingLevel, effectiveContextSize, providers);
  // Auto hands permission judgement to the CLI's own safety classifier, which
  // runs on the session's model — reliable only on Anthropic models, so it is
  // offered only for those. The server enforces the same gate.
  const autoModeAvailable = !isCockpitAgent && resolveProviderId(currentModel, providers) === "anthropic";
  // Cockpit owns the permissions on this session: the CLI runs in manual and
  // cockpit answers every prompt itself. The icon shows the mode the CLI
  // reports, which need not be the one chosen, and the selector keeps the
  // choice. When the two part the icon turns red and the panel says why. The
  // mismatch is judged against the mode the server applied, not the pick, so
  // a switch reads as one only if the CLI is still in the old mode once the
  // server has acted. The assistant's bypass is cockpit's alone, so the CLI's
  // mode does not speak for it.
  const effectiveMode = isCockpitAgent ? permissionMode : effectivePermissionMode(permissionMode, cliPermissionMode);
  const modeMismatch = isCockpitAgent ? null : permissionModeMismatch(appliedPermissionMode, cliPermissionMode);
  const thinkingLabel = modelSelection.thinking ? (THINKING_LEVELS.find((t) => t.value === modelSelection.thinking)?.label ?? null) : null;
  const contextLabel = modelSelection.context ? CONTEXT_SIZES[modelSelection.context].label : null;

  return (
    <div
      data-input-row
      className={`border-t bg-background px-1 pt-2 pb-1 ${dragOver ? "ring-2 ring-primary ring-inset" : ""}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="mx-auto max-w-3xl">
        {btw && (
          <div className="mb-2 rounded-md border border-input bg-muted/50 p-2">
            <div className="flex items-center justify-between mb-1">
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <MessageSquare className="h-3.5 w-3.5" />
                <span>Side question</span>
              </div>
              <button onClick={onDismissBtw} className="text-muted-foreground hover:text-foreground">
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className="text-sm font-medium px-1 mb-1">{btw.question}</p>
            {btw.loading && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground px-1 py-1">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Thinking...</span>
              </div>
            )}
            {btw.error && <p className="text-xs text-destructive px-1">{btw.error}</p>}
            {btw.answer && (
              <MarkdownRender variant="lite" content={btw.answer} className="text-xs px-1 border-t pt-1 max-h-48 overflow-y-auto" />
            )}
          </div>
        )}
        {optionsOpen && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setOptionsOpen(false);
            }}
          >
            {/* One height for every tab: sized to the content, the card
                    grew and shrank as you moved between them, which reads as
                    the whole panel jumping about. The scrolling happens inside
                    the tab, not to the card. */}
            <div className="w-full max-w-xl mx-4 rounded-lg border bg-background shadow-lg overflow-hidden flex flex-col h-[min(85vh,600px)]">
              {/* Header */}
              <div className="flex items-center justify-between px-5 py-3 border-b shrink-0">
                <div className="flex items-center gap-2">
                  <Settings2 className="h-4 w-4" />
                  <h2 className="text-sm font-semibold">Session settings</h2>
                </div>
                <button
                  onClick={() => setOptionsOpen(false)}
                  className="rounded p-1 text-muted-foreground hover:text-foreground hover:bg-muted"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* Tabs, as a strip along the top. As a sidebar they took a
                      third of a phone's width, and squeezed the tab beside them
                      into scrolling sideways. */}
              <div className="flex shrink-0 gap-1 border-b px-3">
                {(
                  [
                    ["model", Brain, "Model", undefined],
                    ["runtime", Terminal, "Harness", "settings-tab-runtime"],
                    ["notifications", Bell, "Notifications", "settings-tab-notifications"],
                  ] as const
                ).map(([tab, Icon, label, testId]) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setSettingsTab(tab)}
                    data-testid={testId}
                    className={`-mb-px flex items-center gap-1.5 border-b-2 px-2.5 py-2.5 text-xs font-medium transition-colors ${
                      settingsTab === tab
                        ? "border-foreground text-foreground"
                        : "border-transparent text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    {label}
                  </button>
                ))}
              </div>

              {/* Tab content. The Model tab keeps its switch and search in
                      place and scrolls inside itself; the others scroll whole. */}
              <div className={`flex-1 min-h-0 p-4 ${settingsTab === "model" ? "flex flex-col" : "overflow-y-auto space-y-4"}`}>
                {settingsTab === "model" && (
                  <ModelSettings
                    currentModel={currentModel}
                    currentContextSize={currentContextSize}
                    thinkingLevel={thinkingLevel}
                    providers={providers}
                    allowSonnet1m={allowSonnet1m}
                    recentModels={recentModels}
                    selection={modelSelection}
                    onSelectModel={selectModel}
                    onSetModel={onSetModel}
                    onSetThinking={onSetThinking}
                  />
                )}

                {/* Runtime tab */}
                {settingsTab === "runtime" && (
                  <div className="space-y-5">
                    <div className="flex items-center gap-2">
                      <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
                      <span className="text-xs text-muted-foreground">Agent harness:</span>
                      <span className="text-xs font-medium text-foreground">Claude Code</span>
                    </div>

                    {onSetRuntime && (streamEnabled || currentRuntime === "stream") && (
                      <div className="flex items-center gap-2">
                        <Zap className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <span className="text-xs text-muted-foreground">Backend</span>
                        {streamEnabled ? (
                          <div className="ml-auto flex gap-1">
                            <button
                              onClick={() => onSetRuntime("pty")}
                              data-testid="runtime-pty"
                              className={`rounded px-2 py-0.5 text-xs transition-colors ${
                                currentRuntime === "pty"
                                  ? "bg-primary text-primary-foreground"
                                  : "bg-muted text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              PTY
                            </button>
                            <button
                              onClick={() => onSetRuntime("stream")}
                              data-testid="runtime-stream"
                              className={`rounded px-2 py-0.5 text-xs transition-colors ${
                                currentRuntime === "stream"
                                  ? "bg-primary text-primary-foreground"
                                  : "bg-muted text-muted-foreground hover:text-foreground"
                              }`}
                            >
                              Stream
                            </button>
                          </div>
                        ) : (
                          <div className="ml-auto flex items-center gap-2">
                            <span className="text-xs text-muted-foreground" data-testid="runtime-current">
                              Stream (deprecated)
                            </span>
                            <button
                              onClick={() => onSetRuntime("pty")}
                              data-testid="runtime-pty"
                              className="rounded bg-primary px-2 py-0.5 text-xs text-primary-foreground"
                            >
                              Switch to PTY
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    <button
                      onClick={() => {
                        onRestart?.();
                        setOptionsOpen(false);
                      }}
                      className="flex w-full items-center justify-center gap-2 rounded-lg border border-border px-4 py-2.5 text-xs text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Restart agent harness
                    </button>

                    <button
                      onClick={sleepSession}
                      disabled={sleeping}
                      data-testid="sleep-session"
                      className="flex w-full items-center justify-center gap-2 rounded-lg border border-border px-4 py-2.5 text-xs text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors disabled:opacity-60"
                    >
                      {sleeping ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Moon className="h-3.5 w-3.5" />}
                      Sleep now
                    </button>
                    {sleepError && (
                      <p className="text-[11px] text-destructive" role="alert">
                        {sleepError}
                      </p>
                    )}

                    {isCockpitAgent ? (
                      // The assistant stays a two-state toggle: bypass here
                      // covers its tool calls only (config writes keep their
                      // approval card), and auto never applies to it.
                      <button
                        onClick={() => onSetBypass(!bypassActive)}
                        className="flex w-full items-center justify-between rounded-lg border border-border px-4 py-3 text-xs hover:bg-muted/50 transition-colors"
                        data-testid="bypass-toggle"
                      >
                        <div className="flex items-center gap-3">
                          {bypassActive ? (
                            <ShieldOff className="h-4 w-4 text-orange-500" />
                          ) : (
                            <ShieldCheck className="h-4 w-4 text-muted-foreground" />
                          )}
                          <span className={bypassActive ? "text-orange-500 font-medium" : "text-muted-foreground"}>
                            Bypass tool prompts
                          </span>
                        </div>
                        <span
                          className={`inline-flex h-5 w-9 items-center rounded-full transition-colors shrink-0 ${
                            bypassActive ? "bg-orange-500" : "bg-muted-foreground/30"
                          }`}
                        >
                          <span
                            className={`inline-block h-4 w-4 rounded-full bg-white transition-transform shadow-sm ${
                              bypassActive ? "translate-x-4.5" : "translate-x-0.5"
                            }`}
                          />
                        </span>
                      </button>
                    ) : (
                      <div className="rounded-lg border border-border px-4 py-3">
                        <div className="mb-2 flex items-center gap-3">
                          {permissionMode === "bypass" ? (
                            <ShieldOff className="h-4 w-4 text-orange-500" />
                          ) : (
                            <ShieldCheck className="h-4 w-4 text-muted-foreground" />
                          )}
                          <span
                            className={`text-xs font-medium ${permissionMode === "bypass" ? "text-orange-500" : "text-muted-foreground"}`}
                          >
                            Permissions
                          </span>
                        </div>
                        <div className="flex gap-1" data-testid="permission-mode-selector">
                          {(["manual", "auto", "bypass"] as const)
                            .filter((m) => m !== "auto" || autoModeAvailable)
                            .map((m) => {
                              const active = permissionMode === m;
                              const label = m === "manual" ? "Manual" : m === "auto" ? "Auto" : "Bypass";
                              const activeClass = m === "bypass" ? "bg-orange-500 text-white" : "bg-primary text-primary-foreground";
                              return (
                                <button
                                  key={m}
                                  onClick={() => onSetPermissionMode(m)}
                                  data-testid={`perm-mode-${m}`}
                                  className={`flex-1 rounded px-2 py-1 text-xs transition-colors ${
                                    active ? activeClass : "bg-muted text-muted-foreground hover:text-foreground"
                                  }`}
                                >
                                  {label}
                                </button>
                              );
                            })}
                        </div>
                        <p className="mt-2 text-[11px] text-muted-foreground">
                          {permissionMode === "manual"
                            ? "Every tool call asks first."
                            : permissionMode === "auto"
                              ? "Safe steps run; risky ones are blocked until you agree in chat."
                              : "All tool calls are auto-approved."}
                        </p>
                        {modeMismatch && (
                          <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400" data-testid="permission-mode-mismatch">
                            {modeMismatch}
                          </p>
                        )}
                      </div>
                    )}

                    {!isCockpitAgent && (
                      <div className="rounded-lg border border-border px-4 py-3">
                        <button
                          type="button"
                          onClick={() =>
                            sandboxSupport?.supported && onSetSandbox({ enabled: !sandbox.enabled, allowedDomains: sandbox.allowedDomains })
                          }
                          disabled={!sandboxSupport?.supported}
                          className="flex w-full items-center justify-between text-xs disabled:opacity-60"
                          data-testid="sandbox-toggle"
                        >
                          <div className="flex items-center gap-3">
                            <Box className={`h-4 w-4 ${sandbox.enabled ? "text-emerald-500" : "text-muted-foreground"}`} />
                            <span className={sandbox.enabled ? "text-emerald-500 font-medium" : "text-muted-foreground"}>Sandbox Bash</span>
                          </div>
                          <span
                            className={`inline-flex h-5 w-9 items-center rounded-full transition-colors shrink-0 ${
                              sandbox.enabled ? "bg-emerald-500" : "bg-muted-foreground/30"
                            }`}
                          >
                            <span
                              className={`inline-block h-4 w-4 rounded-full bg-white transition-transform shadow-sm ${
                                sandbox.enabled ? "translate-x-4.5" : "translate-x-0.5"
                              }`}
                            />
                          </span>
                        </button>
                        {!sandboxSupport?.supported ? (
                          <p className="mt-2 text-[11px] text-muted-foreground">{sandboxSupport?.reason ?? "Checking sandbox support…"}</p>
                        ) : sandbox.enabled ? (
                          <div className="mt-3 space-y-1">
                            <span className="text-[11px] text-muted-foreground">Extra allowed domains for this session (one per line)</span>
                            <textarea
                              data-testid="sandbox-domains"
                              key={String(sandbox.enabled)}
                              defaultValue={(sandbox.allowedDomains ?? []).join("\n")}
                              placeholder={"github.com\n*.npmjs.org"}
                              onBlur={(e) =>
                                onSetSandbox({
                                  enabled: true,
                                  allowedDomains: e.target.value
                                    .split("\n")
                                    .map((d) => d.trim())
                                    .filter(Boolean),
                                })
                              }
                              rows={3}
                              className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-[11px] focus:outline-none focus:ring-1 focus:ring-ring"
                            />
                            <p className="text-[11px] text-muted-foreground">
                              Bash runs isolated and its commands auto-run, even in Manual. These add to the shared rules in Settings →
                              Sandbox, and changing them restarts the session.
                            </p>
                          </div>
                        ) : (
                          <p className="mt-2 text-[11px] text-muted-foreground">
                            Run Bash in an OS sandbox so commands execute without prompts.
                          </p>
                        )}
                      </div>
                    )}

                    {initData?.mcpServers && initData.mcpServers.length > 0 && (
                      <button
                        onClick={() => setMcpOpen(true)}
                        className="flex w-full items-center justify-between rounded-lg border border-border px-4 py-3 text-xs hover:bg-muted/50 transition-colors"
                      >
                        <div className="flex items-center gap-3">
                          <Plug className="h-4 w-4 text-muted-foreground" />
                          <span className="text-muted-foreground">MCP Servers</span>
                        </div>
                        <span className="flex items-center gap-1 text-muted-foreground">
                          {initData.mcpServers.filter((s) => s.status === "connected").length}/{initData.mcpServers.length}
                          <ChevronRight className="h-3 w-3" />
                        </span>
                      </button>
                    )}
                  </div>
                )}

                {/* Notifications tab: what this session sends out, and
                          through which of the configured providers. */}
                {settingsTab === "notifications" && (
                  <div data-testid="settings-notifications">
                    <SessionNotificationsSettings
                      notifications={notifications}
                      providers={notifyProviders}
                      onChange={(next) => onSetNotifications?.(next)}
                    />
                  </div>
                )}
              </div>

              {/* Footer */}
              <div className="flex items-center justify-end px-5 py-3 border-t shrink-0">
                <div className="flex gap-2">
                  <button
                    onClick={() => setOptionsOpen(false)}
                    className="px-3 py-1.5 text-xs rounded-md border border-input text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => setOptionsOpen(false)}
                    className="px-4 py-1.5 text-xs rounded-md bg-primary text-primary-foreground hover:brightness-110 transition-all"
                  >
                    Done
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
        {hasAttachments && (
          <div className="mb-1 flex gap-2 flex-wrap px-9">
            {pendingImages.map((img, i) => (
              <div key={`img-${i}`} className="relative group">
                <img
                  src={`data:${img.mediaType};base64,${img.data}`}
                  className="h-16 rounded border object-contain cursor-pointer"
                  alt=""
                  onClick={() => setPreview({ type: "image", src: `data:${img.mediaType};base64,${img.data}`, index: i })}
                />
                <button
                  onClick={() => removeImage(i)}
                  className="absolute top-0.5 right-0.5 opacity-0 group-hover:opacity-100 transition-opacity text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            {pendingDocs.map((doc, i) => (
              <div key={`doc-${i}`} className="relative group flex items-center gap-1.5 rounded border px-2 py-1 text-xs bg-muted h-16">
                <FileText className="h-4 w-4 text-red-500 shrink-0" />
                <span className="truncate max-w-[120px]">{doc.name}</span>
                <button
                  onClick={() => removeDoc(i)}
                  className="absolute top-0.5 right-0.5 opacity-0 group-hover:opacity-100 transition-opacity text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
            {pendingTextFiles.map((file, i) => (
              <div
                key={`txt-${i}`}
                className="relative group flex items-center gap-1.5 rounded border px-2 py-1 text-xs bg-muted h-16 cursor-pointer"
                onClick={() => setPreview({ type: "text", content: file.content, name: file.name, index: i })}
              >
                <FileText className="h-4 w-4 text-muted-foreground shrink-0" />
                <span className="truncate max-w-[120px]">{file.name}</span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    removeTextFile(i);
                  }}
                  className="absolute top-0.5 right-0.5 opacity-0 group-hover:opacity-100 transition-opacity text-destructive"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
        {hasQueuedMessage && (
          <button
            type="button"
            onClick={() => setQueueModalOpen(true)}
            className="mb-2 mx-9 flex items-center gap-2 rounded-md border border-dashed px-3 py-1.5 text-xs hover:bg-muted transition-colors cursor-pointer"
          >
            <MessageSquare className={`h-3.5 w-3.5 shrink-0 ${queuePaused ? "text-yellow-500" : "text-primary"}`} />
            <span className={queuePaused ? "text-yellow-500" : "text-muted-foreground"}>
              {queuedMessages?.length ?? 0} message{(queuedMessages?.length ?? 0) !== 1 ? "s" : ""} {queuePaused ? "paused" : "queued"}
            </span>
            <span className="text-muted-foreground/50 ml-auto">click to manage</span>
          </button>
        )}
        <div className="relative flex items-stretch gap-1">
          {showMenu && (
            <SlashCommandMenu
              query={query}
              selectedIndex={selectedIndex}
              onSelect={handleSelectCommand}
              cwd={cwd}
              onItemsChange={(items) => {
                slashItemsRef.current = items;
              }}
              initCommands={initData?.slashCommands}
            />
          )}
          {showMention && cwd && (
            <MentionMenu
              query={mention.query}
              cwd={cwd}
              selectedIndex={mentionSelectedIndex}
              onSelect={handleSelectMention}
              onItemsChange={(items) => {
                mentionItemsRef.current = items;
              }}
              initAgents={initData?.agents}
            />
          )}
          <input ref={fileInputRef} type="file" accept={FILE_ACCEPT} multiple onChange={handleFileInputChange} className="hidden" />
          <div className="flex flex-col items-center justify-evenly w-8 shrink-0">
            {contextUsage && <ContextIndicator usage={contextUsage} sessionId={sessionId} cwd={cwd} onCompact={onCompact} />}
            <Button
              size="icon"
              variant="ghost"
              data-testid="btn-session-settings"
              data-mode-mismatch={modeMismatch ? "true" : undefined}
              className={`h-8 w-8 ${
                modeMismatch
                  ? "text-red-500"
                  : (isCockpitAgent ? bypassActive : effectiveMode === "bypass")
                    ? "text-orange-500"
                    : effectiveMode === "auto"
                      ? "text-green-500"
                      : ""
              }`}
              onClick={() => setOptionsOpen((v) => !v)}
            >
              <Settings2 className="h-4 w-4" />
            </Button>
          </div>
          <div className="relative flex-1 mr-1">
            <textarea
              ref={textareaRef}
              data-testid="message-input"
              value={text}
              onChange={handleChange}
              onKeyDown={handleKeyDown}
              onInput={handleInput}
              onPaste={handlePaste}
              onSelect={(e) => {
                const el = e.currentTarget;
                setCaretAtEnd(el.selectionStart === el.selectionEnd && el.selectionStart === el.value.length);
                setCursorPos(el.selectionStart ?? 0);
              }}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onScroll={syncSuggestionScroll}
              onFocus={() => setInputFocused(true)}
              onBlur={() => setInputFocused(false)}
              placeholder={
                hasQueuedMessage
                  ? queuePaused
                    ? "Queue paused (send to discard, or manage in modal)"
                    : "Message queued (Esc to interrupt)"
                  : isResponding
                    ? currentRuntime === "pty"
                      ? "Message Claude while it works..."
                      : "Use /btw to nudge, or type to queue..."
                    : planMode
                      ? "Plan with Claude..."
                      : "Send a message..."
              }
              rows={2}
              className={`block w-full resize-none rounded-md border bg-background px-3 py-2 pb-7 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 overflow-y-auto scrollbar-none ${
                planMode ? "border-blue-500/50 focus-visible:ring-blue-500/50" : "border-input focus-visible:ring-ring"
              }`}
            />
            {/* Mirrors the textarea's metrics so the completion lands exactly
                where the next characters would be. The typed prefix is laid
                out but invisible; only the suggestion is painted. */}
            {suggestion && (
              <div
                ref={suggestionRef}
                aria-hidden="true"
                data-testid="prompt-suggestion"
                // A fuzzy match replaces the typed text, so the layer is opaque
                // and covers it; a prefix leaves the typed text visible and
                // paints only the rest.
                className={`pointer-events-none absolute inset-0 select-none overflow-hidden rounded-md border border-transparent px-3 py-2 pb-7 text-sm whitespace-pre-wrap break-words text-muted-foreground/60 ${
                  suggestion.prefix ? "" : "bg-background"
                }`}
              >
                {suggestion.prefix && <span className="text-transparent">{text}</span>}
                {/* Tapping the grey text accepts it, which is how a phone
                    without arrow keys or a Tab key reaches the completion. The
                    rest of the layer still passes taps through to the textarea. */}
                <span
                  data-testid="prompt-suggestion-accept"
                  className="pointer-events-auto cursor-pointer"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    acceptSuggestion(suggestion);
                  }}
                >
                  {suggestion.prefix ? suggestion.prompt.slice(text.length) : suggestion.prompt}
                </span>
              </div>
            )}
            <button
              onClick={handleFilePick}
              title="Attach file"
              className="absolute bottom-2.5 right-1.5 rounded p-1 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors disabled:opacity-50"
            >
              <Paperclip className="h-4 w-4" />
            </button>
            {/* Hugs its text, and may grow to the full width of the row less the
                paperclip: 10px in from the left, 32px short of the right. */}
            {!inputFocused && (
              <button
                type="button"
                data-testid="model-pill"
                title="Model and thinking level — click to change"
                onClick={() => setOptionsOpen(true)}
                className="absolute bottom-2.5 left-2.5 flex max-w-[calc(100%-2.625rem)] items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
              >
                <Cpu className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate">
                  {/* The provider leads only when it is not Anthropic: with several
                      providers serving the catalog, the model name alone does not
                      say which one the session runs. */}
                  {modelSelection.provider ? `${modelSelection.provider} · ${modelSelection.label}` : modelSelection.label}
                </span>
                {thinkingLabel && <span className="shrink-0 text-muted-foreground/60">· {thinkingLabel}</span>}
                {contextLabel && <span className="shrink-0 text-muted-foreground/60">· {contextLabel}</span>}
              </button>
            )}
          </div>
          <div className="flex flex-col items-center justify-center w-12 shrink-0 overflow-visible">
            {!connected ? (
              <Button size="icon" variant="ghost" className="h-8 w-8" disabled title="Connecting...">
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              </Button>
            ) : isResponding && !text.trim() && !hasAttachments ? (
              <Button size="icon" variant="destructive" className="h-8 w-8" onClick={() => onInterrupt()}>
                <Square className="h-4 w-4" />
              </Button>
            ) : (
              <Button
                size="icon"
                className="h-8 w-8 select-none [-webkit-touch-callout:none]"
                onClick={() => {
                  if (sendModePress.swallowClick()) return;
                  handleSend();
                }}
                {...sendModePress.handlers}
                disabled={!text.trim() && !hasAttachments}
                title={isResponding ? "Send (hold or right-click to send when Claude finishes)" : undefined}
                data-testid="btn-send"
              >
                <Send className="h-4 w-4" />
              </Button>
            )}
            {showPlanToggle && (
              <button
                onClick={() => onSetPlanMode(!planMode)}
                title={planMode ? "Switch to Build mode (Tab)" : "Switch to Plan mode (Tab)"}
                className={`mt-4 flex items-center gap-0.5 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                  planMode
                    ? "bg-blue-500/15 text-blue-500 hover:bg-blue-500/25"
                    : "bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground"
                }`}
              >
                {planMode ? <Eye className="h-2.5 w-2.5" /> : <Hammer className="h-2.5 w-2.5" />}
                {planMode ? "Plan" : "Build"}
              </button>
            )}
          </div>
        </div>
      </div>
      {preview?.type === "image" && (
        <ImageLightbox
          src={preview.src}
          alt="Attached picture"
          onClose={() => setPreview(null)}
          onDelete={() => {
            removeImage(preview.index);
            setPreview(null);
          }}
        />
      )}
      <Dialog open={preview?.type === "text"} onOpenChange={() => setPreview(null)} className="max-w-3xl">
        <DialogContent
          className="max-h-[80vh] overflow-auto"
          onClose={() => setPreview(null)}
          onDelete={() => {
            if (preview?.type !== "text") return;
            removeTextFile(preview.index);
            setPreview(null);
          }}
        >
          {preview?.type === "text" &&
            (() => {
              const lang = languageFromPath(preview.name);
              return lang ? (
                <CodeBlock code={preview.content} language={lang} fullHeight />
              ) : (
                <pre className="whitespace-pre-wrap text-sm font-mono">{preview.content}</pre>
              );
            })()}
        </DialogContent>
      </Dialog>
      <QueueModal
        open={queueModalOpen}
        onOpenChange={setQueueModalOpen}
        messages={queuedMessages ?? []}
        paused={queuePaused ?? false}
        onDelete={onDeleteQueued ?? (() => {})}
        onEdit={onEditQueued ?? (() => {})}
        onResume={onResumeQueue ?? (() => {})}
      />
      <SendModeModal
        open={sendModeOpen}
        onOpenChange={setSendModeOpen}
        onSendNow={() => handleSend(undefined, { keepKeyboard: true })}
        onSendAfterTurn={() => handleSend({ afterTurn: true }, { keepKeyboard: true })}
      />
      <McpStatusModal open={mcpOpen} onOpenChange={setMcpOpen} sessionId={sessionId} initData={initData} />
      <PromptHistoryModal
        open={historyOpen}
        prompts={promptHistory}
        onSelect={(prompt) => {
          setHistoryOpen(false);
          setText(prompt);
          requestAnimationFrame(() => textareaRef.current?.focus());
        }}
        onClose={() => {
          setHistoryOpen(false);
          requestAnimationFrame(() => textareaRef.current?.focus());
        }}
      />
    </div>
  );
}
