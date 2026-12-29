// Mock Anthropic Messages API server for e2e testing
//
// Speaks the SSE streaming protocol that Claude Code expects from the API.
// Each test posts a response script via POST /__script, and the server plays
// it back when Claude Code sends POST /v1/messages requests.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resetSeq, textResponse } from "./builder";
import type { TurnScript } from "./types";

export interface MockApiServer {
  readonly port: number;
  /** Set the response script for subsequent conversations */
  setScript(script: TurnScript[]): void;
  /** Return all requests received so far (for debugging) */
  getRequests(): StoredRequest[];
  /** Reset state between tests */
  reset(): void;
  /** Shut down the server */
  stop(): Promise<void>;
}

interface StoredRequest {
  timestamp: number;
  method: string;
  url: string;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

/** What sets the CLI's request for a session title apart from a turn. */
const TITLE_REQUEST = '"json_schema"';
/** The CLI asks for a title beside a turn, and asks again until it has one.
 *  Either request can arrive first, so one answered from the script takes a
 *  turn's answer. A script can have an entry of its own for it. Otherwise it
 *  gets this, an empty title, which leaves the session's name alone. */
const NO_TITLE: TurnScript = { match: TITLE_REQUEST, events: textResponse('{"title":""}') };

export function createMockApiServer(): Promise<MockApiServer> {
  return new Promise((resolve) => {
    let script: TurnScript[] = [];
    let turnIndex = 0;
    const requests: StoredRequest[] = [];

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      // CORS for test control endpoints
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, anthropic-version, anthropic-beta");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // ── Control endpoints ──────────────────────────────────────────

      if (req.method === "POST" && req.url === "/__script") {
        readBody(req).then((body) => {
          script = JSON.parse(body) as TurnScript[];
          turnIndex = 0;
          resetSeq();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, turns: script.length }));
        });
        return;
      }

