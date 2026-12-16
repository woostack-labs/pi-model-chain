import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";

/** An SDK session with a scripted `fixture` provider whose models `a` and `b` fail or succeed. */
export async function fixture(
  error: string | ((attempt: number) => string),
  observe: (pi: ExtensionAPI) => void,
  script?: (attempt: number) => "tool" | "partial" | "success" | "error" | "length",
  limits: {
    /** Context window per fixture model; defaults to 128000. */
    windows?: Record<string, number>;
    /** Input tokens a response reports for its context; defaults to 0. */
    inputTokens?: (attempt: number) => number;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "chain-sdk-"));
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, provider: { maxRetries: 0 } },
  });
  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const calls: string[] = [];
  const projections: unknown[] = [];
  const dispatches: Array<{ provider: string; model: string; effort: string | undefined }> = [];
  const provider: ProviderConfig = {
    api: "openai-completions",
    apiKey: "fixture-not-a-secret",
    baseUrl: "https://invalid.example",
    models: ["a", "b"].map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: ["text"],
      contextWindow: limits.windows?.[id] ?? 128000,
      maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
    streamSimple(model, context, options) {
      calls.push(model.id);
      dispatches.push({ provider: model.provider, model: model.id, effort: options?.reasoning });
      projections.push(structuredClone(context.messages));
      const stream = createAssistantMessageEventStream();
      const step = script?.(calls.length);
      const failed = step ? step === "error" || step === "partial" : model.id === "a";
      const message: AssistantMessage = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        content: [{ type: "text", text: failed ? "abandoned draft" : "recovered" }],
        stopReason: failed ? "error" : "stop",
        ...(failed
          ? { errorMessage: typeof error === "string" ? error : error(calls.length) }
          : {}),
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      if (step === "tool" || step === "partial") {
        message.content.push({
          type: "toolCall",
          id: `call-${calls.length}`,
          name: "counter",
          arguments: {},
        });
        if (step === "tool") message.stopReason = "toolUse";
      }
      const input = limits.inputTokens?.(calls.length) ?? 0;
      if (input) {
        message.usage.input = input;
        message.usage.totalTokens = input;
      }
      if (step === "length") {
        message.stopReason = "length";
        message.usage.output = 1;
        message.usage.totalTokens = 1;
      }
      stream.push({ type: "start", partial: message });
      stream.push({ type: "text_start", contentIndex: 0, partial: message });
      stream.push({
        type: "text_delta",
        contentIndex: 0,
        delta: failed ? "abandoned draft" : "recovered",
        partial: message,
      });
      stream.push({
        type: "text_end",
        contentIndex: 0,
        content: message.content[0].type === "text" ? message.content[0].text : "",
        partial: message,
      });
      if (step === "tool" || step === "partial") {
        stream.push({ type: "toolcall_start", contentIndex: 1, partial: message });
        stream.push({
          type: "toolcall_delta",
          contentIndex: 1,
          delta: step === "partial" ? "{" : "{}",
          partial: message,
        });
        if (step === "tool")
          stream.push({
            type: "toolcall_end",
            contentIndex: 1,
            toolCall: {
              type: "toolCall",
              id: `call-${calls.length}`,
              name: "counter",
              arguments: {},
            },
            partial: message,
          });
      }
      if (failed) stream.push({ type: "error", reason: "error", error: message });
      else
        stream.push({
          type: "done",
          reason:
            message.stopReason === "toolUse"
              ? "toolUse"
              : message.stopReason === "length"
                ? "length"
                : "stop",
          message,
        });
      stream.end();
      return stream;
    },
  };
  runtime.registerProvider("fixture", provider);
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [observe],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime: runtime,
    model: runtime.getModel("fixture", "a")!,
    resourceLoader: loader,
    settingsManager: settings,
    sessionManager: SessionManager.create(dir, join(dir, "sessions")),
    tools: ["counter"],
  });
  return {
    session,
    calls,
    dispatches,
    provider,
    projections,
    settings,
    runtime,
    dir,
    async close() {
      session.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
