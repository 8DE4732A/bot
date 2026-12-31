import { api } from "../api";
import { useEffect, useState, type ReactNode } from "react";
import { Icon } from "../components/ui";
import type { Agent, SessionRow } from "../types";
import "../styles/workbench.css";

type Route = { agentId: string; sessionId: string };
type Props = {
  workspace: string;
  agents: Agent[] | null;
  rows: SessionRow[] | null;
  error: string | null;
  health: Record<string, boolean>;
  connected?: boolean;
  target?: string;
  render: (
    route: Route,
    row: SessionRow | undefined,
    draftKey: string,
  ) => ReactNode;
};

// Only this tab and workspace. No shared localStorage, URL payloads or server-side drafts.
export function readTab<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export function saveTab(key: string, value: unknown) {
  try {
    if (value === undefined) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* A restricted WebView can still keep the live React state. */
  }
}

const same = (a: Route | undefined, b: Route) =>
  a?.agentId === b.agentId && a.sessionId === b.sessionId;
const sourceNames: Record<string, string> = {
  local: "本地",
  telegram: "Telegram",
  weixin: "微信",
  qq: "QQ",
  feishu: "飞书",
  wecom: "企微",
  terminal: "终端",
  "web-playground": "Web",
};
function title(row: SessionRow) {
  return row.channelInstanceId === "local"
    ? "本地会话"
    : [row.peerId, row.senderId, row.threadId && "话题 " + row.threadId]
        .filter(Boolean)
        .join(" / ");
}