      if (req.method === "GET" && req.url === "/__requests") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(requests));
        return;
      }

      if (req.method === "POST" && req.url === "/__reset") {
        script = [];
        turnIndex = 0;
        requests.length = 0;
        resetSeq();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      // ── Anthropic Messages API ──────────────────────────────────────

      // Match path-only (ignore query string) so beta flags etc. don't miss.
      const pathOnly = (req.url || "").split("?")[0];

      // Model catalog stub — on a custom base URL the CLI probes GET
      // /v1/models and treats absent ids as unavailable, which kills turns on
      // foreign (e.g. OpenRouter-style) model ids. Claim every id is known by
      // echoing a generous list including the foreign integration models.
      // Scoped to the provider-integration keys so the plain custom-provider
      // specs keep their unstubbed (404) behavior.
      const auth = String(req.headers.authorization ?? "");
      const isForeignProviderKey = auth.includes("sk-or-") || auth.includes("deepseek-integration-key");
      if (req.method === "GET" && pathOnly === "/v1/models" && isForeignProviderKey) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "mockvendor/or-test:free", display_name: "Mock OR Model", type: "model" },
              { id: "deepseek-v4-flash", display_name: "Mock DeepSeek Flash", type: "model" },
              { id: "claude-sonnet-4-6", display_name: "Mock Sonnet", type: "model" },
              { id: "claude-opus-4-8", display_name: "Mock Opus", type: "model" },
              { id: "claude-haiku-4-5-20251001", display_name: "Mock Haiku", type: "model" },
            ],
            has_more: false,
          }),
        );
        return;
      }

      // OpenAI door — the upstream side of cockpit's format proxy in zen
      // integration tests. Fixed streaming text response: translation
      // correctness is unit-tested (format-proxy.test.ts); this endpoint
      // exists to prove the CLI → proxy → upstream plumbing, so requests are
      // recorded for assertions and the reply is constant.
      //
      // One exception: a turn that asks the CLI to read an image gets a Read
      // tool call, so a spec can drive a tool that answers with a picture
      // without the mock having to script OpenAI-shaped tool calls. Only the
      // newest message is inspected, and only when the request carries tools,
      // so the follow-up turn (which holds the tool result) gets the constant
      // reply and the loop ends.
      if (req.method === "POST" && pathOnly === "/v1/chat/completions") {
        readBody(req).then((raw) => {
          requests.push({
            timestamp: Date.now(),
            method: req.method!,
            url: req.url!,
            body: raw,
            headers: req.headers as Record<string, string | string[] | undefined>,
          });

          const asked = requestedImageRead(raw);
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          if (asked) {
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-mock",
                model: "mock",
                choices: [
                  {
                    delta: {
                      role: "assistant",
                      tool_calls: [{ index: 0, id: "call_mock_read", type: "function", function: { name: "Read", arguments: "" } }],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                choices: [
                  {
                    delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ file_path: asked }) } }] },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
            );
            res.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
          } else {
            res.write(
              'data: {"id":"chatcmpl-mock","model":"mock","choices":[{"delta":{"role":"assistant","content":"Hello from zen upstream"},"finish_reason":null}]}\n\n',
            );
            res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
          }
          res.write('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":4}}\n\n');
          res.write("data: [DONE]\n\n");
          res.end();
        });
        return;
      }

      // Token counter stub — claude-code may poke this before/after a turn.
      // Returning a constant keeps things predictable for assertions.
      if (req.method === "POST" && pathOnly === "/v1/messages/count_tokens") {
        readBody(req).then(() => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ input_tokens: 0 }));
        });
        return;
      }

      if (req.method === "POST" && pathOnly === "/v1/messages") {
        // claude-code uses Authorization: Bearer when ANTHROPIC_AUTH_TOKEN is set
        // and x-api-key when ANTHROPIC_API_KEY is set. Accept either.
        const bearer = req.headers.authorization?.startsWith("Bearer ") && req.headers.authorization.slice(7).trim();
        const apiKeyHeader = req.headers["x-api-key"];
        const apiKey = typeof apiKeyHeader === "string" ? apiKeyHeader.trim() : "";
        if (!bearer && !apiKey) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { type: "authentication_error", message: "Missing API key" } }));
          return;
        }

        readBody(req).then((raw) => {
          requests.push({
            timestamp: Date.now(),
            method: req.method!,
            url: req.url!,
            body: raw,
            headers: req.headers as Record<string, string | string[] | undefined>,
          });

          if (script.length === 0) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { type: "server_error", message: "No script configured — POST /__script first" } }));
            return;
          }

          const matched = [...script, NO_TITLE].find((t) => t.match && raw.includes(t.match));
          const turns = script.filter((t) => !t.match);
          const turn = matched ?? turns[turnIndex] ?? turns[turns.length - 1];
          if (!turn) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { type: "server_error", message: "No script entry for this request" } }));
            return;
          }
          const isError = turn.events.length > 0 && turn.events[0].event === "__error__";

          if (isError) {
            const err = turn.events[0].data as {
              status: number;
              body: Record<string, unknown>;
              headers?: Record<string, string>;
            };
            res.writeHead(err.status, { "Content-Type": "application/json", ...(err.headers ?? {}) });
            res.end(JSON.stringify(err.body));
            return;
          }

          // SSE streaming response
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "Transfer-Encoding": "chunked",
          });

          let i = 0;
          function flushNext() {
            if (i >= turn.events.length) {
              res.end();
              if (!matched) turnIndex = Math.min(turnIndex + 1, script.filter((t) => !t.match).length - 1);
              return;
            }
            const ev = turn.events[i++];
            // Small delay between events to simulate streaming. The first event
            // can be held longer (turn.delayMs) to keep the turn in flight.
            const delay = i === 1 ? (turn.delayMs ?? 0) : 5;
            setTimeout(() => {
              res.write(`event: ${ev.event}\n`);
              res.write(`data: ${JSON.stringify(ev.data)}\n\n`);
              flushNext();
            }, delay);
          }
          flushNext();
        });
        return;
      }

      // ── 404 ──────────────────────────────────────────────────────────
      //
      // Log unknown requests so debugging an integration test failure shows
      // exactly which endpoint the CLI hit. Captured in requests[] too so
      // tests can assert against them.

      readBody(req).then((raw) => {
        requests.push({
          timestamp: Date.now(),
          method: req.method!,
          url: req.url!,
          body: raw,
          headers: req.headers as Record<string, string | string[] | undefined>,
        });
        if (process.env.COCKPIT_MOCK_DEBUG === "1") {
          console.log(`[mock-api] 404 ${req.method} ${req.url}`);
        }
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { type: "not_found", message: `Unknown endpoint: ${req.method} ${req.url}` } }));
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        throw new Error("Failed to start mock API server");
      }

      resolve({
        port: addr.port,
        setScript(s: TurnScript[]) {
          script = s;
          turnIndex = 0;
          resetSeq();
        },
        getRequests(): StoredRequest[] {
          return [...requests];
        },
        reset() {
          script = [];
          turnIndex = 0;
          requests.length = 0;
          resetSeq();
        },
        stop(): Promise<void> {
          return new Promise((res) => server.close(() => res()));
        },
      });
    });
  });
}

/** The path in a "read the image at <path>" turn, when the request carries
 *  tools and no tool has run yet, so the OpenAI door can answer with a Read
 *  tool call. Skipping once a tool message exists is what stops the follow-up
 *  turn (which holds the tool result) triggering another one. Null for
 *  everything else. */
function requestedImageRead(raw: string): string | null {
  let body: { tools?: unknown[]; messages?: Array<{ role?: string; content?: unknown }> };
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  const messages = body.messages ?? [];
  if (!Array.isArray(body.tools) || body.tools.length === 0) return null;
  if (messages.some((m) => m.role === "tool")) return null;
  for (const message of messages) {
    const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    const path = /read the image at (\S+)/i.exec(text)?.[1];
    if (path) return path;
  }
  return null;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
  });
}
