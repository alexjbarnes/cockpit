import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs");
vi.mock("node:os", () => ({ homedir: () => "/home/user" }));
vi.mock("node:path", async () => {
  const actual = await vi.importActual("node:path");
  return { ...actual, join: (...args: string[]) => args.join("/") };
});

describe("providers", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("returns built-in Anthropic provider when no file exists", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { getProviders } = await import("@/server/providers");
    const providers = getProviders();

    expect(providers.length).toBeGreaterThanOrEqual(1);
    const anthropic = providers.find((p) => p.id === "anthropic");
    expect(anthropic).toBeDefined();
    expect(anthropic!.isBuiltin).toBe(true);
    expect(anthropic!.models.length).toBeGreaterThan(0);
  });

  it("keeps tool search for providers whose wire can expand a reference", async () => {
    const { toolSearchEnv } = await import("@/server/providers");
    for (const id of ["anthropic", "zen", "zen-go", "groq", "gemini", "nvidia"]) {
      expect(toolSearchEnv(id), id).toEqual({});
    }
    // The anthropic passthrough providers, CommandCode's relayed models and
    // custom endpoints cannot expand a tool_reference, so they inline instead.
    for (const id of ["deepseek", "openrouter", "commandcode", "custom"]) {
      expect(toolSearchEnv(id), id).toEqual({ ENABLE_TOOL_SEARCH: "false" });
    }
  });

  // CommandCode shipped with a sync, a connect route and a proxy entry but no
  // line in the providers list, so the settings page had no card for it and
  // there was no way to connect a key. Nothing asserted the list, so this is
  // the assertion that would have caught it.
  it("lists every catalog-backed built-in, connected or not", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { getProviders } = await import("@/server/providers");
    const ids = getProviders().map((p) => p.id);

    for (const id of ["anthropic", "openrouter", "zen", "zen-go", "deepseek", "commandcode", "groq", "gemini", "nvidia"]) {
      expect(ids, `${id} must be offered in the UI`).toContain(id);
    }
  });

  it("merges custom providers with built-in Anthropic", async () => {
    const fs = await import("node:fs");
    const custom = [
      {
        id: "or-123",
        name: "OpenRouter",
        envVars: { ANTHROPIC_BASE_URL: "https://openrouter.ai/api/v1" },
        models: [{ modelId: "deepseek/deepseek-chat", displayName: "DeepSeek Chat", effortLevels: [] }],
      },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(custom));

    const { getProviders } = await import("@/server/providers");
    const providers = getProviders();

    expect(providers.length).toBe(10);
    expect(providers[0].id).toBe("anthropic");
    expect(providers[1].id).toBe("openrouter");
    expect(providers[2].id).toBe("zen");
    expect(providers[3].id).toBe("zen-go");
    expect(providers[4].id).toBe("deepseek");
    expect(providers[5].id).toBe("commandcode");
    expect(providers[6].id).toBe("groq");
    expect(providers[7].id).toBe("gemini");
    expect(providers[8].id).toBe("nvidia");
    expect(providers[9].id).toBe("or-123");
  });

  it("openrouter built-in accepts key + enabled set, derives env, and rejects deletion", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { deleteProvider, getProviders, updateProvider } = await import("@/server/providers");

    const before = getProviders().find((p) => p.id === "openrouter");
    expect(before?.isBuiltin).toBe(true);
    expect(before?.envVars).toEqual({});

    const updated = updateProvider("openrouter", {
      envVars: { ANTHROPIC_AUTH_TOKEN: "sk-or-test" },
      enabledModels: ["vendor/model:free"],
    });
    expect(updated.envVars.ANTHROPIC_BASE_URL).toBe("https://openrouter.ai/api");
    expect(updated.envVars.ANTHROPIC_AUTH_TOKEN).toBe("sk-or-test");
    // must be explicitly empty, not unset — the CLI falls back to Anthropic otherwise
    expect(updated.envVars.ANTHROPIC_API_KEY).toBe("");
    expect(updated.enabledModels).toEqual(["vendor/model:free"]);

    const written = vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string;
    expect(written).toContain("sk-or-test");
    expect(written).toContain("vendor/model:free");

    expect(() => deleteProvider("openrouter")).toThrow(/built-in/);
  });

  it("zen built-in stores key + models, exposes proxy upstream, and rejects deletion", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { deleteProvider, getProviders, resolveProxyUpstream, updateProvider } = await import("@/server/providers");

    const before = getProviders().find((p) => p.id === "zen");
    expect(before?.isBuiltin).toBe(true);
    expect(before?.envVars).toEqual({});
    expect(resolveProxyUpstream("zen")).toBeNull();
    expect(resolveProxyUpstream("other")).toBeNull();

    const zenEntry = [
      {
        id: "zen",
        name: "OpenCode Zen",
        isBuiltin: true,
        envVars: { OPENCODE_API_KEY: "zk-1" },
        models: [{ modelId: "opencode/gpt-5.5", displayName: "opencode/gpt-5.5", effortLevels: [], contextSizes: [] }],
        enabledModels: ["opencode/gpt-5.5"],
      },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(zenEntry));

    const upstream = resolveProxyUpstream("zen");
    expect(upstream).toEqual({
      baseUrl: "https://opencode.ai/zen/v1",
      apiKey: "zk-1",
      modelIds: ["opencode/gpt-5.5"],
      effortByModel: {},
      supportsImageInputByModel: {},
    });

    const updated = updateProvider("zen", { enabledModels: [] });
    expect(updated.id).toBe("zen");
    // without a running proxy in this graph only the connected marker shows
    expect(updated.envVars.OPENCODE_API_KEY).toBe("zk-1");
    expect(updated.envVars.ANTHROPIC_BASE_URL).toBeUndefined();

    expect(() => deleteProvider("zen")).toThrow(/built-in/);
  });

  it("marks a model that cannot take images on the proxy upstream", async () => {
    const fs = await import("node:fs");
    const { resolveProxyUpstream } = await import("@/server/providers");
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify([
        {
          id: "zen",
          name: "OpenCode Zen",
          isBuiltin: true,
          envVars: { OPENCODE_API_KEY: "zk-1" },
          models: [
            { modelId: "text-only/model", displayName: "text-only/model", supportsImageInput: false, contextSizes: [] },
            { modelId: "sees/model", displayName: "sees/model", supportsImageInput: true, contextSizes: [] },
          ],
          enabledModels: [],
        },
      ]),
    );

    // Only the false is listed, so a model whose capability is unknown keeps
    // being sent images the way it always was.
    expect(resolveProxyUpstream("zen")?.supportsImageInputByModel).toEqual({ "text-only/model": false });
  });

  it("syncZenModels stores models, enables all on first connect, and stamps syncedAt", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("models.dev")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              opencode: {
                models: {
                  "gpt-5.5": {
                    name: "GPT-5.5",
                    cost: { input: 5, output: 30 },
                    limit: { context: 1050000 },
                    tool_call: true,
                    reasoning: true,
                    modalities: { input: ["text", "image"] },
                  },
                  "big-pickle": { name: "Big Pickle", cost: { input: 0, output: 0 }, limit: { context: 200000 }, tool_call: true },
                },
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: "gpt-5.5" }, { id: "big-pickle" }, { id: "nemotron-3-ultra-free" }] }),
        };
      }) as unknown as typeof fetch,
    );

    const { syncZenModels } = await import("@/server/providers");
    const result = await syncZenModels("zk-9");
    expect(result).toEqual({ ok: true, modelCount: 3 });

    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const zen = written.find((p: { id: string }) => p.id === "zen");
    expect(zen.envVars.OPENCODE_API_KEY).toBe("zk-9");
    expect(zen.enabledModels).toEqual(["gpt-5.5", "big-pickle", "nemotron-3-ultra-free"]);

    const byId = Object.fromEntries(zen.models.map((m: { modelId: string }) => [m.modelId, m]));
    // enriched from models.dev: pricing per M, raw context, capability flags
    expect(byId["gpt-5.5"]).toMatchObject({
      displayName: "GPT-5.5",
      pricing: { inPerM: 5, outPerM: 30 },
      contextLength: 1050000,
      free: false,
      supportsTools: true,
      supportsReasoning: true,
      supportsImageInput: true,
    });
    // zero cost marks free even without the "-free" suffix (big-pickle)
    expect(byId["big-pickle"]).toMatchObject({ free: true, pricing: { inPerM: 0, outPerM: 0 } });
    // no models.dev entry: the "-free" suffix is the fallback signal
    expect(byId["nemotron-3-ultra-free"]).toMatchObject({ free: true });
    expect(byId["nemotron-3-ultra-free"].pricing).toBeUndefined();
    expect(typeof zen.syncedAt).toBe("number");
    vi.unstubAllGlobals();
  });

  it("syncZenModels keyless refreshes the list without enabling models or storing a key", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes("models.dev")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              opencode: {
                models: {
                  "deepseek-v4-flash-free": {
                    name: "DeepSeek V4 Flash Free",
                    cost: { input: 0, output: 0 },
                    reasoning: true,
                    reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["high", "max", "bogus"] }],
                  },
                },
              },
            }),
          };
        }
        // the public zen list gets no Authorization header without a key
        expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "deepseek-v4-flash-free" }] }) };
      }) as unknown as typeof fetch,
    );

    const { syncZenModels } = await import("@/server/providers");
    const result = await syncZenModels();
    expect(result).toEqual({ ok: true, modelCount: 1 });

    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const zen = written.find((p: { id: string }) => p.id === "zen");
    expect(zen.envVars.OPENCODE_API_KEY).toBeUndefined();
    expect(zen.enabledModels).toEqual([]);
    // models.dev reasoning_options land as effortLevels, unknown values dropped
    expect(zen.models[0].effortLevels).toEqual(["high", "max"]);
    vi.unstubAllGlobals();
  });

  it("go built-in stores key + models, exposes proxy upstream, and rejects deletion", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { deleteProvider, getProviders, resolveProxyUpstream, updateProvider } = await import("@/server/providers");

    const before = getProviders().find((p) => p.id === "zen-go");
    expect(before?.isBuiltin).toBe(true);
    expect(before?.envVars).toEqual({});
    expect(resolveProxyUpstream("zen-go")).toBeNull();

    const goEntry = [
      {
        id: "zen-go",
        name: "OpenCode Go",
        isBuiltin: true,
        envVars: { OPENCODE_GO_API_KEY: "zgk-1" },
        models: [{ modelId: "grok-code-fast-2", displayName: "grok-code-fast-2", effortLevels: [], contextSizes: [] }],
        enabledModels: ["grok-code-fast-2"],
      },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(goEntry));

    const upstream = resolveProxyUpstream("zen-go");
    expect(upstream).toEqual({
      baseUrl: "https://opencode.ai/zen/go/v1",
      apiKey: "zgk-1",
      modelIds: ["grok-code-fast-2"],
      effortByModel: {},
      supportsImageInputByModel: {},
    });

    const updated = updateProvider("zen-go", { enabledModels: [] });
    expect(updated.id).toBe("zen-go");
    // without a running proxy in this graph only the connected marker shows
    expect(updated.envVars.OPENCODE_GO_API_KEY).toBe("zgk-1");
    expect(updated.envVars.ANTHROPIC_BASE_URL).toBeUndefined();

    expect(() => deleteProvider("zen-go")).toThrow(/built-in/);
  });

  it("syncGoModels stores models, enables all on first connect, and stamps syncedAt", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("models.dev")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              "opencode-go": {
                models: {
                  "grok-code-fast-2": {
                    name: "Grok Code Fast 2",
                    cost: { input: 0.2, output: 1.5, cache_read: 0.02 },
                    limit: { context: 256000 },
                    tool_call: true,
                    reasoning: false,
                  },
                  "big-pickle-lite": {
                    name: "Big Pickle Lite",
                    cost: { input: 0, output: 0 },
                    limit: { context: 128000 },
                    tool_call: true,
                  },
                },
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: "grok-code-fast-2" }, { id: "big-pickle-lite" }, { id: "mimo-v2.5-free" }] }),
        };
      }) as unknown as typeof fetch,
    );

    const { syncGoModels } = await import("@/server/providers");
    const result = await syncGoModels("zgk-9");
    expect(result).toEqual({ ok: true, modelCount: 3 });

    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const go = written.find((p: { id: string }) => p.id === "zen-go");
    expect(go.envVars.OPENCODE_GO_API_KEY).toBe("zgk-9");
    expect(go.enabledModels).toEqual(["grok-code-fast-2", "big-pickle-lite", "mimo-v2.5-free"]);

    const byId = Object.fromEntries(go.models.map((m: { modelId: string }) => [m.modelId, m]));
    // enriched from models.dev's "opencode-go" key: pricing per M, raw context, capability flags
    expect(byId["grok-code-fast-2"]).toMatchObject({
      displayName: "Grok Code Fast 2",
      // cache_read rides along so the spend estimate prices cache hits at
      // their own rate rather than the input rate
      pricing: { inPerM: 0.2, outPerM: 1.5, cacheReadPerM: 0.02 },
      contextLength: 256000,
      free: false,
      supportsTools: true,
    });
    // zero cost marks free even without the "-free" suffix
    expect(byId["big-pickle-lite"]).toMatchObject({ free: true, pricing: { inPerM: 0, outPerM: 0 } });
    // no models.dev entry: the "-free" suffix is the fallback signal
    expect(byId["mimo-v2.5-free"]).toMatchObject({ free: true });
    expect(byId["mimo-v2.5-free"].pricing).toBeUndefined();
    expect(typeof go.syncedAt).toBe("number");
    vi.unstubAllGlobals();
  });

  it("syncGoModels keyless refreshes the list without enabling models or storing a key", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes("models.dev")) {
          return { ok: true, status: 200, json: async () => ({ "opencode-go": { models: {} } }) };
        }
        // the public go list gets no Authorization header without a key
        expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "kimi-k3" }] }) };
      }) as unknown as typeof fetch,
    );

    const { syncGoModels } = await import("@/server/providers");
    const result = await syncGoModels();
    expect(result).toEqual({ ok: true, modelCount: 1 });

    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const go = written.find((p: { id: string }) => p.id === "zen-go");
    expect(go.envVars.OPENCODE_GO_API_KEY).toBeUndefined();
    expect(go.enabledModels).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("syncGoModels reports a non-OK models fetch as a failure without touching storage", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch);

    const { syncGoModels } = await import("@/server/providers");
    expect(await syncGoModels("zgk-1")).toEqual({ ok: false, error: "Could not reach OpenCode Go (HTTP 503)" });
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("syncGoModels reports an empty model list as a failure", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })) as unknown as typeof fetch);

    const { syncGoModels } = await import("@/server/providers");
    expect(await syncGoModels()).toEqual({ ok: false, error: "OpenCode Go returned an empty model list" });
    vi.unstubAllGlobals();
  });

  it("the three free-tier built-ins store a key, expose a proxy upstream, and reject deletion", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { deleteProvider, getProviders, resolveProxyUpstream } = await import("@/server/providers");

    const entry = [
      {
        id: "groq",
        name: "Groq",
        isBuiltin: true,
        envVars: { GROQ_API_KEY: "gsk-1" },
        models: [{ modelId: "gpt-oss-120b", displayName: "gpt-oss-120b", effortLevels: [] }],
        enabledModels: ["gpt-oss-120b"],
      },
      {
        id: "gemini",
        name: "Google AI Studio (Gemini)",
        isBuiltin: true,
        envVars: { GEMINI_API_KEY: "gm-1" },
        models: [{ modelId: "gemini-3.8-flash", displayName: "gemini-3.8-flash", effortLevels: [] }],
        enabledModels: [],
      },
      {
        id: "nvidia",
        name: "NVIDIA NIM",
        isBuiltin: true,
        envVars: { NVIDIA_NIM_API_KEY: "nvapi-1" },
        models: [{ modelId: "moonshotai/kimi-k3", displayName: "kimi-k3", effortLevels: [] }],
        enabledModels: [],
      },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(entry));

    for (const p of getProviders()) {
      if (["groq", "gemini", "nvidia"].includes(p.id)) expect(p.isBuiltin, p.id).toBe(true);
    }
    expect(resolveProxyUpstream("groq")?.baseUrl).toBe("https://api.groq.com/openai/v1");
    expect(resolveProxyUpstream("groq")?.apiKey).toBe("gsk-1");
    expect(resolveProxyUpstream("gemini")?.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(resolveProxyUpstream("nvidia")?.baseUrl).toBe("https://integrate.api.nvidia.com/api/v1".replace("/api/v1", "/v1"));

    expect(() => deleteProvider("groq")).toThrow(/built-in/);
    expect(() => deleteProvider("gemini")).toThrow(/built-in/);
    expect(() => deleteProvider("nvidia")).toThrow(/built-in/);
  });

  it("syncGroqModels stores the key, the models and the enabled set from one connect", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes("models.dev")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              groq: {
                models: {
                  "gpt-oss-120b": { name: "GPT OSS 120B", cost: { input: 0, output: 0 }, limit: { context: 131072 }, tool_call: true },
                },
              },
            }),
          };
        }
        expect(String(url)).toBe("https://api.groq.com/openai/v1/models");
        expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBe("Bearer gsk-9");
        return { ok: true, status: 200, json: async () => ({ data: [{ id: "gpt-oss-120b" }, { id: "llama-3.3-70b-versatile" }] }) };
      }) as unknown as typeof fetch,
    );

    const { syncGroqModels } = await import("@/server/providers");
    const result = await syncGroqModels("gsk-9");
    expect(result).toEqual({ ok: true, modelCount: 2 });

    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const groq = written.find((p: { id: string }) => p.id === "groq");
    expect(groq.envVars.GROQ_API_KEY).toBe("gsk-9");
    expect(groq.enabledModels).toEqual(["gpt-oss-120b", "llama-3.3-70b-versatile"]);
    const byId = Object.fromEntries(groq.models.map((m: { modelId: string }) => [m.modelId, m]));
    // zero cost on both sides marks a free model, which is the point of this one
    expect(byId["gpt-oss-120b"]).toMatchObject({ displayName: "GPT OSS 120B", free: true, contextLength: 131072, supportsTools: true });
    vi.unstubAllGlobals();
  });

  it("syncGeminiModels keeps Google's chat models and drops its embedding and media ids", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("models.dev")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              google: {
                models: {
                  "gemini-3.8-flash": {
                    name: "Gemini 3.8 Flash",
                    cost: { input: 0.1, output: 0.4 },
                    limit: { context: 1048576 },
                    tool_call: true,
                  },
                  "text-embedding-005": { name: "Embedding 005", cost: { input: 0.01, output: 0 } },
                },
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: "gemini-3.8-flash" },
              { id: "gemini-3.1-pro-preview" },
              { id: "imagen-4.0-generate" },
              { id: "gemini-embedding-001" },
              { id: "gemini-3.5-live-translate-preview" },
              { id: "gemini-2.5-computer-use-preview-10-2025" },
            ],
          }),
        };
      }) as unknown as typeof fetch,
    );

    const { syncGeminiModels } = await import("@/server/providers");
    const result = await syncGeminiModels("gm-9");
    // The chat models survive, previews included; the embedding, image, Live
    // API and computer-use ids do not, because none of them answers
    // /chat/completions.
    expect(result).toEqual({ ok: true, modelCount: 2 });

    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const gemini = written.find((p: { id: string }) => p.id === "gemini");
    expect(gemini.models.map((m: { modelId: string }) => m.modelId)).toEqual(["gemini-3.8-flash", "gemini-3.1-pro-preview"]);
    vi.unstubAllGlobals();
  });

  it("syncGeminiModels keyless still browses Google's catalog, and an empty one is a failure", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("models.dev")) {
          return { ok: true, status: 200, json: async () => ({ google: { models: { "gemini-2.5-pro": { name: "Gemini 2.5 Pro" } } } }) };
        }
        return { ok: true, status: 200, json: async () => ({ data: [] }) };
      }) as unknown as typeof fetch,
    );

    const { syncGeminiModels } = await import("@/server/providers");
    // The compat list is empty without a key, so the models.dev list carries
    // the browsable catalog, and nothing is enabled before a connect.
    expect(await syncGeminiModels()).toEqual({ ok: true, modelCount: 1 });
    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const gemini = written.find((p: { id: string }) => p.id === "gemini");
    expect(gemini.envVars.GEMINI_API_KEY).toBeUndefined();
    expect(gemini.enabledModels).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("keeps chat models and drops Groq's audio, speech and classifier ids", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("models.dev")) {
          return { ok: true, status: 200, json: async () => ({ groq: { models: {} } }) };
        }
        // The shape Groq really returns for an account: a handful of chat
        // models among whisper, speech and prompt-guard ids.
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: "meta-llama/llama-prompt-guard-2-22m" },
              { id: "whisper-large-v3" },
              { id: "canopylabs/orpheus-v1-english" },
              { id: "openai/gpt-oss-20b" },
              { id: "qwen/qwen3.8-27b" },
              { id: "openai/gpt-oss-120b" },
              { id: "meta-llama/llama-4-maverick-17b-128e-instruct" },
            ],
          }),
        };
      }) as unknown as typeof fetch,
    );

    const { syncGroqModels } = await import("@/server/providers");
    expect(await syncGroqModels("gsk-1")).toEqual({ ok: true, modelCount: 4 });

    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const groq = written.find((p: { id: string }) => p.id === "groq");
    expect(groq.models.map((m: { modelId: string }) => m.modelId)).toEqual([
      "openai/gpt-oss-20b",
      "qwen/qwen3.8-27b",
      "openai/gpt-oss-120b",
      "meta-llama/llama-4-maverick-17b-128e-instruct",
    ]);
    vi.unstubAllGlobals();
  });

  it("keeps chat models and drops NVIDIA's embedding, video and TTS ids", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("models.dev")) {
          return { ok: true, status: 200, json: async () => ({ nvidia: { models: {} } }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: "nvidia/nv-embed-v1" },
              { id: "nvidia/llama-nemotron-rerank-vl-1b-v2" },
              { id: "nvidia/cosmos-predict1-5b" },
              { id: "nvidia/magpie-tts-zeroshot" },
              { id: "meta/llama-guard-4-12b" },
              { id: "moonshotai/kimi-k3" },
              { id: "deepseek-ai/deepseek-v4-pro" },
              { id: "meta/llama-3.2-90b-vision-instruct" },
            ],
          }),
        };
      }) as unknown as typeof fetch,
    );

    const { syncNvidiaModels } = await import("@/server/providers");
    expect(await syncNvidiaModels("nvapi-1")).toEqual({ ok: true, modelCount: 3 });

    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const nvidia = written.find((p: { id: string }) => p.id === "nvidia");
    expect(nvidia.models.map((m: { modelId: string }) => m.modelId)).toEqual([
      "moonshotai/kimi-k3",
      "deepseek-ai/deepseek-v4-pro",
      // a vision-language chat model is still a chat model
      "meta/llama-3.2-90b-vision-instruct",
    ]);
    vi.unstubAllGlobals();
  });

  it("a key the provider refuses is reported as rejected, not as a transport failure", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    const never = vi.fn(async (url: string) => {
      if (String(url).includes("models.dev")) return { ok: true, status: 200, json: async () => ({ nvidia: { models: {} } }) };
      return { ok: false, status: 401, json: async () => ({}) };
    });
    vi.stubGlobal("fetch", never as unknown as typeof fetch);

    const { syncNvidiaModels } = await import("@/server/providers");
    expect(await syncNvidiaModels("nvapi-bad")).toEqual({ ok: false, error: "NVIDIA NIM rejected the API key", rejected: true });

    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch);
    expect(await syncNvidiaModels("nvapi-1")).toEqual({ ok: false, error: "Could not reach NVIDIA NIM (HTTP 503)" });
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("a sync that cannot reach anything surfaces the transport error", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    );

    // With a key: models.dev's own failure is swallowed into an empty catalog
    // (a sync without one can browse from models.dev alone), so the throw this
    // case is about has to come from the provider's authenticated list.
    const { syncGroqModels } = await import("@/server/providers");
    expect(await syncGroqModels("gsk-1")).toEqual({ ok: false, error: "network down" });
    vi.unstubAllGlobals();
  });

  it("syncGoModels surfaces a network throw as a failure", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    );

    const { syncGoModels } = await import("@/server/providers");
    expect(await syncGoModels()).toEqual({ ok: false, error: "network down" });
    vi.unstubAllGlobals();
  });

  it("syncDeepSeekModels validates the key against the live list and enriches from models.dev", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes("models.dev")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            deepseek: {
              models: {
                "deepseek-v4-flash": {
                  name: "DeepSeek V4 Flash",
                  cost: { input: 0.14, output: 0.28 },
                  limit: { context: 1000000 },
                  tool_call: true,
                  reasoning: true,
                  reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["high", "max"] }],
                },
                "deepseek-chat": { name: "DeepSeek Chat", cost: { input: 0.14, output: 0.28 } },
              },
            },
          }),
        };
      }
      expect(String(url)).toBe("https://api.deepseek.com/v1/models");
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.Authorization).toBe("Bearer dsk-1");
      // The live authed list is the source of truth: only what the key can run.
      return { ok: true, status: 200, json: async () => ({ data: [{ id: "deepseek-v4-flash" }, { id: "deepseek-v4-pro" }] }) };
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    const { syncDeepSeekModels } = await import("@/server/providers");
    const result = await syncDeepSeekModels("dsk-1");
    expect(result).toEqual({ ok: true, modelCount: 2 });

    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const ds = written.find((p: { id: string }) => p.id === "deepseek");
    expect(ds.envVars.DEEPSEEK_API_KEY).toBe("dsk-1");
    expect(ds.enabledModels).toEqual(["deepseek-v4-flash", "deepseek-v4-pro"]);
    const byId = Object.fromEntries(ds.models.map((m: { modelId: string }) => [m.modelId, m]));
    expect(byId["deepseek-v4-flash"]).toMatchObject({
      displayName: "DeepSeek V4 Flash",
      pricing: { inPerM: 0.14, outPerM: 0.28 },
      contextLength: 1000000,
      effortLevels: ["high", "max"],
      supportsReasoning: true,
    });
    // live-only id with no models.dev entry stays bare
    expect(byId["deepseek-v4-pro"].pricing).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("syncDeepSeekModels rejects a bad key and falls back to models.dev keyless", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");
    const meta = {
      ok: true,
      status: 200,
      json: async () => ({ deepseek: { models: { "deepseek-v4-flash": { name: "DeepSeek V4 Flash" } } } }),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("models.dev") ? meta : { ok: false, status: 401, json: async () => ({}) },
      ) as unknown as typeof fetch,
    );

    const { syncDeepSeekModels } = await import("@/server/providers");
    expect(await syncDeepSeekModels("bad-key")).toEqual({ ok: false, error: "DeepSeek rejected the API key", rejected: true });

    // Keyless: no live-list call is made, the models.dev catalog is the list,
    // and nothing gets enabled.
    const keyless = await syncDeepSeekModels();
    expect(keyless).toEqual({ ok: true, modelCount: 1 });
    const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
    const ds = written.find((p: { id: string }) => p.id === "deepseek");
    expect(ds.enabledModels).toEqual([]);
    expect(ds.envVars.DEEPSEEK_API_KEY).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it("deepseek built-in derives passthrough env and an anthropic-wire proxy upstream", async () => {
    const fs = await import("node:fs");
    const storedEntries = JSON.stringify([
      {
        id: "deepseek",
        name: "DeepSeek",
        isBuiltin: true,
        envVars: { DEEPSEEK_API_KEY: "dsk-9" },
        models: [{ modelId: "deepseek-v4-flash", displayName: "Flash", effortLevels: ["high", "max"], contextSizes: [] }],
        enabledModels: ["deepseek-v4-flash"],
      },
      {
        id: "zen",
        name: "OpenCode Zen",
        isBuiltin: true,
        envVars: { OPENCODE_API_KEY: "zk-1" },
        models: [
          { modelId: "gpt-5.5", displayName: "GPT-5.5", effortLevels: ["low", "medium", "high"], contextSizes: [] },
          { modelId: "big-pickle", displayName: "Big Pickle", effortLevels: [], contextSizes: [] },
        ],
        enabledModels: [],
      },
    ]);
    vi.mocked(fs.readFileSync).mockReturnValue(storedEntries);

    const { getProvider, resolveProxyUpstream } = await import("@/server/providers");
    const ds = getProvider("deepseek");
    // No proxy is active in this graph: direct Anthropic-door fallback, with
    // the stored key doubling as the CLI's own auth token.
    expect(ds?.envVars.ANTHROPIC_BASE_URL).toBe("https://api.deepseek.com/anthropic");
    expect(ds?.envVars.ANTHROPIC_AUTH_TOKEN).toBe("dsk-9");
    expect(ds?.envVars.ANTHROPIC_API_KEY).toBe("");
    expect(ds?.envVars.DEEPSEEK_API_KEY).toBe("dsk-9");

    const upstream = resolveProxyUpstream("deepseek");
    expect(upstream).toMatchObject({
      baseUrl: "https://api.deepseek.com/anthropic",
      apiKey: "dsk-9",
      wireFormat: "anthropic",
      modelIds: ["deepseek-v4-flash"],
    });

    // Zen (openai wire) carries per-model effort levels for the proxy's
    // reasoning_effort mapping; effort-less models are omitted.
    const zenUpstream = resolveProxyUpstream("zen");
    expect(zenUpstream?.effortByModel).toEqual({ "gpt-5.5": ["low", "medium", "high"] });
  });

  it("getDeepSeekBalance parses balance_infos, caches, and is null without a key", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    const providers = await import("@/server/providers");
    expect(await providers.getDeepSeekBalance()).toBeNull();

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify([{ id: "deepseek", isBuiltin: true, envVars: { DEEPSEEK_API_KEY: "dsk" }, models: [] }]),
    );
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.deepseek.com/user/balance");
      const headers = init?.headers as Record<string, string> | undefined;
      expect(headers?.Authorization).toBe("Bearer dsk");
      return {
        ok: true,
        status: 200,
        json: async () => ({
          is_available: true,
          balance_infos: [{ currency: "USD", total_balance: "1.65", granted_balance: "0.50", topped_up_balance: "1.15" }],
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock as unknown as typeof fetch);

    expect(await providers.getDeepSeekBalance()).toEqual({
      currency: "USD",
      totalBalance: 1.65,
      grantedBalance: 0.5,
      toppedUpBalance: 1.15,
    });
    // 60s cache: the second read serves the snapshot without refetching
    expect(await providers.getDeepSeekBalance()).toEqual(expect.objectContaining({ totalBalance: 1.65 }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("openrouter routes through the format proxy when it is active, direct otherwise", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify([
        {
          id: "openrouter",
          name: "OpenRouter",
          isBuiltin: true,
          models: [],
          envVars: { ANTHROPIC_AUTH_TOKEN: "sk-or-x" },
          enabledModels: [],
        },
      ]),
    );

    const { getActiveFormatProxy, setActiveFormatProxy } = await import("@/server/format-proxy");
    const { getProviders, resolveProxyUpstream } = await import("@/server/providers");

    const direct = getProviders().find((p) => p.id === "openrouter");
    expect(direct?.envVars.ANTHROPIC_BASE_URL).toBe("https://openrouter.ai/api");

    setActiveFormatProxy({ isRunning: true, getUrl: (id: string) => `http://127.0.0.1:9999/${id}` } as unknown as ReturnType<
      typeof getActiveFormatProxy
    > & { isRunning: boolean });
    // cache is mtime-gated; force a rebuild by re-importing fresh state
    vi.resetModules();
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify([
        {
          id: "openrouter",
          name: "OpenRouter",
          isBuiltin: true,
          models: [],
          envVars: { ANTHROPIC_AUTH_TOKEN: "sk-or-x" },
          enabledModels: [],
        },
      ]),
    );
    const fresh = await import("@/server/providers");
    const proxied = fresh.getProviders().find((p) => p.id === "openrouter");
    expect(proxied?.envVars.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:9999/openrouter");
    // the CLI keeps authenticating with the real key; the proxy only relays
    expect(proxied?.envVars.ANTHROPIC_AUTH_TOKEN).toBe("sk-or-x");

    const up = fresh.resolveProxyUpstream("openrouter");
    expect(up).toMatchObject({ baseUrl: "https://openrouter.ai/api", apiKey: "sk-or-x", wireFormat: "anthropic" });
    expect(resolveProxyUpstream("openrouter")).toMatchObject({ wireFormat: "anthropic" });
  });

  it("go built-in exposes the proxy URL and placeholder auth token when the format proxy is active", async () => {
    const fs = await import("node:fs");
    const goEntry = () =>
      JSON.stringify([{ id: "zen-go", name: "OpenCode Go", isBuiltin: true, envVars: { OPENCODE_GO_API_KEY: "zgk-1" }, models: [] }]);
    vi.mocked(fs.readFileSync).mockReturnValue(goEntry());

    const { getActiveFormatProxy, setActiveFormatProxy } = await import("@/server/format-proxy");
    setActiveFormatProxy({ isRunning: true, getUrl: (id: string) => `http://127.0.0.1:9999/${id}` } as unknown as ReturnType<
      typeof getActiveFormatProxy
    > & { isRunning: boolean });
    // cache is mtime-gated; force a rebuild by re-importing fresh state
    vi.resetModules();
    vi.mocked(fs.readFileSync).mockReturnValue(goEntry());

    const fresh = await import("@/server/providers");
    const go = fresh.getProviders().find((p) => p.id === "zen-go");
    expect(go?.envVars.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:9999/zen-go");
    // the CLI authenticates to the local proxy with a placeholder; the proxy
    // itself injects the real stored key upstream, so the CLI never sees it.
    expect(go?.envVars.ANTHROPIC_AUTH_TOKEN).toBe("cockpit-format-proxy");
    expect(go?.envVars.ANTHROPIC_API_KEY).toBe("");
    expect(go?.envVars.OPENCODE_GO_API_KEY).toBe("zgk-1");
  });

  it("openRouterModelEnv pins every default-model slot", async () => {
    const { openRouterModelEnv } = await import("@/server/providers");
    expect(openRouterModelEnv("vendor/main:free")).toEqual({
      ANTHROPIC_DEFAULT_OPUS_MODEL: "vendor/main:free",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "vendor/main:free",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "vendor/main:free",
      CLAUDE_CODE_SUBAGENT_MODEL: "vendor/main:free",
    });
    expect(openRouterModelEnv("vendor/main", "vendor/small:free")).toMatchObject({
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "vendor/small:free",
      CLAUDE_CODE_SUBAGENT_MODEL: "vendor/small:free",
    });
  });

  it("resolveProviderModel finds Anthropic model", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { resolveProviderModel } = await import("@/server/providers");
    const result = resolveProviderModel("claude-opus-4-7");

    expect(result).not.toBeNull();
    expect(result!.provider.id).toBe("anthropic");
    expect(result!.model.modelId).toBe("claude-opus-4-7");
  });

  it("resolveProviderModel finds custom provider model", async () => {
    const fs = await import("node:fs");
    const custom = [
      {
        id: "or-123",
        name: "OpenRouter",
        envVars: {},
        models: [{ modelId: "deepseek/deepseek-chat", displayName: "DeepSeek Chat", effortLevels: [] }],
      },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(custom));

    const { resolveProviderModel } = await import("@/server/providers");
    const result = resolveProviderModel("deepseek/deepseek-chat");

    expect(result).not.toBeNull();
    expect(result!.provider.id).toBe("or-123");
    expect(result!.model.displayName).toBe("DeepSeek Chat");
  });

  it("resolveProviderModel returns null for unknown model", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { resolveProviderModel } = await import("@/server/providers");
    expect(resolveProviderModel("nonexistent-model")).toBeNull();
  });

  it("resolveProviderModel prefers Anthropic for duplicate model IDs", async () => {
    const fs = await import("node:fs");
    const custom = [
      {
        id: "proxy-1",
        name: "My Proxy",
        envVars: { ANTHROPIC_BASE_URL: "http://localhost:8080" },
        models: [{ modelId: "claude-opus-4-7", displayName: "Proxied Opus", effortLevels: [] }],
      },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(custom));

    const { resolveProviderModel } = await import("@/server/providers");
    const result = resolveProviderModel("claude-opus-4-7");

    expect(result!.provider.id).toBe("anthropic");
  });

  it("resolveProviderModel supports qualified providerId:modelId form", async () => {
    const fs = await import("node:fs");
    const custom = [
      {
        id: "proxy-1",
        name: "My Proxy",
        envVars: { ANTHROPIC_BASE_URL: "http://localhost:8080" },
        models: [{ modelId: "claude-opus-4-7", displayName: "Proxied Opus", effortLevels: [] }],
      },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(custom));

    const { resolveProviderModel } = await import("@/server/providers");
    const result = resolveProviderModel("proxy-1:claude-opus-4-7");

    expect(result).not.toBeNull();
    expect(result!.provider.id).toBe("proxy-1");
  });

  it("resolveProviderModel strips a legacy context suffix from a qualified model", async () => {
    const fs = await import("node:fs");
    const custom = [
      {
        id: "ds-1",
        name: "Deepseek",
        envVars: {},
        models: [{ modelId: "deepseek-v4-pro", displayName: "Deepseek V4 Pro", effortLevels: [], contextSizes: ["200k", "1m"] }],
      },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(custom));

    const { resolveProviderModel } = await import("@/server/providers");
    // A job whose stored model still carries the legacy "[1m]" suffix must
    // resolve to the cleaned provider model.
    const result = resolveProviderModel("ds-1:deepseek-v4-pro[1m]");

    expect(result).not.toBeNull();
    expect(result!.provider.id).toBe("ds-1");
    expect(result!.model.modelId).toBe("deepseek-v4-pro");
  });

  it("addProvider generates UUID and persists", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");

    const { addProvider } = await import("@/server/providers");
    const provider = addProvider({
      name: "Test",
      envVars: {},
      models: [],
    });

    expect(provider.id).toBeTruthy();
    expect(provider.name).toBe("Test");
    expect(fs.writeFileSync).toHaveBeenCalled();
  });

  it("deleteProvider throws for built-in provider", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { deleteProvider } = await import("@/server/providers");
    expect(() => deleteProvider("anthropic")).toThrow();
  });

  it("updateProvider modifies and persists", async () => {
    const fs = await import("node:fs");
    const custom = [{ id: "p-1", name: "Old", envVars: {}, models: [] }];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(custom));
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");

    const { updateProvider } = await import("@/server/providers");
    const result = updateProvider("p-1", { name: "New" });
    expect(result.name).toBe("New");
    expect(result.id).toBe("p-1");
    expect(fs.writeFileSync).toHaveBeenCalled();
  });

  it("updateProvider throws for built-in provider", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { updateProvider } = await import("@/server/providers");
    expect(() => updateProvider("anthropic", { name: "X" })).toThrow("Cannot modify built-in");
  });

  it("updateProvider throws for unknown provider", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { updateProvider } = await import("@/server/providers");
    expect(() => updateProvider("nonexistent", { name: "X" })).toThrow("Provider not found");
  });

  it("deleteProvider removes and persists", async () => {
    const fs = await import("node:fs");
    const custom = [{ id: "p-1", name: "Test", envVars: {}, models: [] }];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(custom));
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");

    const { deleteProvider, getProviders } = await import("@/server/providers");
    deleteProvider("p-1");
    const remaining = getProviders().filter((p) => p.id === "p-1");
    expect(remaining.length).toBe(0);
  });

  it("deleteProvider throws for unknown provider", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { deleteProvider } = await import("@/server/providers");
    expect(() => deleteProvider("nonexistent")).toThrow("Provider not found");
  });

  it("setProviders replaces all custom providers", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");

    const { setProviders, getProviders } = await import("@/server/providers");
    setProviders([{ id: "new-1", name: "New", isBuiltin: false, envVars: {}, models: [] }]);
    const all = getProviders();
    expect(all.find((p) => p.id === "new-1")).toBeDefined();
  });

  it("resolveProviderModel returns null for empty string", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { resolveProviderModel } = await import("@/server/providers");
    expect(resolveProviderModel("")).toBeNull();
  });

  it("resolveProviderModel returns null for unknown qualified provider", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });

    const { resolveProviderModel } = await import("@/server/providers");
    expect(resolveProviderModel("unknown:model")).toBeNull();
  });

  it("rejects updateProvider with a model that has empty contextSizes", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");

    const { updateProvider, addProvider } = await import("@/server/providers");
    addProvider({
      name: "Custom",
      envVars: {},
      models: [{ modelId: "m1", displayName: "m1", effortLevels: [], contextSizes: ["200k"] }],
    });

    // Grab the created provider's id from the persisted list
    const { getProviders } = await import("@/server/providers");
    const created = getProviders().find((p) => p.name === "Custom" && !p.isBuiltin);
    expect(created).toBeDefined();

    expect(() =>
      updateProvider(created!.id, {
        models: [{ modelId: "m1", displayName: "m1", effortLevels: [], contextSizes: [] }],
      }),
    ).toThrow(/contextSizes/);
  });

  it("context-size curation fills contextSizes, survives a resync, and clears via []", async () => {
    const fs = await import("node:fs");
    const dsModel = { modelId: "deepseek-v4-flash-free", displayName: "DS", effortLevels: [], contextSizes: [], contextLength: 200_000 };
    let stored = JSON.stringify([
      {
        id: "zen",
        name: "OpenCode Zen",
        isBuiltin: true,
        envVars: { OPENCODE_API_KEY: "zk-1" },
        models: [dsModel],
        enabledModels: [dsModel.modelId],
      },
    ]);
    vi.mocked(fs.readFileSync).mockImplementation(() => stored);
    vi.mocked(fs.writeFileSync).mockImplementation((_p, data) => {
      stored = String(data);
    });
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");

    const { getProvider, updateProvider } = await import("@/server/providers");
    expect(getProvider("zen")?.models[0].contextSizes).toEqual([]);

    updateProvider("zen", { contextSizeOverrides: { [dsModel.modelId]: ["200k", "1m"] } });
    expect(getProvider("zen")?.models[0].contextSizes).toEqual(["200k", "1m"]);
    // Catalog figure stays — it is the default a session starts from.
    expect(getProvider("zen")?.models[0].contextLength).toBe(200_000);
    expect(getProvider("zen")?.contextSizeOverrides).toEqual({ [dsModel.modelId]: ["200k", "1m"] });

    // A wholesale model replace is exactly what syncZenModels persists — the
    // catalog's empty contextSizes come back, the curation must still win.
    updateProvider("zen", { models: [dsModel] });
    expect(getProvider("zen")?.models[0].contextSizes).toEqual(["200k", "1m"]);

    // [] clears the curation back to the catalog's empty set.
    updateProvider("zen", { contextSizeOverrides: { [dsModel.modelId]: [] } });
    expect(getProvider("zen")?.models[0].contextSizes).toEqual([]);
    expect(getProvider("zen")?.contextSizeOverrides).toEqual({});
  });

  it("context-size curation applies to a custom provider's models too", async () => {
    const fs = await import("node:fs");
    let stored = JSON.stringify([
      {
        id: "p-1",
        name: "Custom",
        envVars: {},
        models: [{ modelId: "m1", displayName: "m1", effortLevels: [], contextSizes: ["200k"], contextLength: 128_000 }],
      },
    ]);
    vi.mocked(fs.readFileSync).mockImplementation(() => stored);
    vi.mocked(fs.writeFileSync).mockImplementation((_p, data) => {
      stored = String(data);
    });
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");

    const { getProvider, updateProvider } = await import("@/server/providers");
    updateProvider("p-1", { contextSizeOverrides: { m1: ["200k", "1m"] } });
    expect(getProvider("p-1")?.models[0].contextSizes).toEqual(["200k", "1m"]);
  });

  it("rejects malformed context-size curation at the update boundary", async () => {
    const fs = await import("node:fs");
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error("ENOENT");
    });
    vi.mocked(fs.writeFileSync).mockImplementation(() => {});
    vi.mocked(fs.mkdirSync).mockImplementation(() => "");

    const { updateProvider } = await import("@/server/providers");
    const bad = (v: unknown) => updateProvider("zen", { contextSizeOverrides: { m: v } as never });
    expect(() => bad(["9k"])).toThrow(/must be an array of/);
    expect(() => bad("1m")).toThrow(/must be an array of/);
    expect(() => bad([1_000_000])).toThrow(/must be an array of/);
    expect(() => updateProvider("zen", { contextSizeOverrides: [1] as never })).toThrow(/must be an object/);
  });

  // Auto permission mode is an Anthropic service behind the classifier, so a
  // session on any other provider has to run without it: the CLI's only
  // auto-mode fallback is a billing-notice dialog that blocks the turn.
  it("knows which models run on Anthropic, and counts an unclaimed id as one", async () => {
    const fs = await import("node:fs");
    const list = [
      {
        id: "p-deepseek",
        name: "DeepSeek",
        envVars: {},
        models: [{ modelId: "deepseek-v4.1-flash", displayName: "V4.1 Flash", effortLevels: [], contextSizes: ["200k"] }],
      },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(list));
    vi.mocked(fs.statSync).mockReturnValue({ mtimeMs: 1 } as unknown as ReturnType<typeof fs.statSync>);

    const { modelRunsOnAnthropic } = await import("@/server/providers");

    expect(modelRunsOnAnthropic("p-deepseek:deepseek-v4.1-flash")).toBe(false);
    expect(modelRunsOnAnthropic("sonnet"), "the built-in Anthropic models are Anthropic").toBe(true);
    expect(modelRunsOnAnthropic(undefined), "as before, an id no provider claims").toBe(true);
  });

  it("reloads providers when providers.json changes out of band (different mtime)", async () => {
    const fs = await import("node:fs");
    const listA = [
      { id: "p-a", name: "A", envVars: {}, models: [{ modelId: "m-a", displayName: "m-a", effortLevels: [], contextSizes: ["200k"] }] },
    ];
    const listB = [
      { id: "p-b", name: "B", envVars: {}, models: [{ modelId: "m-b", displayName: "m-b", effortLevels: [], contextSizes: ["200k"] }] },
    ];
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(listA));
    vi.mocked(fs.statSync).mockReturnValue({ mtimeMs: 1 } as unknown as ReturnType<typeof fs.statSync>);

    const { getProviders } = await import("@/server/providers");
    expect(getProviders().find((p) => p.id === "p-a")).toBeDefined();
    expect(getProviders().find((p) => p.id === "p-b")).toBeUndefined();

    // Another module graph (the settings route) or a hand edit rewrites the file:
    // content + mtime change, with no mutator called in THIS graph. mtime-gating
    // must pick it up so a session spawn sees the new provider without a restart.
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(listB));
    vi.mocked(fs.statSync).mockReturnValue({ mtimeMs: 2 } as unknown as ReturnType<typeof fs.statSync>);

    expect(getProviders().find((p) => p.id === "p-b")).toBeDefined();
    expect(getProviders().find((p) => p.id === "p-a")).toBeUndefined();
  });
  // CommandCode serves two wires from one provider, and its catalog says per
  // model which one: /messages for its Claude models, /chat/completions for
  // everything else. The wire is stored on the model so the proxy can route.
  describe("CommandCode's split catalog", () => {
    const catalog = {
      data: [
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", context_length: 1_000_000, supported_endpoints: ["/messages"] },
        {
          id: "deepseek/deepseek-v4-flash",
          name: "DeepSeek V4 Flash",
          context_length: 1_000_000,
          supported_endpoints: ["/chat/completions", "/responses"],
        },
        { id: "poolside/laguna-s-2.1-free", name: "Laguna S 2.1", context_length: 256_000, supported_endpoints: ["/chat/completions"] },
      ],
    };

    it("stores the wire each model is served on, and the free ones", async () => {
      const fs = await import("node:fs");
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error("ENOENT");
      });
      vi.mocked(fs.writeFileSync).mockImplementation(() => {});
      vi.mocked(fs.mkdirSync).mockImplementation(() => "");
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => catalog })) as unknown as typeof fetch);

      const { syncCommandCodeModels } = await import("@/server/providers");
      expect(await syncCommandCodeModels("cnd-key")).toEqual({ ok: true, modelCount: 3 });

      const written = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
      const cc = written.find((p: { id: string }) => p.id === "commandcode");
      expect(cc.name).toBe("CommandCode");
      expect(cc.envVars.COMMANDCODE_API_KEY).toBe("cnd-key");
      const byId = Object.fromEntries(cc.models.map((m: { modelId: string }) => [m.modelId, m]));
      expect(byId["claude-sonnet-5-5"]).toMatchObject({ wire: "anthropic", displayName: "Claude Sonnet 5.5", contextLength: 1_000_000 });
      expect(byId["deepseek/deepseek-v4-flash"]).toMatchObject({ wire: "openai" });
      expect(byId["poolside/laguna-s-2.1-free"]).toMatchObject({ wire: "openai", free: true });
      vi.unstubAllGlobals();
    });

    it("hands the proxy the models to relay, and the path they live at", async () => {
      const fs = await import("node:fs");
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error("ENOENT");
      });
      vi.mocked(fs.writeFileSync).mockImplementation(() => {});
      vi.mocked(fs.mkdirSync).mockImplementation(() => "");
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => catalog })) as unknown as typeof fetch);

      const { syncCommandCodeModels, resolveProxyUpstream } = await import("@/server/providers");
      await syncCommandCodeModels("cnd-key");

      // resolveProxyUpstream re-reads providers.json, so serve it the entry the
      // sync just wrote rather than mocking the file twice.
      const stored = JSON.parse(vi.mocked(fs.writeFileSync).mock.calls.at(-1)?.[1] as string);
      vi.mocked(fs.readFileSync).mockImplementation(() => JSON.stringify(stored) as unknown as ReturnType<typeof fs.readFileSync>);

      const upstream = resolveProxyUpstream("commandcode");
      expect(upstream?.baseUrl).toBe("https://api.commandcode.ai/provider/v1");
      expect(upstream?.apiKey).toBe("cnd-key");
      expect(upstream?.anthropicWireModels, "only the /messages models are relayed").toEqual(["claude-sonnet-5-5"]);
      expect(upstream?.anthropicMessagesPath, "the door is /messages, not the CLI's /v1/messages").toBe("/messages");
      vi.unstubAllGlobals();
    });

    it("reports a non-OK catalog fetch without touching storage", async () => {
      const fs = await import("node:fs");
      vi.mocked(fs.readFileSync).mockImplementation(() => {
        throw new Error("ENOENT");
      });
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 502, json: async () => ({}) })) as unknown as typeof fetch);

      const { syncCommandCodeModels } = await import("@/server/providers");
      expect(await syncCommandCodeModels("cnd-key")).toEqual({ ok: false, error: "Could not reach CommandCode (HTTP 502)" });
      expect(fs.writeFileSync).not.toHaveBeenCalled();
      vi.unstubAllGlobals();
    });
  });
});
