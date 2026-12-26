import { useEffect } from "react";

import { api, isGatewayEvent } from "../api";
import { severityOf } from "./AuditView";
import type { SystemStatus } from "../types";
import { Icon, KindBadge, fmtTime, initials, useAsync } from "../components/ui";

function auditSummary(type: string, raw: string) {
  if (type !== "scheduler.reconcile" && type !== "scheduler.owner_conversation") return raw;
  try {
    const data = JSON.parse(raw);
    if (type === "scheduler.owner_conversation") return `调度会话 #${data.conversationId}`;
    return `新建 ${data.created} · 接管 ${data.adopted} · 中止 ${data.aborted} · 阻塞 ${data.blocked} · 失败 ${data.failed} · 隔离 ${data.poisoned}`;
  } catch {
    return raw;
  }
}

export function OverviewView({ onNavigate, status }: { onNavigate: (v: string) => void; status: SystemStatus | null }) {
  const agentsQ = useAsync(() => api.listAgents(), []);
  const providersQ = useAsync(() => api.listProviders(), []);
  const skillsQ = useAsync(() => api.listSkills(), []);
  const auditQ = useAsync(() => api.auditLogsFiltered({ limit: 5 }), []);

  useEffect(() => {
    const onEvent = (e: Event) => {
      if (isGatewayEvent(e, "audit.recorded")) auditQ.reload();
    };
    window.addEventListener("bot:event", onEvent);
    return () => window.removeEventListener("bot:event", onEvent);
  }, [auditQ.reload]);

  const agents = agentsQ.data ?? [];
  const providers = providersQ.data ?? [];
  const skills = skillsQ.data ?? [];
  const audits = auditQ.data?.items ?? [];

  const scheduler = status?.scheduler;
  const metrics = [
    ["agents", "users", "Agent", status?.stats.agentsCount ?? agentsQ.data?.length],
    ["providers", "zap", "模型服务商", status?.stats.providersCount ?? providersQ.data?.length],
    ["channels", "swap", "对话渠道", status?.stats.channelsCount],
    ["audit", "shield", "审计记录", auditQ.data?.total],
  ] as const;

  return (
    <div className="page overview">
      <div className="page__head">
        <div>
          <div className="eyebrow">Overview</div>
          <h1 className="page__title">运行概览</h1>
          <p className="page__desc">工作目录 <span className="mono mono--plain">{status?.cwd ?? "—"}</span></p>
        </div>
        <div className="page__actions">
          <button className="btn btn--secondary" onClick={() => onNavigate("chat")}>
            <Icon name="message" /> 对话调试
          </button>
          <button className="btn btn--primary" onClick={() => onNavigate("agents/new")}>
            <Icon name="plus" /> 新建 Agent
          </button>
        </div>
      </div>

      <div className="metrics">
        {metrics.map(([view, icon, label, value]) => (
          <button className="metric" key={view} onClick={() => onNavigate(view)}>
            <span className="metric__icon"><Icon name={icon} size={20} /></span>
            <span>{label}</span>
            <strong>{value ?? "—"}</strong>
          </button>
        ))}
      </div>

      <div className="overview-columns">
        <section className="panel">
          <h2>Agent 配置<button onClick={() => onNavigate("agents")}>管理 Agent →</button></h2>
          {agentsQ.error && <p role="alert">Agent 加载失败</p>}
          {!agentsQ.error && !agents.length && <p>{agentsQ.loading ? "正在加载…" : "还没有 Agent"}</p>}
          {agents.map((a) => (
            <button className="agent-summary" key={a.id} onClick={() => onNavigate("chat/" + encodeURIComponent(a.id))} title="打开对话调试">
              <span className="card__ident">{initials(a.name)}</span>
              <span>
                <strong>{a.name}</strong>
                <small>{a.id} · {a.skills.length} 项技能</small>
                <small>{providers.find((p) => p.id === a.model.provider)?.name ?? a.model.provider} / {a.model.modelId}</small>
              </span>
              <span className={a.sandbox.enabled ? "badge badge--live" : "badge badge--warn"}>
                <Icon name="shield" size={13} /> 沙盒{a.sandbox.enabled ? "开启" : "关闭"}
              </span>
            </button>
          ))}
        </section>
        <section className="panel scheduler-summary">
          <h2>定时任务<button onClick={() => onNavigate("tasks")}>查看任务 →</button></h2>
          <div className="scheduler-stats">
            <span>已启用<b>{scheduler?.tasksActive ?? "—"}</b></span>
            <span>执行中<b>{scheduler?.inFlight ?? "—"}</b></span>
            <span>已阻塞<b className={scheduler?.tasksBlocked ? "attention" : ""}>{scheduler?.tasksBlocked ?? "—"}</b></span>
          </div>
          <div className="next-run">
            <Icon name="clock" />{!scheduler ? "调度状态未知" : !scheduler.started ? "调度已停止" :
              !scheduler.ready ? "调度准备中" : scheduler.nextWakeAt ? "下次唤醒 " + fmtTime(scheduler.nextWakeAt) : "暂无待唤醒任务"}
          </div>
        </section>
      </div>

      <section className="panel audit-summary">
        <h2>最近审计记录<button onClick={() => onNavigate("audit")}>查看全部 →</button></h2>
        {auditQ.error ? <p role="alert">审计记录加载失败</p> : audits.length === 0 ? (
          <p><Icon name="shield" size={19} />{auditQ.loading ? "正在加载…" : "暂无审计记录"}</p>
        ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th style={{ width: 130 }}>时间</th>
                <th style={{ width: 170 }}>事件</th>
                <th>主体</th>
                <th>详情</th>
              </tr>
            </thead>
            <tbody>
              {audits.slice(0, 5).map((l) => (
                <tr key={l.id}>
                  <td className="mono mono--plain">{fmtTime(l.createdAt)}</td>
                  <td>
                    <span className={severityOf(l.eventType).cls} title={l.eventType}>
                      {l.eventType === "scheduler.reconcile" ? "调度检查" :
                        l.eventType === "scheduler.owner_conversation" ? "调度会话初始化" : l.eventType}
                    </span>
                  </td>
                  <td>
                    <span className="mono mono--plain">{l.agentId || "系统"}</span>
                  </td>
                  <td className="audit-detail">
                    {auditSummary(l.eventType, l.details)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      </section>

      <h2 className="library-heading">技能库 <span>{skillsQ.data?.length ?? "—"}</span></h2>
      {skillsQ.error && <p role="alert">技能库加载失败</p>}
      <div className="grid">
        {skills.map((s) => {
          const users = s.autoEnabled ? agents : agents.filter((a) => a.skills.includes(s.id));
          return (
            <div key={s.id} className="card">
              <div className="card__head">
                <div className="card__title-wrap">
                  <div className="card__title">
                    {s.name}
                    <span className="mono mono--plain">{s.id}</span>
                  </div>
                  <div className="card__sub">
                    {s.autoEnabled ? "内置常驻 · 所有 Agent 自动启用" : s.builtin ? "内置技能" : "本地扩展"}
                  </div>
                </div>
                <KindBadge kind={s.kind} />
              </div>
              <div className="card__body">{s.description}</div>
              {s.warnings && s.warnings.length > 0 ? (
                <div className="card__body" style={{ color: "var(--warn, #b45309)", fontSize: "0.78rem" }}>
                  ⚠ {s.warnings.join("；")}
                </div>
              ) : null}
              <div className="meta-row">
                <span className="meta-label">已启用</span>
                <span className="meta-val">
                  {users.length > 0 ? (
                    users.map((a) => <span key={a.id} className="mono mono--plain">{a.name}</span>)
                  ) : (
                    <span className="field__hint">暂无 Agent 启用</span>
                  )}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