export function DesktopWorkspace({
  workspace,
  agents,
  rows,
  error,
  health,
  connected,
  target,
  render,
}: Props) {
  const key = (kind: string, ...parts: string[]) =>
    JSON.stringify(["bot.desk", workspace, kind, ...parts]);
  const [selected, setSelected] = useState(() =>
    readTab<Route | undefined>(key("selected"), undefined),
  );
  const [locals, setLocals] = useState(() =>
    readTab<Route[]>(key("locals"), []),
  );
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [agentId, setAgentId] = useState("");
  const available = (rows ?? []).filter(
    (row): row is SessionRow & Route => !!row.sessionId,
  );
  const [titles, setTitles] = useState<Record<string, string>>({});
  useEffect(() => {
    let stop = false;
    const todo = available
      .filter(
        (r) => r.channelInstanceId === "local" && !titles[r.conversationId],
      )
      .slice(0, 30);
    void (async () => {
      for (const r of todo) {
        if (stop) return;
        try {
          const h = await api.sessionHistory(String(r.conversationId));
          const raw =
            h.messages
              .find((m) => m.role === "user")
              ?.text.replace(/^<context>[\s\S]*?<\/context>\s*/, "") ?? "";
          const [body, meta] = raw.split("[desk-files]");
          const first =
            body.trim().slice(0, 60) ||
            (meta && JSON.parse(meta.split("\n")[0])?.[0]?.name);
          if (typeof first !== "string") continue;
          if (!stop && first)
            setTitles((old) => ({ ...old, [r.conversationId]: first }));
        } catch {}
      }
    })();
    return () => {
      stop = true;
    };
  }, [rows]);
  const label = (row: SessionRow) => titles[row.conversationId] || title(row);
  const active = available.find((r) => same(selected, r));
  const agent = agents?.find((a) => a.id === selected?.agentId);
  const unsaved = locals.filter(
    (local) => !available.some((r) => same(local, r)),
  );
  function select(next: Route) {
    const route = { agentId: next.agentId, sessionId: next.sessionId };
    setSelected(route);
    saveTab(key("selected"), route);
    setCreating(false);
    setDrawer(false);
  }
  function begin() {
    setAgentId(agent?.id ?? agents?.[0]?.id ?? "");
    setCreating(true);
    setDrawer(true);
  }
  function create() {
    if (!agents?.some((a) => a.id === agentId)) return;
    const next = { agentId, sessionId: "local:" + crypto.randomUUID() };
    const entries = [next, ...unsaved];
    setLocals(entries);
    saveTab(key("locals"), entries);
    setQuery("");
    select(next);
  }
  useEffect(() => {
    if (!rows || !agents) return;
    if (target) {
      const requested = available.find(
        (r) => target === "conversation=" + r.conversationId,
      );
      if (requested) select(requested);
      else if (agents.some((a) => a.id === target)) {
        setAgentId(target);
        setDrawer(true);
        setCreating(true);
      }
      history.replaceState(null, "", "#/chat");
    } else if (!selected && available.length) {
      select(available[0]);
    }
  }, [rows, agents, target, selected]);
  const showing =
    agent && selected && (active || unsaved.some((r) => same(selected, r)));
  const needle = query.trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(needle);
  let count = 0;
  return (
    <div
      className={"desk" + (drawer ? " desk--open" : "")}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          setDrawer(false);
          setCreating(false);
        }
      }}
    >
      {drawer && (
        <button
          className="desk-shade"
          aria-label="关闭会话列表"
          onClick={() => setDrawer(false)}
        />
      )}
      <aside className="desk-rail" aria-label="会话列表">
        <button className="desk-new" onClick={begin}>
          <Icon name="plus" />
          新建会话
        </button>
        {creating && (
          <form
            className="desk-create"
            onSubmit={(e) => {
              e.preventDefault();
              create();
            }}
          >
            <label>
              选择 Agent
              <select
                autoFocus
                className="select"
                value={agentId}
                onChange={(e) => setAgentId(e.target.value)}
              >
                {agents?.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <div>
              <button
                className="btn btn--secondary btn--sm"
                type="button"
                onClick={() => setCreating(false)}
              >
                取消
              </button>
              <button className="btn btn--primary btn--sm" disabled={!agentId}>
                创建本地会话
              </button>
            </div>
          </form>
        )}
        <label className="desk-search">
          <Icon name="search" size={15} />
          <input
            type="search"
            placeholder="搜索会话、渠道或 Agent"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <nav className="desk-list" aria-label="按 Agent 分组">
          {agents?.map((a) => {
            const items = [
              ...unsaved
                .filter((r) => r.agentId === a.id)
                .map((r) => ({ route: r, row: undefined })),
              ...available
                .filter((r) => r.agentId === a.id)
                .map((row) => ({ route: row, row })),
            ].filter(({ route, row }) =>
              matches(
                [
                  a.name,
                  route.sessionId,
                  row ? label(row) : "本地会话",
                  row && sourceNames[row.channelInstanceId.split("-")[0]],
                ].join(" "),
              ),
            );
            if (!items.length) return null;
            count += items.length;
            return (
              <section key={a.id}>
                <h2>{a.name}</h2>
                {items.map(({ route, row }) => {
                  const id = row?.channelInstanceId ?? "local";
                  const source = sourceNames[id.split("-")[0]] ?? id;
                  const state = row?.busy
                    ? "运行中"
                    : row?.online
                      ? health[id] === undefined
                        ? "已加载"
                        : health[id]
                          ? "在线"
                          : "异常"
                      : row?.deliverable
                        ? "离线"
                        : "";
                  return (
                    <button
                      key={route.sessionId}
                      className="desk-item"
                      aria-current={same(selected, route) ? "page" : undefined}
                      onClick={() => select(route)}
                      title={id + " / " + (row ? title(row) : route.sessionId)}
                    >
                      <i
                        aria-hidden
                        style={{
                          background:
                            "hsl(" +
                            Array.from(a.id).reduce(
                              (v, c) => (v * 31 + c.charCodeAt(0)) % 360,
                              0,
                            ) +
                            " 35% 45%)",
                        }}
                      >
                        {Array.from(a.name)[0]}
                      </i>
                      <span>{row ? label(row) : "新会话"}</span>
                      <small>
                        {a.name} · {source}
                        {row && row.lastActiveAt > 10000 && (
                          <time>
                            {new Date(row.lastActiveAt).toLocaleDateString(
                              undefined,
                              { month: "numeric", day: "numeric" },
                            )}
                          </time>
                        )}
                        {state && (
                          <span
                            className={
                              row?.busy || (row?.online && health[id])
                                ? "desk-live"
                                : ""
                            }
                          >
                            {" "}
                            · {state}
                          </span>
                        )}
                      </small>
                    </button>
                  );
                })}
              </section>
            );
          })}
          {error ? (
            <p role="alert">{error}</p>
          ) : (
            !count && rows && <p>{needle ? "没有匹配的会话" : "暂无会话"}</p>
          )}
        </nav>
        <footer>
          <button
            onClick={() => {
              setDrawer(false);
              location.hash = "/overview";
            }}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="3" />
              <path d="M10 2h4l.8 2.5 2 .9 2.4-1.1 2 3.5-1.9 1.8v4.8l1.9 1.8-2 3.5-2.4-1.1-2 .9L14 22h-4l-.8-2.5-2-.9-2.4 1.1-2-3.5 1.9-1.8V9.6L2.8 7.8l2-3.5 2.4 1.1 2-.9Z" />
            </svg>
            设置
          </button>
          <small className={connected ? "desk-live" : ""}>
            {connected ? "● 网关在线" : "正在重连"}
          </small>
        </footer>
      </aside>
      <main className="desk-content">
        <button className="desk-toggle" onClick={() => setDrawer(true)}>
          <Icon name="layers" />
          会话列表
        </button>
        {showing && selected ? (
          render(
            selected,
            active,
            key(
              "draft",
              selected.agentId,
              selected.sessionId,
              selected.sessionId.startsWith("local:")
                ? ""
                : String(active?.conversationId),
            ),
          )
        ) : (
          <div className="desk-welcome">
            <Icon name="message" size={32} />
            <strong>
              {!agents || !rows
                ? "正在加载会话…"
                : selected
                  ? "请选择其他会话"
                  : "开始一段对话"}
            </strong>
            <button className="btn btn--primary" onClick={begin}>
              选择 Agent 新建
            </button>
          </div>
        )}
      </main>
    </div>
  );
}
