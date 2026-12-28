import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionFactory,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** One scripted response. Requests beyond the script answer with text. */
export type Step =
  | "text"
  | "tool"
  | "e429"
  | "e503"
  | "usage"
  | "partial-usage"
  | "aborted"
  | "billing"
  | "credits"
  | "friendly429"
  | "auth"
  | "ultra"
  | "zai";
/** Provider limits Pi itself refuses to retry, with no English "usage limit" or quota wording. */
export const LIMIT_ERRORS = {
  ultra: "429 Monthly Google AI Ultra allowance reached. Your allowance resets on the 1st.",
  zai: '429 {"error":{"code":"1308","message":"已达到 5 小时的使用上限。您的限额将在 2026-12-17 18:00:00 重置。"}}',
};
const errors: Partial<Record<Step, string>> = {
  e429: "429 rate_limit_error: Too Many Requests",
  e503: "503 service unavailable",
  usage: "You've hit your usage limit (usage_limit_reached)",
  "partial-usage": "You've hit your usage limit (usage_limit_reached)",
  auth: "401 unauthorized",
  billing: "billing limit",
  credits: "out of credits",
  friendly429: "You have hit your ChatGPT usage limit. Try again in ~10 min.",
  ...LIMIT_ERRORS,
};
export interface Call {
  model: string;
  reasoning?: string;
  warm: boolean;
  /** The request context in short form, for example `U(do it) A[main/opus:toolUse] R(call-1)`. */
  context: string;
  users: number;
}

const summarize = (messages: Context["messages"]) =>
  messages
    .filter((message) => message.role !== "system")
    .map((message: Exclude<Context["messages"][number], { role: "system" }>) => {
      if (message.role === "user") {
        const text =
          typeof message.content === "string"
            ? message.content
            : message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
        return `U(${text})`;
      }
      if (message.role === "assistant")
        return `A[${message.provider}/${message.model}:${message.stopReason}]`;
      return `R(${message.toolCallId})`;
    })
    .join(" ");

