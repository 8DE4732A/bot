import type { InboundMessage } from "./base.ts";

type Inbound = Pick<InboundMessage, "channelInstanceId" | "peerId" | "conversationType" | "senderId" | "threadId">;

// Legacy direct routes stay byte-for-byte identical. Group scopes live solely
// in channel_session, never as synthetic peers usable by a channel adapter.
export function inboundSession(message: Inbound): string {
  const { channelInstanceId, peerId, senderId, threadId } = message;
  if (message.conversationType !== "group") return channelInstanceId + ":" + peerId;
  if (!senderId) throw new Error("群消息缺少发送者标识");
  return "group-v1:" + JSON.stringify([channelInstanceId, peerId, senderId, threadId ?? ""]);
}

export function groupScope(id: string) {
  if (!id.startsWith("group-v1:")) return;
  try {
    const parts = JSON.parse(id.slice("group-v1:".length));
    if (!Array.isArray(parts) || parts.length !== 4 || !parts.every(v => typeof v === "string")) return;
    const [channelInstanceId, peerId, senderId, threadId] = parts as string[];
    if (!channelInstanceId || !peerId || !senderId) return;
    return { channelInstanceId, peerId, senderId, threadId };
  } catch { return; }
}
