import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdminWebServer } from "../src/server/server.ts";
import { AgentManager } from "../src/core/agent-manager.ts";
import { DatabaseStore } from "../src/config/database-store.ts";
import { DatabaseManager } from "../src/database/index.ts";
import { ChannelManager } from "../src/channels/manager.ts";
import { SessionHub } from "../src/gateway/session-hub.ts";

test("mock IM and authenticated workbench share replay, only explicit text is delivered", async () => {
  DatabaseManager.getInstance(join(mkdtempSync(join(tmpdir(), "desk-")), "bot.sqlite"));
  const store = new DatabaseStore();
  const agentId = "agent-default";
  const channelInstanceId = "telegram-desk-test";
  const peerId = "peer:42";
  const sessionId = channelInstanceId + ":" + peerId;
  const conversationId = "804960";
  const params = { agentId, sessionId, conversationId };
  const channel = { id: channelInstanceId, type: "telegram", name: "Test", enabled: true, boundAgentId: agentId, credentials: {}, updatedAt: 1 };
  store.saveChannel(channel);
  const row = { agentId, channelInstanceId, peerId, conversationId, createdAt: 1, lastActiveAt: 1 };
  store.saveSession(row);
  store.saveSession({ ...row, channelInstanceId: "channel_session", peerId: agentId + ":" + sessionId });
  const manager = AgentManager.getInstance();
  const channels = ChannelManager.getInstance();
  const original = manager.chat;
  const sent: string[] = [];
  const turns: string[] = [];
  channels.register({
    ...channel, start: async () => {}, stop: async () => {},
    async sendMessage(peer, text) { sent.push(peer + "/" + text); },
  });
  const token = crypto.randomUUID();
  const server = new AdminWebServer(0, "127.0.0.1", { authToken: token });
  const port = await server.start();
  manager.chat = async (agent, session, text) => {
    turns.push(agent + "/" + session + "/" + text);
    SessionHub.getInstance().emitForTest(agent + ":" + session, "delta", { delta: text });
    return "answer";
  };
  let ws: WebSocket | undefined;
  async function open(desktop = true) {
    const socket = new WebSocket("ws://127.0.0.1:" + port + "/api/gateway/ws" + (desktop ? "" : "?token=" + token), desktop ? ["bot.v1", token] : []);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("handshake"));
    });
    return socket;
  }
  function rpc(method: string, extra = {}): Promise<any> {
    return new Promise(resolve => {
      ws!.onmessage = e => {
        const frame = JSON.parse(String(e.data));
        if (frame.id === method) resolve(frame);
      };
      ws!.send(JSON.stringify({ id: method, method, params: { ...params, ...extra } }));
    });
  }
  try {
    ws = await open(false);
    await rpc("session.attach");
    expect((await rpc("desktop.deliver", { message: "wrong transport" })).error).toBeTruthy();
    ws.close();
    ws = await open();
    await rpc("session.attach");
    expect((await rpc("desktop.deliver", { message: "private", files: ["invalid"] })).error).toBeTruthy();
    expect((await rpc("prompt.submit", { message: "private" })).result.accepted).toBe("immediate");
    expect(sent).toEqual([]);
    ws.close();
    await channels.dispatchAndReply({ channelInstanceId, peerId, content: "mobile" });
    expect(sent).toEqual(["peer:42/answer"]);
    expect(turns).toEqual(["private", "mobile"].map(text => agentId + "/" + sessionId + "/" + text));
    ws = await open();
    expect((await rpc("desktop.deliver", { message: "unattached" })).error).toBeTruthy();
    const replay = (await rpc("session.attach")).result.events;
    expect(replay.slice(-2).map((e: any) => e.data.delta)).toEqual(["private", "mobile"]);
    expect((await rpc("desktop.deliver", { message: "public" })).result.delivered).toBe(true);
    store.saveChannel({ ...channel, enabled: false });
    expect((await rpc("desktop.deliver", { message: "stale" })).error).toBeTruthy();
    expect(sent).toEqual(["peer:42/answer", "peer:42/public"]);
  } finally {
    ws?.close();
    manager.chat = original;
    channels.unregister(channelInstanceId);
    await server.stop();
    store.deleteChannel(channelInstanceId);
  }
});
