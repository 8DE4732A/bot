import { Cards, endpoint, useFiles } from "./Files";
import { useEffect, useRef, useState } from "react";
import { api, authToken } from "../api";
import { useAsync } from "../components/ui";
import type { SessionHistory, SessionRow } from "../types";
import { DesktopWorkspace, readTab, saveTab } from "./DesktopWorkspace";
import { Timeline } from "./SessionsView";

type Route = { agentId: string; sessionId: string };
type Frame = {
  seq: number;
  kind: string;
  data: {
    delta?: string;
    name?: string;
    status?: string;
    source?: string;
    text?: string;
    error?: string;
  };
};

function Conversation({
  route,
  row,
  draftKey,
  visible,
  agent,
}: {
  agent?: import("../types").Agent;
  route: Route;
  row?: SessionRow;
  draftKey?: string;
  visible?: boolean;
}) {
  const { agentId, sessionId } = route;
  const [history, setHistory] = useState<SessionHistory>();
  const pendingText = useRef("");
  const [submitted, setSubmitted] = useState("");
  const [live, setLive] = useState("");
  const [draft, setDraftText] = useState(() =>
    draftKey ? readTab<string>(draftKey, "") : "",
  );
  function setDraft(value: string) {
    setDraftText(value);
    if (draftKey) saveTab(draftKey, value || undefined);
  }
  const [notice, setNotice] = useState("");
  const url = endpoint(agentId, sessionId, row && String(row.conversationId));
  const upload = useFiles(draftKey + "-files", url, setNotice);
  const hasFiles = !!draftKey && upload.files.length > 0;
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = area.current;
    if (el && draftKey && visible) {
      el.style.height = "auto";
      el.style.height = el.scrollHeight + "px";
    }
  }, [draft, visible, draftKey]);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [queued, setQueued] = useState(0);
  const [pending, setPending] = useState(false);
  const socket = useRef<WebSocket | null>(null);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let stopped = false,
      revision = 0,
      timer = 0;
    async function refresh() {
      const version = ++revision;
      try {
        const found = await api.findSession(agentId, sessionId);
        const snapshot =
          found && (await api.sessionHistory(String(found.conversationId)));
        if (!stopped && version === revision) setHistory(snapshot ?? undefined);
      } catch {
        if (!stopped) setNotice("历史同步失败");
      }
    }
    async function connect() {
      const token = await authToken();
      if (stopped) return;
      const url = new URL("/api/gateway/ws", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(url, token ? ["bot.v1", token] : []);
      socket.current = ws;
      let seq = 0,
        running = false;
      const rpc = (method: string) =>
        ws.send(
          JSON.stringify({
            id: method,
            method,
            params: { agentId, sessionId },
          }),
        );
      ws.onopen = () => rpc("session.attach");
      function accept(e: Frame, replay: boolean) {
        if (e.seq && e.seq <= seq) return;
        if (e.seq) seq = e.seq;
        if (e.kind === "turn_start") {
          running = true;
          setBusy(true);
          if (e.data.source)
            setNotice(
              "本轮来源 · " +
                (e.data.source === "desktop" ? "工作台" : e.data.source),
            );
          setLive("");
        } else if (e.kind === "turn_end") {
          running = false;
          setSubmitted("");
          setBusy(false);
          setLive("");
          if (!replay) {
            if (e.data.error) setNotice("本轮失败，请检查运行状态");
            void refresh();
            rpc("session.status");
          }
        } else if (e.kind === "delta" && running)
          setLive((t) => t + e.data.delta);
        else if (e.kind === "tool" && running)
          setLive(
            (t) =>
              t +
              "\n⚙ " +
              e.data.name +
              " · " +
              (e.data.status === "running"
                ? "执行中"
                : e.data.status === "done"
                  ? "完成"
                  : e.data.status) +
              "\n",
          );
        else if (!replay && e.kind === "platform" && e.data.text)
          setNotice(e.data.text);
      }
      ws.onmessage = ({ data }) => {
        if (stopped) return;
        const { id, method, params, result, error } = JSON.parse(data);
        if (id === "submit") setPending(false);
        if (id === "cancel") rpc("session.status");
        if (error) return setNotice(String(error));
        if (method === "event") accept(params, false);
        if (id === "session.attach") {
          setLive("");
          for (const e of result.events) accept(e, true);
          if (result.truncated && running)
            setNotice("实时片段不完整，结束后同步历史");
          void refresh();
          rpc("session.status");
          setReady(true);
        }
        if (id === "session.status") {
          setQueued(result.queued);
          setBusy(running || result.busy);
        }
        if (id === "submit") {
          if (
            result.accepted === "immediate" ||
            result.accepted === "interrupt"
          )
            setSubmitted(pendingText.current);
          if (draftKey) upload.clear();
          setDraft("");
          if (result.delivered) setNotice("已向所选渠道投递文本");
          else if (result.accepted !== "command")
            setNotice(
              result.position ? "排队位置 " + result.position : "已提交",
            );
          rpc("session.status");
        }
      };
      ws.onclose = () => {
        if (stopped) return;
        setReady(false);
        setPending(false);
        setNotice("连接中断，请核对历史后再重试。不会自动重发");
        timer = window.setTimeout(connect, 1800);
      };
    }
    void connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      socket.current?.close();
    };
  }, [agentId, sessionId]);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [live, history, visible]);

  function send(method = "prompt.submit", mode = "queue") {
    const ws = socket.current;
    if (!ready || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (
      method === "desktop.deliver" &&
      (!row?.deliverable ||
        !confirm(
          "直接发送以下文本至 " +
            [row.channelInstanceId, row.peerId, row.senderId, row.threadId]
              .filter(Boolean)
              .join(" / ") +
            "？\n\n" +
            draft,
        ))
    )
      return;
    const cancel = method === "session.cancel";
    if (
      !cancel &&
      (pending ||
        upload.loading ||
        (!draft.trim() && !hasFiles) ||
        (hasFiles && method !== "prompt.submit"))
    )
      return;
    setNotice("");
    pendingText.current = draft || upload.files.map((f) => f.name).join(", ");
    setPending(!cancel);
    ws.send(
      JSON.stringify({
        id: cancel ? "cancel" : "submit",
        method,
        params: {
          agentId,
          sessionId,
          mode,
          files:
            !cancel && hasFiles ? upload.files.map((f) => f.id) : undefined,
          message: cancel ? undefined : draft,
          conversationId: row && String(row.conversationId),
        },
      }),
    );
  }
  return (
    <section
      className="chat"
      onDragOver={(e) => {
        if (draftKey) e.preventDefault();
      }}
      onDrop={(e) => {
        if (draftKey) {
          e.preventDefault();
          if (!pending) void upload.add(e.dataTransfer.files);
        }
      }}
      style={draftKey ? undefined : { minWidth: 0, height: "78vh" }}
    >
      <div className="chat__bar">
        <strong>
          {agent && (
            <>
              {agent.name} <small>{agent.model.modelId} · </small>
            </>
          )}
          {sessionId.startsWith("local:")
            ? "本地会话"
            : row
              ? [row.channelInstanceId, row.peerId, row.senderId, row.threadId]
                  .filter(Boolean)
                  .join(" / ")
              : "本地会话"}
        </strong>
        <span>
          {!ready ? "正在连接…" : busy ? "● 运行中" : "已连接"} · 排队 {queued}
        </span>
      </div>
      <div className="chat__log" ref={log}>
        {draftKey && !history?.messages.length && !busy && !submitted && (
          <div className="desk-welcome">
            <strong>和 {agent?.name} 一起开始</strong>
            <span>粘贴截图或拖入文件 · ⌘ / Ctrl + Enter 发送</span>
          </div>
        )}
        {!!history?.messages.length && (
          <Timeline
            history={history}
            url={draftKey ? url : undefined}
            name={agent?.name}
          />
        )}
        {submitted && (
          <div className="timeline__row timeline__row--user">
            <span className="timeline__who">工作台</span>
            <div className="timeline__bubble timeline__bubble--user">
              {submitted}
            </div>
          </div>
        )}
        {busy && (
          <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {live || "思考中…"}
          </div>
        )}
      </div>
      <div
        className="desk-compose"
        style={{ padding: 12, overflowWrap: "anywhere" }}
      >
        <div role="status">{notice}</div>
        {(!draftKey || !sessionId.startsWith("local:")) && (
          <small>
            默认不回发 IM。后续回答可能引用历史，私密内容请新建本地会话。
          </small>
        )}
        {draftKey && (
          <>
            <input
              hidden
              multiple
              type="file"
              ref={upload.picker}
              onChange={(e) => {
                if (!pending && e.target.files) void upload.add(e.target.files);
                e.target.value = "";
              }}
            />
            <Cards
              files={upload.files}
              url={url}
              remove={pending ? undefined : upload.remove}
            />
            {upload.loading && <small>正在上传…</small>}
            {upload.files.some((f) => f.mime.startsWith("image/")) && (
              <small>
                视觉能力未知时只提供文件路径，不支持视觉的模型会拒绝图片。
              </small>
            )}
          </>
        )}
        <textarea
          ref={area}
          onPaste={(e) => {
            if (draftKey && e.clipboardData.files.length) {
              e.preventDefault();
              void upload.add(e.clipboardData.files);
            }
          }}
          className="input"
          rows={draftKey ? 1 : 3}
          style={{ width: "100%" }}
          placeholder="输入消息，⌘ / Ctrl + Enter 提交"
          disabled={pending}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") send();
          }}
        />
        <div className="chips">
          {draftKey && (
            <button
              className="desk-add"
              aria-label="添加附件"
              title="图片、PDF 或 UTF-8 文本 · 最多 4 个，每个 8 MiB"
              disabled={pending || upload.loading}
              onClick={() => upload.picker.current?.click()}
            >
              ＋
            </button>
          )}
          <button
            className="btn btn--primary"
            disabled={
              !ready ||
              pending ||
              upload.loading ||
              (!draft.trim() && !hasFiles)
            }
            aria-label={busy ? "排队" : "提交给 Agent"}
            onClick={() => send()}
          >
            {draftKey ? "↑" : busy ? "排队" : "提交给 Agent"}
          </button>
          {busy && (
            <button
              className="btn btn--secondary"
              disabled={
                pending || upload.loading || (!draft.trim() && !hasFiles)
              }
              onClick={() => send("prompt.submit", "interrupt")}
            >
              打断并提交
            </button>
          )}
          {(busy || queued > 0) && (
            <button
              className="btn btn--danger"
              onClick={() => send("session.cancel")}
            >
              停止并清队列
            </button>
          )}
          {row?.deliverable && row.online && (
            <button
              className="btn btn--secondary"
              disabled={
                hasFiles || upload.loading || !ready || pending || !draft.trim()
              }
              onClick={() => send("desktop.deliver")}
            >
              直接发送至原 IM…
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

export function ChatView({
  initialAgentId,
  workspace,
  visible,
  connected,
}: {
  initialAgentId?: string;
  workspace?: string;
  visible?: boolean;
  connected?: boolean;
}) {
  const agents = useAsync(() => api.listAgents(), []);
  const sessions = useAsync(() => api.listSessions(), []);
  const [query, setQuery] = useState("");
  const [health, setHealth] = useState<Record<string, boolean>>({});
  const [choice, setChoice] = useState<Route>();
  useEffect(() => {
    const interval = setInterval(() => sessions.reload(), 5000);
    const update = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.type === "channel.health")
        setHealth((old) => ({ ...old, [detail.channelId]: detail.ok }));
      if (detail.type === "chat.turn" || detail.type === "channel.status")
        sessions.reload();
    };
    window.addEventListener("bot:event", update);
    return () => {
      clearInterval(interval);
      window.removeEventListener("bot:event", update);
    };
  }, []);
  const rows = sessions.data ?? [];
  const previousVisible = useRef(visible);
  useEffect(() => {
    if (workspace && visible && !previousVisible.current) agents.reload();
    previousVisible.current = visible;
  }, [workspace, visible]);
  if (workspace)
    return (
      <DesktopWorkspace
        workspace={workspace}
        agents={agents.data}
        rows={sessions.data}
        error={agents.error || sessions.error}
        health={health}
        connected={connected}
        target={visible ? initialAgentId : undefined}
        render={(route, row, key) => (
          <Conversation
            key={key}
            route={route}
            row={row}
            draftKey={key}
            agent={agents.data?.find((a) => a.id === route.agentId)}
            visible={visible}
          />
        )}
      />
    );
  const selected =
    choice ??
    rows.find((r) => "conversation=" + r.conversationId === initialAgentId);
  const row = rows.find(
    (r) =>
      r.agentId === selected?.agentId && r.sessionId === selected?.sessionId,
  );
  return (
    <div className="page" style={{ maxWidth: 1500 }}>
      <h1 className="page__title" style={{ marginBottom: 16 }}>
        会话工作台
      </h1>
      <div className="sessions-layout">
        <aside className="sessions-list">
          <input
            className="input"
            placeholder="筛选渠道或会话"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {agents.data?.map((agent) => (
            <div key={agent.id}>
              <div className="chat__bar">
                <strong>{agent.name}</strong>
                <button
                  className="btn btn--secondary btn--sm"
                  onClick={() =>
                    setChoice({
                      agentId: agent.id,
                      sessionId: "local:" + crypto.randomUUID(),
                    })
                  }
                >
                  ＋ 本地
                </button>
              </div>
              {rows
                .filter(
                  (r) =>
                    r.agentId === agent.id &&
                    r.sessionId &&
                    r.sessionId.toLowerCase().includes(query.toLowerCase()),
                )
                .map((r) => (
                  <button
                    key={r.conversationId}
                    className={"session-row" + (row === r ? " is-active" : "")}
                    onClick={() =>
                      setChoice({ agentId: r.agentId, sessionId: r.sessionId! })
                    }
                  >
                    <span className="session-row__main">
                      <span className="session-row__peer">
                        {r.peerId} {r.senderId && "· " + r.senderId}{" "}
                        {r.threadId && " · 话题 " + r.threadId}
                      </span>
                      <span className="session-row__meta">
                        {r.channelInstanceId}{" "}
                        {r.online
                          ? health[r.channelInstanceId] === undefined
                            ? "· 已加载"
                            : health[r.channelInstanceId]
                              ? "· 在线"
                              : "· 异常"
                          : r.deliverable
                            ? "· 离线"
                            : ""}{" "}
                        {r.busy && "· 运行中"}
                      </span>
                    </span>
                  </button>
                ))}
            </div>
          ))}
          {agents.error || sessions.error}
        </aside>
        {selected?.sessionId ? (
          <Conversation
            key={JSON.stringify([selected.agentId, selected.sessionId])}
            route={{ agentId: selected.agentId, sessionId: selected.sessionId }}
            row={row}
          />
        ) : (
          <div className="sessions-detail">
            选择已有会话，或在 Agent 旁新建本地会话。
          </div>
        )}
      </div>
    </div>
  );
}
