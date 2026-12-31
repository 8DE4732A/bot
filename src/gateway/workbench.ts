import type { DatabaseStore } from "../config/database-store.ts";

type Routes = Pick<DatabaseStore, "getSessionByConversation" | "getSession" | "getChannel">;

// Only the original pair of durable mappings can authorize desktop delivery.
// A derived sidebar label, stale selection or scheduler fallback is insufficient.
export function destination(store: Routes, agent: string, session: string, conversation: string) {
  const row = store.getSessionByConversation(conversation);
  const mapping = store.getSession("channel_session", agent + ":" + session);
  if (!row || !mapping || String(mapping.conversationId) !== conversation ||
      mapping.agentId !== agent || row.agentId !== agent ||
      row.channelInstanceId === "channel_session" || row.channelInstanceId.includes(":") ||
      !row.peerId || session !== row.channelInstanceId + ":" + row.peerId) return;
  const channel = store.getChannel(row.channelInstanceId);
  if (channel?.enabled && channel.boundAgentId === agent) return row;
}
