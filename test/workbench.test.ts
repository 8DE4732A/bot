import { expect, test } from "bun:test";
import { destination } from "../src/gateway/workbench.ts";

test("desktop delivery requires both mappings and current binding, preserving peer delimiters", () => {
  const row = { channelInstanceId: "tg", peerId: "group:42", agentId: "a", conversationId: "7", createdAt: 0, lastActiveAt: 0 };
  const channel = { id: "tg", enabled: true, boundAgentId: "a", type: "telegram", name: "tg", credentials: {}, updatedAt: 1 };
  const store = {
    getChannel: () => channel,
    getSessionByConversation: () => row,
    getSession: (id: string, key: string) => id === "channel_session" && key === "a:tg:group:42" ? row : undefined,
  };
  const resolve = (id = "7") => destination(store, "a", "tg:group:42", id);
  expect(resolve()).toEqual(row);
  expect(resolve("8")).toBeUndefined();
  expect(destination(store, "a", "tg:group:43", "7")).toBeUndefined();
  channel.boundAgentId = "b";
  expect(resolve()).toBeUndefined();
  channel.boundAgentId = "a";
  channel.enabled = false;
  expect(resolve()).toBeUndefined();
});
