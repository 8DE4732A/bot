// Disposable Gateway. Only the model, history source and IM adapters are simulated.
import { DatabaseManager } from "../src/database/index.ts";
import { DatabaseStore } from "../src/config/database-store.ts";
import { AgentManager } from "../src/core/agent-manager.ts";
import { ChannelManager } from "../src/channels/manager.ts";
import { AdminWebServer } from "../src/server/server.ts";
import { mkdtempSync } from "node:fs";
process.chdir(mkdtempSync("/tmp/desk-test-"));
DatabaseManager.getInstance(process.cwd() + "/bot.sqlite");
const store = new DatabaseStore();
store.saveAgent({
  id: "echo",
  name: "开发助手",
  model: { provider: "test", modelId: "test" },
  instructions: "",
  workspaceDir: process.cwd() + "/workspace",
} as any);
for (const [id, agentId, peer, conversationId] of [
  ["telegram-test", "echo", "版本发布", "42"],
  ["feishu-test", "echo", "客户端研发", "43"],
  ["weixin-test", "agent-default", "周末行程", "44"],
]) {
  store.saveChannel({
    id,
    name: id,
    type: id.split("-")[0],
    enabled: true,
    boundAgentId: agentId,
    credentials: {},
    updatedAt: 1,
  });
  for (const [channelInstanceId, peerId] of [
    [id, peer],
    ["channel_session", agentId + ":" + id + ":" + peer],
  ]) {
    store.saveSession({
      channelInstanceId,
      peerId,
      agentId,
      conversationId,
      createdAt: 1,
      lastActiveAt: 1,
    });
  }
  ChannelManager.getInstance().register({
    id,
    sendMessage: async () => console.log("OUTBOUND"),
  } as any);
}
const manager = AgentManager.getInstance() as any;
manager.getHarness = () => ({
  conversation: async (id) => ({
    context: async () => ({
      entries: (id === 42
        ? [
            ["user", "帮我检查一下这次发布的安装包。"],
            ["toolResult", "arm64 · OK\nx86_64 · OK"],
            [
              "assistant",
              "两种架构的签名检查都通过了。\n\n- **Apple Silicon** 的 DMG 已验证\n- **Intel** 的 ZIP 已验证",
            ],
          ]
        : [["user", "下午有空吗？"]]
      ).map(([role, text]) => ({
        model: [
          { role, toolName: "verify_build", content: [{ type: "text", text }] },
        ],
      })),
    }),
  }),
});
manager.chatTurn = async (a, s, m, cb, opts, active) => {
  console.log("TURN", s, opts.source);
  for (const listener of manager.turnListeners) {
    listener(a, s, {
      toolCall: { name: "check_artifacts", status: "running" },
    });
    listener(a, s, { delta: "正在核对两份安装包的校验值。" });
  }
  for (let i = 0; i < 600; i++) {
    if (active.controller.signal.aborted) {
      console.log("ABORTED");
      return "";
    }
    await Bun.sleep(100);
  }
  return "ok";
};
const server = new AdminWebServer(0, "127.0.0.1", {
  authToken: crypto.randomUUID(),
});
const port = await server.start();
console.log("READY " + port);
setTimeout(() => process.exit(), 120000);
