import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseManager } from "../src/database/index.ts";
import { DatabaseStore } from "../src/config/database-store.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { AgentManager, type ChatChunk } from "../src/core/agent-manager.ts";
import { commandRouter } from "../src/core/commands.ts";
import { DEFAULT_CONTEXT_POLICY, deriveKeepRecentTokens } from "../src/core/context-policy.ts";
import {
  MAX_OUTBOUND_MEDIA,
  MAX_TOTAL_OUTBOUND_MEDIA_BYTES,
  MEDIA_MAX_BYTES,
} from "../src/channels/runtime/media-outbound.ts";
import { logger } from "../src/utils/logger.ts";

const root = mkdtempSync(join(tmpdir(), "bot-context-agent-chat-"));
DatabaseManager.getInstance(join(root, ".bot", "bot.sqlite"));
logger.init(root);

let mock: ReturnType<typeof Bun.serve> | undefined;
let mockDelayMs = 0;

function sseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function startMock() {
  mock = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: "mock-model" }] });
      }
      if (url.pathname.endsWith("/chat/completions")) {
        if (mockDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, mockDelayMs));
        const request = (await req.json().catch(() => ({}))) as any;
        const promptChars = Array.isArray(request.messages)
          ? request.messages.reduce((sum: number, m: any) => sum + JSON.stringify(m.content ?? "").length, 0)
          : 0;
        const promptTokens = Math.max(1, Math.ceil(promptChars / 4));
        // 分多个 content chunk 并人为拉开间隔（> progress.partialIntervalMs），
        // 确保流式断言证明的是 ConversationView 增量路径，而不是最终 answer 对账。
        const encoder = new TextEncoder();
        const parts = ["hello ", "from ", "mock"];
        // 只有流式用例需要跨过 progress.partialIntervalMs；其他 chat 调用不等
        const messages = Array.isArray(request.messages) ? request.messages : [];
        const slowStream = JSON.stringify(messages).includes("stream please");
        const needsToolCall =
          JSON.stringify(messages).includes("trigger continue tool") &&
          !messages.some((m: any) => m.role === "tool");
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            if (needsToolCall) {
              controller.enqueue(
                encoder.encode(
                  sseChunk({
                    id: "mock-tool-1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "deepseek-chat",
                    choices: [
                      {
                        index: 0,
                        delta: {
                          role: "assistant",
                          tool_calls: [
                            {
                              index: 0,
                              id: "call_cont_1",
                              type: "function",
                              function: { name: "get_current_time", arguments: "{}" },
                            },
                          ],
                        },
                        finish_reason: null,
                      },
                    ],
                  }),
                ),
              );
              controller.enqueue(
                encoder.encode(
                  sseChunk({
                    id: "mock-tool-1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "deepseek-chat",
                    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                    usage: {
                      prompt_tokens: promptTokens,
                      completion_tokens: 6,
                      total_tokens: promptTokens + 6,
                    },
                  }),
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
              return;
            }
            for (let index = 0; index < parts.length; index++) {
              const content = parts[index]!;
              controller.enqueue(
                encoder.encode(
                  sseChunk({
                    id: "mock-1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "deepseek-chat",
                    choices: [
                      {
                        index: 0,
                        delta: index === 0 ? { role: "assistant", content } : { content },
                        finish_reason: null,
                      },
                    ],
                  }),
                ),
              );
              if (slowStream && index < parts.length - 1) {
                await new Promise((resolve) => setTimeout(resolve, 120));
              }
            }
            controller.enqueue(
              encoder.encode(
                sseChunk({
                  id: "mock-1",
                  object: "chat.completion.chunk",
                  created: 1,
                  model: "deepseek-chat",
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                  usage: {
                    prompt_tokens: promptTokens,
                    completion_tokens: 4,
                    total_tokens: promptTokens + 4,
                  },
                }),
              ),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return `http://127.0.0.1:${mock.port}/v1`;
}

/** 保证 mock provider 与本地 SSE 服务就绪（多个用例共用） */
function ensureMockProvider(): void {
  const store = new DatabaseStore();
  if (store.getModelProvider("mock")) return;
  const apiBase = startMock();
  store.saveModelProvider({
    id: "mock",
    name: "Mock",
    protocol: "openai-completions",
    apiBase,
    apiKey: "mock-key",
    models: ["deepseek-chat"],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
}

afterAll(async () => {
  await AgentManager.getInstance().shutdown().catch(() => {});
  mock?.stop(true);
});

describe("AgentManager chat observability", () => {
  test("一轮 chat 写 llm_turns / llm_requests，并经 telemetry 归因", async () => {
    ensureMockProvider();
    const store = new DatabaseStore();
    store.saveModelMetadata({
      providerId: "mock",
      modelId: "deepseek-chat",
      auto: null,
      manual: { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
      updatedAt: Date.now(),
    });
    const agent = store.getAgent("agent-default");
    expect(agent).toBeDefined();
    store.saveAgent({ ...agent!, model: { ...agent!.model, provider: "mock", modelId: "deepseek-chat" } });

    await AgentManager.getInstance().init(root, { resume: false });
    const messageTime = new Date(2026, 10, 1, 15, 11, 23).getTime();
    await AgentManager.getInstance().chat("agent-default", "terminal-main:local-user", "hello", undefined, {
      messageTime,
    });

    const session = store.getSession("channel_session", "agent-default:terminal-main:local-user");
    expect(session?.conversationId).toBeTruthy();

    // 每条用户消息前置事实型时间上下文（无指令）
    const harness = AgentManager.getInstance().getHarness();
    const conv = await harness!.conversation(session!.conversationId as never, BACKGROUND_CONTEXT);
    const view = await conv.context(BACKGROUND_CONTEXT);
    const userTexts = view.entries.flatMap((entry) =>
      (entry.model ?? [])
        .filter((message) => message.role === "user")
        .map((message) =>
          typeof message.content === "string"
            ? message.content
            : message.content
                .filter((part): part is { type: "text"; text: string } => part.type === "text")
                .map((part) => part.text)
                .join(""),
        ),
    );
    expect(userTexts.some((text) => text.includes("<context>消息时间: 2026-11-01 15:11:23"))).toBe(true);
    expect(userTexts.some((text) => text.includes("hello"))).toBe(true);
    // 终端会话同样要拿到 <context> 说明（说明挂在常驻扩展，不依赖 IM 渠道）
    const terminalSections = getCurrentSystemMessage(view.entries.flatMap((entry) => entry.model ?? []))?.sections;
    expect(terminalSections?.message_time_context).toContain("authoritative");

    const turns = store.listLlmTurns(session!.conversationId, 10, 0);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ status: "done", sessionKind: "normal" });
    expect(turns[0]!.requestCount).toBeGreaterThanOrEqual(1);
    expect(turns[0]!.firstChunkMs).not.toBeUndefined();
    expect(turns[0]!.outputTokens).toBeGreaterThan(0);
    expect(turns[0]!.costUsd).toBeGreaterThan(0);

    const requests = store.listLlmRequests(turns[0]!.turnId);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    expect(requests[0]!.taskKind).toBe("generation");
    expect(requests[0]!.provider).toBe("mock");
  });

  test("1.5.0 ConversationView 的流式文本送达 onChunk", async () => {
    ensureMockProvider();
    const chunks: ChatChunk[] = [];
    const answer = await AgentManager.getInstance().chat(
      "agent-default",
      "terminal-main:stream-user",
      "stream please",
      (chunk) => chunks.push(chunk),
    );
    expect(answer).toContain("hello from mock");
    const deltas = chunks
      .filter((chunk) => typeof chunk.delta === "string" && chunk.delta.length > 0)
      .map((chunk) => chunk.delta!);
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    expect(deltas.join("")).toContain("hello from mock");
  });


  test("轮询模式 legacy scheduler 映射：手动压缩不新建会话", async () => {
    const store = new DatabaseStore();
    AgentManager.getInstance().applyContextPolicy(
      DEFAULT_CONTEXT_POLICY,
    );
    const now = Date.now();
    store.saveScheduledTask({
      id: "legacy-task",
      agentId: "agent-default",
      name: "legacy",
      prompt: "legacy prompt",
      scheduleType: "every",
      intervalSeconds: 300,
      enabled: true,
      runCount: 0,
      durableState: "pending",
      scheduleVersion: 0,
      notifyEnabled: false,
      createdAt: now,
      updatedAt: now,
    } as any);

    // 轮询路径：没有 schedulerTaskId，getOrCreateConversation 写的是
    // `agent-default:scheduler:legacy-task` sentinel。
    await AgentManager.getInstance().chat("agent-default", "scheduler:legacy-task", "legacy hello");
    const legacy = store.getSession("channel_session", "agent-default:scheduler:legacy-task");
    expect(legacy?.conversationId).toBeTruthy();

    const outcome = await AgentManager.getInstance().compactSession("agent-default", "scheduler:legacy-task");
    expect(["done", "skipped"]).toContain(outcome.status);
    const after = store.getSession("channel_session", "agent-default:scheduler:legacy-task");
    expect(after?.conversationId).toBe(legacy!.conversationId);
    expect(store.getScheduledTaskRaw("legacy-task")?.conversationId).toBe(legacy!.conversationId);
  });

  test("取消落在压缩/请求窗口时不继续提交", async () => {
    const sessionId = "terminal-main:local-user";
    AgentManager.getInstance().applyContextPolicy({
      ...DEFAULT_CONTEXT_POLICY,
      strategies: {
        ...DEFAULT_CONTEXT_POLICY.strategies,
        global: { enabled: true, percent: 0.0001, minTokens: 0 },
      },
      safetyTokens: 0,
      settleTimeoutMs: 2_000,
      timeoutMs: 10_000,
    });
    mockDelayMs = 800;
    const chat = AgentManager.getInstance().chat("agent-default", sessionId, "cancel race " + "z".repeat(50_000));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const aborted = await AgentManager.getInstance().abortSession("agent-default", sessionId);
    expect(aborted).toBe(true);
    await expect(chat).rejects.toThrow(/cancel|abort/i);
    mockDelayMs = 0;
    const store = new DatabaseStore();
    const session = store.getSession("channel_session", `agent-default:${sessionId}`);
    const turns = store.listLlmTurns(session!.conversationId, 5, 0);
    expect(turns.every((t) => t.status !== "running")).toBe(true);
  });

  test("下一轮超过策略阈值时，先压缩再提交，turn 标记 compactedBefore", async () => {
    const store = new DatabaseStore();
    AgentManager.getInstance().applyContextPolicy({
      ...DEFAULT_CONTEXT_POLICY,
      strategies: {
        ...DEFAULT_CONTEXT_POLICY.strategies,
        global: { enabled: true, percent: 0.0001, minTokens: 0 },
      },
      safetyTokens: 0,
      settleTimeoutMs: 2_000,
      timeoutMs: 10_000,
    });

    // 第一轮把上下文撑大（本轮开始前上下文还小，不触发）
    await AgentManager.getInstance().chat(
      "agent-default",
      "terminal-main:local-user",
      "long: " + "y".repeat(100_000),
    );
    // 第二轮开始前估算已超过 keepRecent+1k，触发前置压缩
    await AgentManager.getInstance().chat("agent-default", "terminal-main:local-user", "hi again");

    const session = store.getSession("channel_session", "agent-default:terminal-main:local-user");
    const turns = store.listLlmTurns(session!.conversationId, 10, 0);
    expect(turns.length).toBeGreaterThanOrEqual(2);
    const latest = turns[0]!;
    expect(latest.compactedBefore).toBe(true);
    const compactions = store.listCompactionEvents({ conversationId: session!.conversationId });
    expect(compactions.some((c) => c.trigger.startsWith("pre_turn") && c.status === "done")).toBe(true);
  });

  test("IM 会话的系统提示注入 channel_context（MEDIA 出站约定）", async () => {
    ensureMockProvider();
    const store = new DatabaseStore();
    store.saveChannel({
      id: "weixin-test",
      type: "weixin",
      name: "微信测试",
      enabled: true,
      boundAgentId: "agent-default",
      credentials: {},
      updatedAt: Date.now(),
    });
    const agent = store.getAgent("agent-default")!;
    store.saveAgent({ ...agent, model: { ...agent.model, provider: "mock", modelId: "deepseek-chat" } });
    AgentManager.getInstance().applyContextPolicy(DEFAULT_CONTEXT_POLICY);

    await AgentManager.getInstance().chat("agent-default", "weixin-test:wx-peer-1", "发一张图给我");

    const session = store.getSession("channel_session", "agent-default:weixin-test:wx-peer-1");
    expect(session?.conversationId).toBeTruthy();
    const harness = AgentManager.getInstance().getHarness()!;
    const conv = await harness.conversation(Number(session!.conversationId) as never, BACKGROUND_CONTEXT);
    const view = await conv.context(BACKGROUND_CONTEXT);
    // registry.install 只是「可被选择」；会话 configure 的 extensions 名单漏加
    // channel-context 时，整段 section 不会出现在系统提示里（回归点）
    const sections = getCurrentSystemMessage(view.entries.flatMap((entry) => entry.model ?? []))?.sections;
    const rendered = sections?.channel_context ?? "";
    expect(rendered).toContain("MEDIA:");
    // 提示词必须准确描述实际限制：仅工作区、单个与总量上限
    expect(rendered).toContain("inside your workspace");
    expect(rendered).toContain(`${Math.round(MEDIA_MAX_BYTES / (1024 * 1024))} MB`);
    expect(rendered).toContain(`${MAX_OUTBOUND_MEDIA} files`);
    expect(rendered).toContain(`${Math.round(MAX_TOTAL_OUTBOUND_MEDIA_BYTES / (1024 * 1024))} MB in total`);
    // 每条消息的 <context> 事实块说明对所有会话类型生效
    expect(sections?.message_time_context).toContain("authoritative");
  });

  test("1.6.0：普通/定时会话各自下发压缩设置", async () => {
    ensureMockProvider();
    const store = new DatabaseStore();
    store.saveModelMetadata({
      providerId: "mock",
      modelId: "deepseek-chat",
      auto: null,
      manual: { contextWindow: 1_000_000 },
      updatedAt: Date.now(),
    });
    const agent = store.getAgent("agent-default")!;
    store.saveAgent({ ...agent, model: { ...agent.model, provider: "mock", modelId: "deepseek-chat" } });
    AgentManager.getInstance().reloadModels();
    AgentManager.getInstance().applyContextPolicy(DEFAULT_CONTEXT_POLICY);

    await AgentManager.getInstance().chat("agent-default", "terminal-main:compaction-settings", "hello");
    const session = store.getSession("channel_session", "agent-default:terminal-main:compaction-settings");
    const harness = AgentManager.getInstance().getHarness()!;
    const normalConv = await harness.conversation(Number(session!.conversationId) as never, BACKGROUND_CONTEXT);
    const normalAgent = await normalConv!.agent(BACKGROUND_CONTEXT);
    expect(normalAgent.compaction?.keepRecentTokens).toBe(
      deriveKeepRecentTokens(DEFAULT_CONTEXT_POLICY, 1_000_000, "normal"),
    );

    const now = Date.now();
    store.saveScheduledTask({
      id: "compaction-settings-task",
      agentId: "agent-default",
      name: "compaction settings",
      prompt: "ping",
      scheduleType: "every",
      intervalSeconds: 300,
      enabled: true,
      runCount: 0,
      durableState: "pending",
      scheduleVersion: 0,
      notifyEnabled: false,
      createdAt: now,
      updatedAt: now,
    } as any);
    const scheduledConv = await AgentManager.getInstance().openSchedulerConversation(
      "agent-default",
      "compaction-settings-task",
    );
    const scheduledAgent = await scheduledConv.agent(BACKGROUND_CONTEXT);
    expect(scheduledAgent.compaction?.keepRecentTokens).toBe(
      deriveKeepRecentTokens(DEFAULT_CONTEXT_POLICY, 1_000_000, "scheduled"),
    );
    // 1M 窗口下：普通 32k（10% 窗口与 cap 取小）> 定时 20k（40% × 50k 回退）
    expect(scheduledAgent.compaction!.keepRecentTokens!).toBeLessThan(
      normalAgent.compaction!.keepRecentTokens!,
    );
  });

  test("1.6.0：策略变化会让既有会话重新下发压缩设置", async () => {
    ensureMockProvider();
    const store = new DatabaseStore();
    store.saveModelMetadata({
      providerId: "mock",
      modelId: "deepseek-chat",
      auto: null,
      manual: { contextWindow: 1_000_000 },
      updatedAt: Date.now(),
    });
    const agent = store.getAgent("agent-default")!;
    store.saveAgent({ ...agent, model: { ...agent.model, provider: "mock", modelId: "deepseek-chat" } });
    AgentManager.getInstance().reloadModels();
    AgentManager.getInstance().applyContextPolicy(DEFAULT_CONTEXT_POLICY);

    const sessionId = "terminal-main:policy-refresh";
    await AgentManager.getInstance().chat("agent-default", sessionId, "hello");
    const session = store.getSession("channel_session", `agent-default:${sessionId}`);
    const harness = AgentManager.getInstance().getHarness()!;
    const readKeepRecent = async () => {
      const conv = await harness.conversation(Number(session!.conversationId) as never, BACKGROUND_CONTEXT);
      return (await conv!.agent(BACKGROUND_CONTEXT)).compaction?.keepRecentTokens;
    };
    expect(await readKeepRecent()).toBe(
      deriveKeepRecentTokens(DEFAULT_CONTEXT_POLICY, 1_000_000, "normal"),
    );

    const tightened = { ...structuredClone(DEFAULT_CONTEXT_POLICY), keepRecentCapTokens: 8_192 };
    AgentManager.getInstance().applyContextPolicy(tightened);
    await AgentManager.getInstance().chat("agent-default", sessionId, "again");

    expect(await readKeepRecent()).toBe(deriveKeepRecentTokens(tightened, 1_000_000, "normal"));
    expect(await readKeepRecent()).toBe(8_192);
  });

  test("1.7.0：fit-images 常驻扩展接入会话", async () => {
    ensureMockProvider();
    const store = new DatabaseStore();
    const agent = store.getAgent("agent-default")!;
    store.saveAgent({ ...agent, model: { ...agent.model, provider: "mock", modelId: "deepseek-chat" } });
    AgentManager.getInstance().reloadModels();

    const sessionId = "terminal-main:fit-images-ext";
    await AgentManager.getInstance().chat("agent-default", sessionId, "hello");
    const session = store.getSession("channel_session", `agent-default:${sessionId}`);
    const harness = AgentManager.getInstance().getHarness()!;
    const conv = await harness.conversation(Number(session!.conversationId) as never, BACKGROUND_CONTEXT);
    const configured = await conv!.agent(BACKGROUND_CONTEXT);
    expect(configured.extensions.some((ext) => ext.name === "fit-images")).toBe(true);
  });

  test("1.7.0：/continue 在已结束会话上收敛为中文提示", async () => {
    ensureMockProvider();
    const store = new DatabaseStore();
    const agent = store.getAgent("agent-default")!;
    store.saveAgent({ ...agent, model: { ...agent.model, provider: "mock", modelId: "deepseek-chat" } });
    AgentManager.getInstance().reloadModels();

    const sessionId = "terminal-main:continue-finished";
    await AgentManager.getInstance().chat("agent-default", sessionId, "hello");

    const parsed = commandRouter.parse("/continue");
    expect(parsed.kind).toBe("command");
    if (parsed.kind !== "command") return;
    const res = await commandRouter.execute(parsed.def, {
      agentId: "agent-default",
      sessionId,
      channel: "terminal",
      args: [],
      rest: "",
      reply: async () => {},
    });
    expect(res.ok).toBe(false);
    expect(res.content).toContain("没有可继续的未完成上下文");
  });

  test("1.7.0：turn_limit 中断后通过 /continue 断点续跑且不重复插入用户消息", async () => {
    ensureMockProvider();
    const store = new DatabaseStore();
    const agent = store.getAgent("agent-default")!;
    store.saveAgent({
      ...agent,
      model: { ...agent.model, provider: "mock", modelId: "deepseek-chat" },
      skills: ["datetime"],
    });
    AgentManager.getInstance().reloadModels();

    const sessionId = "terminal-main:continue-turn-limit";
    store.setConfig("agent_max_turns", "1");
    let caught = "";
    try {
      await AgentManager.getInstance().chat("agent-default", sessionId, "trigger continue tool");
    } catch (err) {
      caught = String(err);
    } finally {
      store.setConfig("agent_max_turns", "0");
    }
    expect(caught).toContain("turn_limit");

    const parsed = commandRouter.parse("/continue");
    expect(parsed.kind).toBe("command");
    if (parsed.kind !== "command") return;
    const res = await commandRouter.execute(parsed.def, {
      agentId: "agent-default",
      sessionId,
      channel: "terminal",
      args: [],
      rest: "",
      reply: async () => {},
    });
    expect(res.ok).toBe(true);
    expect(res.content).toBe("hello from mock");
    expect((res.data as { continued?: boolean } | undefined)?.continued).toBe(true);

    // 确认续跑只提交 continue submission，不会追加第二条 user 消息
    const session = store.getSession("channel_session", `agent-default:${sessionId}`);
    const harness = AgentManager.getInstance().getHarness()!;
    const conv = await harness.conversation(Number(session!.conversationId) as never, BACKGROUND_CONTEXT);
    const view = await conv.context(BACKGROUND_CONTEXT);
    const userMsgs = view.entries.flatMap((e) => (e.model ?? []).filter((m) => m.role === "user"));
    expect(userMsgs.length).toBe(1);
  });
});