/** Real-looking models: `main/opus` and `main/sonnet` with prompt caching, `alt/sol` without. */
function provider(
  ids: string[],
  cache: boolean,
  script: Step[],
  calls: Call[],
  streamEvent?: () => unknown,
): ProviderConfig {
  return {
    api: streamEvent ? "openai-codex-responses" : "openai-completions",
    apiKey: "fixture-not-a-secret",
    baseUrl: "https://invalid.example",
    models: ids.map((id) => ({
      id,
      name: id,
      reasoning: true,
      thinkingLevelMap: { xhigh: "xhigh" },
      input: ["text"],
      contextWindow: 200000,
      maxTokens: 4096,
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      ...(cache ? { promptCache: { short: 300 } } : {}),
    })),
    streamSimple(model, context, options) {
      const warm = options?.maxTokens === 1;
      const step: Step = warm ? "text" : (script.shift() ?? "text");
      calls.push({
        model: `${model.provider}/${model.id}`,
        reasoning: options?.reasoning,
        warm,
        context: summarize(context.messages),
        users: context.messages.filter((message) => message.role === "user").length,
      });
      if (streamEvent) void options?.onProviderStreamEvent?.(streamEvent(), model);
      const error = errors[step];
      const message: AssistantMessage = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now() + calls.length,
        content: [{ type: "text", text: error ? "abandoned draft" : `answer from ${model.id}` }],
        stopReason:
          step === "aborted" ? "aborted" : error ? "error" : step === "tool" ? "toolUse" : "stop",
        ...(error ? { errorMessage: error } : {}),
        usage: {
          input: 1000,
          output: 5,
          cacheRead: 0,
          cacheWrite: 50000,
          totalTokens: 51005,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      if (step === "tool" || step === "partial-usage")
        message.content.push({
          type: "toolCall",
          id: `call-${calls.length}`,
          name: "counter",
          arguments: {},
        });
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      if (message.content.length > 1) {
        stream.push({ type: "toolcall_start", contentIndex: 1, partial: message });
        if (step === "tool")
          stream.push({
            type: "toolcall_end",
            contentIndex: 1,
            toolCall: message.content[1] as never,
            partial: message,
          });
      }
      if (step === "aborted") stream.push({ type: "error", reason: "aborted", error: message });
      else if (error) stream.push({ type: "error", reason: "error", error: message });
      else stream.push({ type: "done", reason: message.stopReason as "stop", message });
      stream.end();
      return stream;
    },
  };
}

export interface Harness {
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  runtime: ModelRuntime;
  loader: DefaultResourceLoader;
  settings: SettingsManager;
  dir: string;
  script: Step[];
  calls: Call[];
  toolRuns: () => number;
  /** The selected model as `provider/model:effort`. */
  where: () => string;
  /** User messages on the branch. */
  users: () => number;
  /** Open another session on the same file, as a restart or resume would. */
  reopen(model?: string): Promise<Harness["session"]>;
  close(): Promise<void>;
}

export async function harness(options: {
  extensions: ExtensionFactory[];
  streamEvent?: () => unknown;
  settings?: Record<string, unknown>;
  model?: string;
  thinkingLevel?: "off" | "low" | "medium" | "high" | "xhigh";
  scoped?: string[];
  /** Pi's agent directory; defaults to a fresh temporary one. */
  agentDir?: string;
  cwd?: string;
  projectTrusted?: boolean;
  additionalExtensionPaths?: string[];
  flags?: Record<string, string>;
}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "model-fallback-"));
  const agentDir = options.agentDir ?? join(dir, "agent");
  const cwd = options.cwd ?? dir;
  const script: Step[] = [];
  const calls: Call[] = [];
  let toolRuns = 0;
  const settings = SettingsManager.inMemory(
    {
      compaction: { enabled: false, keepRecentTokens: 5 },
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 1, provider: { maxRetries: 0 } },
      ...options.settings,
    },
    { projectTrusted: options.projectTrusted ?? true },
  );
  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  runtime.registerProvider(
    "main",
    provider(["opus", "sonnet"], true, script, calls, options.streamEvent),
  );
  runtime.registerProvider("alt", provider(["sol"], false, script, calls));
  const counter = (pi: ExtensionAPI) =>
    pi.registerTool({
      name: "counter",
      label: "Counter",
      description: "Count",
      parameters: Type.Object({}),
      async execute() {
        toolRuns++;
        return { content: [{ type: "text", text: `ran ${toolRuns}` }], details: {} };
      },
    });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    additionalExtensionPaths: options.additionalExtensionPaths ?? [],
    extensionFactories: [counter, ...options.extensions],
  });
  await loader.reload();
  const extensionErrors = loader.getExtensions().errors;
  if (extensionErrors.length) throw new Error(JSON.stringify(extensionErrors));
  const find = (spec: string) => {
    const [provider, id] = spec.split("/");
    const model = runtime.getModel(provider, id);
    if (!model) throw new Error(`missing ${spec}`);
    return model;
  };
  const sessions: Harness["session"][] = [];
  async function open(manager: SessionManager, model?: string) {
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime: runtime,
      ...(model ? { model: find(model), thinkingLevel: options.thinkingLevel ?? "high" } : {}),
      ...(options.scoped
        ? { scopedModels: options.scoped.map((spec) => ({ model: find(spec) })) }
        : {}),
      resourceLoader: loader,
      settingsManager: settings,
      sessionManager: manager,
      tools: ["counter"],
    });
    for (const [name, value] of Object.entries(options.flags ?? {}))
      session.extensionRunner?.setFlagValue(name, value);
    await session.bindExtensions({});
    sessions.push(session);
    return session;
  }
  const manager = SessionManager.create(cwd, join(dir, "sessions"));
  const session = await open(manager, options.model ?? "main/opus");
  const h: Harness = {
    session,
    runtime,
    loader,
    settings,
    dir,
    script,
    calls,
    toolRuns: () => toolRuns,
    where: () =>
      `${h.session.model?.provider}/${h.session.model?.id}:${h.session.thinkingLevel ?? "off"}`,
    users: () =>
      h.session.sessionManager
        .getBranch()
        .filter((entry) => entry.type === "message" && entry.message.role === "user").length,
    async reopen(model) {
      const file = h.session.sessionManager.getSessionFile();
      if (!file) throw new Error("no session file");
      await h.session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
      h.session.dispose();
      // A new process loads the extensions afresh.
      await loader.reload();
      h.session = await open(SessionManager.open(file, join(dir, "sessions")), model);
      return h.session;
    },
    async close() {
      for (const item of sessions) {
        await item.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
        item.dispose();
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
  return h;
}
