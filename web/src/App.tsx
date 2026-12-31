import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { api, isGatewayEvent, subscribeGatewayEvents } from "./api";
import { Icon, ToastProvider, fmtUptime } from "./components/ui";
import type { SystemStatus } from "./types";
import { AgentsView } from "./views/AgentsView";
import { AuditView } from "./views/AuditView";
import { ChannelsView } from "./views/ChannelsView";
import { ChatView } from "./views/ChatView";
import { ContextView } from "./views/ContextView";
import { McpView } from "./views/McpView";
import { OverviewView } from "./views/OverviewView";
import { ProvidersView } from "./views/ProvidersView";
import { ScheduledTasksView } from "./views/ScheduledTasksView";
import { SessionsView } from "./views/SessionsView";

/* ---------------- 视图注册表: 新增视图只需在此加一行 ---------------- */

type IconName = Parameters<typeof Icon>[0]["name"];

interface ViewDef {
  view: string;
  label: string;
  icon: IconName;
  render: (ctx: { navigate: (v: string) => void; agentId?: string; status: SystemStatus | null }) => ReactNode;
}

const VIEWS: ViewDef[] = [
  { view: "overview", label: "概览", icon: "grid", render: ({ navigate, status }) => <OverviewView onNavigate={navigate} status={status} /> },
  { view: "agents", label: "Agent", icon: "users", render: ({ agentId }) => <AgentsView create={agentId === "new"} /> },
  { view: "providers", label: "模型服务商", icon: "zap", render: () => <ProvidersView /> },
  { view: "channels", label: "对话渠道", icon: "swap", render: () => <ChannelsView /> },
  { view: "mcp", label: "MCP 服务", icon: "plug", render: () => <McpView /> },
  { view: "tasks", label: "定时任务", icon: "clock", render: () => <ScheduledTasksView /> },
  { view: "sessions", label: "会话浏览", icon: "layers", render: () => <SessionsView /> },
  { view: "context", label: "上下文", icon: "layers", render: () => <ContextView /> },
  { view: "chat", label: "会话工作台", icon: "message", render: ({ agentId }) => <ChatView initialAgentId={agentId} /> },
  { view: "audit", label: "审计日志", icon: "shield", render: () => <AuditView /> },
];

const GROUPS: Record<string, string> = {
  overview: "工作台",
  agents: "资源配置",
  tasks: "运行管理",
  chat: "对话与审计",
};

const VIEW_IDS = new Set(VIEWS.map((v) => v.view));

/* ---------------- 极简 hash 路由: #/<view>[/<param>] ---------------- */

interface Route {
  view: string;
  agentId?: string;
}

function parseHash(): Route {
  const raw = location.hash.replace(/^#\/?/, "");
  const [view, param] = raw.split("/");
  if (VIEW_IDS.has(view)) {
    return { view, agentId: param ? decodeURIComponent(param) : undefined };
  }
  return { view: "overview" };
}

export function navigate(path: string) {
  location.hash = path;
}

function useRoute(): Route {
  const [route, setRoute] = useState<Route>(parseHash);
  useEffect(() => {
    const onChange = () => setRoute(parseHash());
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

/* ---------------- 边栏运行时读数（10s 轮询） ---------------- */
function useRuntime() {
  const [status, setStatus] = useState<SystemStatus | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    let request = 0;
    const poll = async () => {
      const id = ++request;
      try {
        const data = await api.status();
        if (alive && id === request) {
          setStatus(data);
          setFailed(false);
        }
      } catch {
        if (alive && id === request) {
          setStatus(null);
          setFailed(true);
        }
      }
    };
    const onEvent = (event: Event) => {
      if (isGatewayEvent(event, "channel.status", "channel.health", "chat.turn", "audit.recorded")) void poll();
    };
    window.addEventListener("bot:event", onEvent);
    void poll();
    const timer = setInterval(poll, 10000);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("bot:event", onEvent);
    };
  }, []);

  return { status, failed };
}

const desktop = new URLSearchParams(location.search).get("desktop") === "1";

function Shell() {
  const route = useRoute();
  const activeItem = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeItem.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [route.view]);
  const { status, failed } = useRuntime();
  // A failed health poll must not unmount an active stream or clear its draft.
  const [workspace, setWorkspace] = useState<string>();
  useEffect(() => { if (status?.cwd) setWorkspace(status.cwd); }, [status?.cwd]);

  // 全局 Gateway 事件流 (四期 §6.1): 单连接订阅, 事件以 window CustomEvent
  // 分发——各视图监听 "bot:event" 做静默刷新 (跳 spinner 保滚动位置)
  useEffect(() => subscribeGatewayEvents(), []);

  const goto = useCallback((v: string) => navigate(`/${v}`), []);
  const current = VIEWS.find((v) => v.view === route.view) ?? VIEWS[0];

  return (
    <>
    {desktop && <div hidden={route.view !== "chat"}>
      {workspace ? <ChatView key={workspace} workspace={workspace} initialAgentId={route.agentId}
        visible={route.view === "chat"} connected={!!status} /> :
        <div className="desk-start">{failed ? "连接中断，正在重试…" : "正在连接工作区…"}</div>}
    </div>}
    {(!desktop || route.view !== "chat") && <div className="app">
      {desktop && <button className="desk-return" aria-label="返回会话" onClick={() => goto("chat")}>← 返回会话</button>}
      <aside className={desktop ? "sidebar desk-settings" : "sidebar"}>
        <div className="sidebar__brand">
          <div className="sidebar__logo" aria-hidden="true">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <rect x="3" y="6" width="18" height="14" rx="5" />
              <path d="M12 3v3M9 12v2m6-2v2" />
            </svg>
          </div>
          <span className="sidebar__title">Bot 控制台</span>
        </div>

        <nav className="sidebar__nav" aria-label="主导航">
          {VIEWS.filter(item => !desktop || item.view !== "chat").map((item) => (
            <Fragment key={item.view}>
              {GROUPS[item.view] && <div className="nav-group">{GROUPS[item.view]}</div>}
              <button
                ref={current.view === item.view ? activeItem : null}
                title={item.label}
                aria-label={item.label}
                className={`nav-item${current.view === item.view ? " is-active" : ""}`}
                onClick={() => goto(item.view)}
                aria-current={current.view === item.view ? "page" : undefined}
              >
                <Icon name={item.icon} />
                <span>{item.label}</span>
              </button>
            </Fragment>
          ))}
        </nav>

        <div className="sidebar__runtime">
          <div className="runtime-row">
            <span className="runtime-live">
              <span className={status ? "dot" : "dot dot--idle"} />
              {status ? "网关在线" : failed ? "连接失败" : "连接中"}
            </span>
            <span className="rt-val">{status ? fmtUptime(status.uptime) : "—"}</span>
          </div>
          <div className="runtime-row">
            <span>内存</span>
            <span className="rt-val">{status ? `${status.memoryMb} MB` : "—"}</span>
          </div>
          <div className="runtime-row">
            <span>运行平台</span>
            <span className="rt-val">{status?.platform ?? "—"}</span>
          </div>
        </div>
      </aside>

      <main key={current.view} className="main">{current.render({ navigate: goto, agentId: route.agentId, status })}</main>
    </div>}
    </>
  );
}

export function App() {
  return (
    <ToastProvider>
      <Shell />
    </ToastProvider>
  );
}
