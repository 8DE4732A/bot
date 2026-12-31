import { filesApi } from "../gateway/uploads.ts";
import { groupScope } from "../channels/session-route.ts";
import { destination } from "../gateway/workbench.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import QRCode from "qrcode";
import { DatabaseStore, type ChannelInstanceConfig, type ModelMetadataValues } from "../config/database-store.ts";
import {
  createAgentWorkspaceDir,
  getWorkspaceArchiveDir,
  getBotPaths,
  isInsidePath,
  safeAgentId,
} from "../config/env-paths.ts";
import { canonicalPath, detectWorkspaceConflicts } from "../config/workspace-conflicts.ts";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, basename, relative, resolve } from "node:path";
import { AgentManager } from "../core/agent-manager.ts";
import { EventBus } from "../core/event-bus.ts";
import { tokensEqual } from "../core/gateway-token.ts";
import { handleChatInbound } from "../core/chat-orchestrator.ts";
import { attachWsGateway } from "../gateway/ws-gateway.ts";
import { isDraining } from "../gateway/lifecycle.ts";
import { ModelFactory } from "../core/model-factory.ts";
import {
  catalogFetchedAt,
  listCatalogCandidates,
  loadCatalogFromCache,
  modelsDevEntryToValues,
  modelsForProvider,
  refreshModelsDevCatalog,
  rematchProviderFromCache,
} from "../core/models-dev.ts";
import { hasPricing, resolveModelMetadata } from "../core/model-metadata.ts";
import {
  loadContextPolicy,
  resolveContextThresholds,
  parseContextPolicy,
  saveContextPolicy,
  validateContextPolicy,
} from "../core/context-policy.ts";
import { ChannelManager } from "../channels/manager.ts";
import {
  listPublicChannelTypes,
  getChannelType,
} from "../channels/registry.ts";
import type { ChannelTypeDescriptor } from "../channels/descriptor.ts";
import {
  CREDENTIAL_MASK,
  maskChannelCredentials,
  normalizeChannelCredentials,
  validateRequiredCredentials,
} from "../channels/credentials.ts";
import { McpBridge } from "../skills/mcp/bridge.ts";
import type { McpServerDefinition } from "../config/database-store.ts";
import { SkillRegistry } from "../skills/registry.ts";
import { loadCustomSkills } from "../skills/loader.ts";
import { hasWorkspaceContent, syncWorkspaceSkills } from "../skills/workspace.ts";
import { logger } from "../utils/logger.ts";
import { EMBEDDED_UI } from "./ui/generated.ts";
import type { WebSocketServer } from "ws";
import { isTrustedHostname } from "../utils/trusted-hosts.ts";
import { readConversationHistory, searchConversations } from "./session-history.ts";
import {
  buildTriggerMessage,
  computeNextRunAt,
  LAST_RESULT_MAX_CHARS,
  validateCronExpr,
  MIN_INTERVAL_SECONDS,
} from "../scheduler/schedule.ts";
import { SchedulerRuntime } from "../scheduler/durable-runtime.ts";
import { SchedulerManager } from "../scheduler/index.ts";
import {
  ConversationMissing,
  ConversationPoisoned,
  RunBusy,
  SchedulerNotReady,
} from "../scheduler/contracts.ts";

/** Web Playground 的默认会话标识, 与 /api/chat 与 /api/chat/reset 共用 */
const playgroundSession = (agentId: string) => `web-playground:${agentId}`;

/**
 * 五期: workspaceDir 唯一性/边界校验。
 * 两个 Agent 指向同一目录时 platformDenyRead 无法互相隔离；指向其他 Agent
 * 工作区内部或平台 .bot 关键目录同样拒绝。
 */
function validateWorkspaceDir(store: DatabaseStore, agentId: string, workspaceDir: string): string | undefined {
  const paths = getBotPaths();
  const ws = canonicalPath(workspaceDir);
  if (isInsidePath(paths.dotBot, ws) && !isInsidePath(paths.workspacesDir, ws)) {
    return "workspaceDir 不能位于 .bot 平台目录内（workspaces 除外）";
  }
  if (ws === resolve(paths.workspacesDir)) return "workspaceDir 不能是 workspaces 根目录";
  const archiveRoot = canonicalPath(resolve(paths.workspacesDir, ".archive"));
  if (isInsidePath(archiveRoot, ws)) return "workspaceDir 不能指向已归档的工作区";
  // 复用历史冲突检测：保存时与启动/聊天路径使用同一"重叠"定义
  const conflict = detectWorkspaceConflicts([
    { id: agentId, workspaceDir },
    ...store.listAgents().filter((a) => a.id !== agentId && a.workspaceDir),
  ]).get(agentId);
  if (conflict) return conflict;
  return undefined;
}

/** workspaceDir 变化时把 allowWrite 中的旧工作区替换为新工作区（相对 "." 不动）。 */
function migrateWorkspaceAllowWrite(previousDir: string, nextDir: string, sandbox: any): void {
  if (!sandbox?.filesystem?.allowWrite || !Array.isArray(sandbox.filesystem.allowWrite)) return;
  const prev = canonicalPath(previousDir);
  sandbox.filesystem.allowWrite = sandbox.filesystem.allowWrite.map((p: string) =>
    canonicalPath(p) === prev ? nextDir : p,
  );
}

/** 删除 Agent 时归档默认工作区（仅 .bot/workspaces/<id> 直属目录）。 */
function archiveDefaultWorkspace(agent: { id: string; workspaceDir: string }): {
  moved: boolean;
  archivePath?: string;
  reason?: string;
} {
  const paths = getBotPaths();
  const ws = resolve(agent.workspaceDir);
  if (resolve(dirname(ws)) !== resolve(paths.workspacesDir)) {
    return { moved: false, reason: "custom workspaceDir is not archived" };
  }
  if (!existsSync(ws)) return { moved: false, reason: "workspace does not exist" };
  const archiveRoot = getWorkspaceArchiveDir();
  mkdirSync(archiveRoot, { recursive: true });
  const dest = resolve(archiveRoot, `${safeAgentId(agent.id)}-${Date.now()}`);
  // 防御历史脏数据: 归档目标必须仍在 archive root 内
  if (!isInsidePath(resolve(archiveRoot), dest)) {
    return { moved: false, reason: "unsafe agent id for archive path" };
  }
  renameSync(ws, dest);
  return { moved: true, archivePath: dest };
}

/** 内嵌二进制资源 (字体等) 的懒解码缓存: 每个资源只做一次 base64 → Buffer */
const binaryCache = new Map<string, Buffer>();

/** 允许出现在 Host / Origin 中的主机名 (防 DNS rebinding 与跨站写请求);
 *  信任集与 WS Origin 校验共享 (R8 simplify: 收敛到 utils/trusted-hosts) */

/** TCP 对端是否 loopback (R3 评审 B1: token 下发面必须用 socket 对端地址
 *  判定——Host header 完全由客户端伪造, `curl -H "Host: 127.0.0.1"
 *  http://<LAN-IP>:3000/` 即可绕过 Host 判定拿到注入 token)。
 *  残余局限 (backlog): 同机其他 OS 用户的 remoteAddress 同为 127.0.0.1——
 *  127.0.0.1 免密体验的根本取舍, 彻底隔离需 unix socket peer credentials
 *  或 OAuth (设计 §8-4)。 */
function isLoopbackPeer(req: IncomingMessage): boolean {
  const raw = req.socket.remoteAddress ?? "";
  const addr = raw.replace(/^::ffff:/, ""); // IPv4-mapped IPv6
  return addr === "127.0.0.1" || addr === "::1";
}

function isTrustedHost(hostHeader: string | undefined, configuredHost: string): boolean {
  if (!hostHeader) return true; // 无 Host 的本机客户端 (curl/socket) 放行
  const hostname = hostHeader.replace(/:\d+$/, "");
  return isTrustedHostname(hostname) || hostname === configuredHost;
}

function isTrustedOrigin(origin: string | undefined, configuredHost: string): boolean {
  if (!origin) return true; // 非浏览器客户端 (curl/工具) 不带 Origin
  try {
    const hostname = new URL(origin).hostname;
    return isTrustedHostname(hostname) || hostname === configuredHost;
  } catch {
    return false;
  }
}

/** provider 响应脱敏: 永不回传明文 apiKey, 只给掩码与是否已配置 */
function maskProviderKey(p: ReturnType<DatabaseStore["listModelProviders"]>[number]) {
  const { apiKey, ...rest } = p;
  return {
    ...rest,
    apiKey: apiKey ? `••••${apiKey.slice(-4)}` : "",
    hasApiKey: Boolean(apiKey),
  };
}

/** 通用凭据脱敏（MCP env/headers 等；渠道走 descriptor 感知的 maskChannelCredentials） */
function maskCredentials(credentials: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(credentials ?? {})) {
    out[k] = typeof v === "string" && v.length > 0 ? CREDENTIAL_MASK : v;
  }
  return out;
}

function unmaskCredentials(next: Record<string, unknown>, previous: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next ?? {})) {
    out[k] = v === CREDENTIAL_MASK && typeof previous[k] === "string" ? previous[k] : v;
  }
  return out;
}


/** 渠道保存的唯一构造逻辑：type 不可变 + 凭据归一化 + 必填/自定义校验 */
function buildChannelConfig(
  descriptor: ChannelTypeDescriptor,
  body: any,
  previous: ChannelInstanceConfig | undefined,
): ChannelInstanceConfig {
  if (previous && previous.type !== body.type) {
    throw new Error(`channel '${body.id}' type cannot be changed (${previous.type} → ${body.type})`);
  }
  const credentials = normalizeChannelCredentials(
    descriptor,
    (body.credentials ?? {}) as Record<string, unknown>,
    previous?.credentials ?? {},
  );
  const required = validateRequiredCredentials(descriptor, credentials);
  if (required) throw new Error(required);
  const config: ChannelInstanceConfig = {
    id: body.id,
    type: body.type,
    name: body.name,
    enabled: body.enabled,
    boundAgentId: body.boundAgentId,
    credentials,
    updatedAt: Date.now(),
  };
  const invalid = descriptor.validate?.(config);
  if (invalid) throw new Error(invalid);
  return config;
}

/** MCP 表单载荷 → server 定义 (保存与连接测试共用同一套归一化与凭据还原) */
function normalizeMcpServerInput(
  body: any,
  previous: ReturnType<DatabaseStore["getMcpServer"]>,
): McpServerDefinition {
  return {
    id: typeof body.id === "string" ? body.id : String(body.id ?? ""),
    name: body.name || "test",
    transport: body.transport === "http" ? "http" : "stdio",
    command: body.command || undefined,
    args: Array.isArray(body.args) ? body.args : undefined,
    env: unmaskCredentials(body.env ?? {}, previous?.env ?? {}) as Record<string, string>,
    url: body.url || undefined,
    headers: unmaskCredentials(body.headers ?? {}, previous?.headers ?? {}) as Record<string, string>,
    description: body.description || undefined,
    exposure: body.exposure === "hidden" ? "hidden" : "direct",
    toolExposure: body.toolExposure && typeof body.toolExposure === "object" ? body.toolExposure : undefined,
    enabled: body.enabled !== false,
    updatedAt: Date.now(),
  };
}

function binaryFor(pathname: string, bodyB64: string): Buffer {
  let buf = binaryCache.get(pathname);
  if (!buf) {
    buf = Buffer.from(bodyB64, "base64");
    binaryCache.set(pathname, buf);
  }
  return buf;
}

/** 七期：模型参数手动覆盖的校验/归一化（只接受已知字段，拒绝负价格/非法模态）。 */
function normalizeMetadataOverrides(input: unknown): { value?: Partial<ModelMetadataValues>; error?: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { error: "overrides must be an object" };
  const raw = input as Record<string, unknown>;
  const value: Partial<ModelMetadataValues> = {};
  if (raw.displayName !== undefined) {
    if (typeof raw.displayName !== "string" || raw.displayName.length > 200) return { error: "displayName must be a string ≤200 chars" };
    value.displayName = raw.displayName;
  }
  for (const key of ["contextWindow", "maxOutputTokens"] as const) {
    if (raw[key] === undefined) continue;
    const n = Number(raw[key]);
    if (!Number.isFinite(n) || n <= 0 || n > 100_000_000) return { error: `${key} must be a positive number` };
    value[key] = Math.floor(n);
  }
  for (const key of ["inputModalities", "outputModalities"] as const) {
    if (raw[key] === undefined) continue;
    if (!Array.isArray(raw[key]) || raw[key].some((m) => typeof m !== "string" || m.length > 32)) {
      return { error: `${key} must be a string array` };
    }
    value[key] = [...new Set(raw[key] as string[])];
  }
  for (const key of ["reasoning", "toolCall"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "boolean") return { error: `${key} must be boolean` };
    value[key] = raw[key] as boolean;
  }
  if (raw.cost !== undefined) {
    if (!raw.cost || typeof raw.cost !== "object" || Array.isArray(raw.cost)) return { error: "cost must be an object" };
    const costRaw = raw.cost as Record<string, unknown>;
    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      const n = Number(costRaw[key] ?? 0);
      if (!Number.isFinite(n) || n < 0) return { error: `cost.${key} must be a non-negative number` };
      cost[key] = n;
    }
    value.cost = cost;
  }
  if (raw.costTiers !== undefined) {
    if (!Array.isArray(raw.costTiers)) return { error: "costTiers must be an array" };
    value.costTiers = raw.costTiers.map((tier: any, index: number) => {
      const above = Number(tier?.inputTokensAbove);
      if (!Number.isFinite(above) || above <= 0) throw new Error(`costTiers[${index}].inputTokensAbove must be positive`);
      const rate = (value: unknown, field: string): number => {
        const n = Number(value ?? 0);
        if (!Number.isFinite(n) || n < 0) {
          throw new Error(`costTiers[${index}].${field} must be a non-negative finite number`);
        }
        return n;
      };
      return {
        inputTokensAbove: Math.floor(above),
        input: rate(tier?.input, "input"),
        output: rate(tier?.output, "output"),
        cacheRead: rate(tier?.cacheRead, "cacheRead"),
        cacheWrite: rate(tier?.cacheWrite, "cacheWrite"),
      };
    });
  }
  return { value };
}

export class AdminWebServer {
  private server: any;
  private port: number;
  private host: string;
  private store: DatabaseStore;
  /** 注入式 session token (四期 §6.1): null = 关闭校验 (测试/无凭据环境) */
  private authToken: string | null;
  /** 活跃 SSE 订阅 (事件流断开时清理) */
  private eventStreams = new Set<ServerResponse>();
  /** QR 认证会话：qrcode → 发起时的渠道配置快照（防删除重建/并发确认把旧凭据写进新渠道） */
  private authSessions = new Map<
    string,
    { channelId: string; type: string; updatedAt: number; expiresAt: number }
  >();
  /** WS 第二传输 (SessionHub / TUI 客户端) */
  private wsServer?: WebSocketServer;
  /** 渠道周期健康探测定时器 */
  private healthTimer?: ReturnType<typeof setInterval>;

  constructor(port = 3000, host = "127.0.0.1", options?: { authToken?: string | null }) {
    this.port = port;
    this.host = host;
    this.store = new DatabaseStore();
    this.authToken = options?.authToken ?? null;
  }

  public async start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => this.handleRequest(req, res));
      // WS 第二传输 (四期 M2, §4.1): /api/gateway/ws —— SessionHub 事件流 +
      // prompt.submit/command.exec RPC; 未识别路径直接销毁 socket
      this.wsServer = attachWsGateway(this.server, this.authToken);
      // 端口占用曾让 start promise 永不结束 (设计 §3.5): listen 错误必须显式上抛
      this.server.once("error", (err: Error) => {
        try {
          this.wsServer?.close();
        } catch {}
        reject(err);
      });
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener("error", reject);
        // --port 0 = 内核分配临时端口：以实际绑定端口为准（日志/控制 socket/TUI 共用）
        const address = this.server.address();
        if (address && typeof address === "object") this.port = address.port;
        logger.info("WebServer", `Web Admin Dashboard running at http://${this.host}:${this.port}`);
        // 历史脏数据: 启动时发现重叠 workspaceDir 并留痕（新保存已被 validate 拒绝）
        for (const [agentId, reason] of detectWorkspaceConflicts(this.store.listAgents())) {
          logger.warn("WebServer", `Workspace conflict [${agentId}]: ${reason}`);
          try {
            this.store.recordAudit("workspace.conflict", { reason }, agentId);
          } catch {
            /* ignore */
          }
        }
        if (Object.keys(EMBEDDED_UI).length === 0) {
          logger.warn(
            "WebServer",
            "管理界面资源为空: 请先运行 `bun run build:web` 生成 src/server/ui/generated.ts",
          );
        }
        // 渠道周期健康探测 (§6.2 #3): 60s 一轮, 结果经 EventBus → SSE 推给
        // 渠道页。R1 评审 B1: 此前这段写在 return 之后 (unreachable)——
        // channel.health 事件从未产生。必须在 listen 成功后启动 (失败即不启动,
        // R1 评审 M8)
        this.healthTimer = setInterval(() => void this.broadcastChannelHealth(), 60_000);
        void this.broadcastChannelHealth();
        resolve(this.port);
      });
    });
  }

  /**
   * 周期健康探测广播。覆盖**全部已启用渠道**而非仅活跃 adapter (R1 评审 M9):
   * startAll 启动失败会注销 adapter, 只遍历 adapters 的话失败渠道永远没有
   * 周期 false 事件, 页面晚打开会误显示"探测中"。
   */
  private async broadcastChannelHealth(): Promise<void> {
    const manager = ChannelManager.getInstance();
    const ids = this.store.listChannels().filter((c) => c.enabled).map((c) => c.id);
    await Promise.all(
      ids.map(async (id) => {
        try {
          const health = await manager.getHealth(id);
          EventBus.getInstance().publish({
            type: "channel.health",
            channelId: id,
            ok: health.ok,
            detail: health.detail,
            lastInboundAt: health.lastInboundAt,
            lastSendAt: health.lastSendAt,
            checkedAt: Date.now(),
          });
        } catch (err) {
          EventBus.getInstance().publish({
            type: "channel.health",
            channelId: id,
            ok: false,
            detail: String(err),
            checkedAt: Date.now(),
          });
        }
      }),
    );
  }

  public stop(): Promise<void> {
    return new Promise((resolve) => {
      for (const res of this.eventStreams) {
        try {
          res.end();
        } catch {}
      }
      this.eventStreams.clear();
      if (this.healthTimer) {
        clearInterval(this.healthTimer);
        this.healthTimer = undefined;
      }
      // WS 客户端显式终止 (R1 评审 M7): server.close 会等活跃连接,
      // 不 terminate 则独立调用 stop() 可能长期挂起
      if (this.wsServer) {
        for (const client of this.wsServer.clients) {
          try {
            client.terminate();
          } catch {}
        }
        try {
          this.wsServer.close();
        } catch {}
      }
      if (this.server) {
        this.server.close(() => resolve());
      } else {
        resolve();
      }
    });
  }

  /**
   * 注入式 token 校验 (§6.1): header x-bot-token 常量时间比较;
   * query ?token= 等价通道**仅限 GET** (EventSource 无法带 header 的场景;
   * R1 评审 M3: POST/DELETE 把长期 token 放 URL 会进历史/代理日志)。
   * 免密体验保留——浏览器从注入的 window.__BOT_TOKEN__ (或 /api/bootstrap)
   * 取 token, 用户无感知; 非 HTML 客户端 (curl/测试) 需显式带 header。
   */
  private authorized(req: IncomingMessage, url?: URL): boolean {
    if (!this.authToken) return true;
    const provided = req.headers["x-bot-token"];
    if (typeof provided === "string" && tokensEqual(provided, this.authToken)) return true;
    if ((req.method?.toUpperCase() ?? "") !== "GET") return false;
    const queryToken = url?.searchParams.get("token");
    return typeof queryToken === "string" && tokensEqual(queryToken, this.authToken);
  }

  /**
   * 静态资源服务: 管理后台 SPA (React/Vite 构建产物内嵌于 generated.ts)。
   * 带 hash 的资源长缓存, 其余 (index.html) 每次校验; 未命中路径回退到 index.html。
   */
  private serveStatic(pathname: string, res: ServerResponse, method: string, req?: IncomingMessage): boolean {
    if (pathname.startsWith("/api")) return false;

    const isHead = method === "HEAD";
    const send = (mime: string, cacheControl: string, body: string | Buffer) => {
      res.writeHead(200, { "Content-Type": mime, "Cache-Control": cacheControl });
      res.end(isHead ? undefined : body);
    };

    const asset = EMBEDDED_UI[pathname];
    if (asset) {
      const cacheControl = asset.immutable
        ? "public, max-age=31536000, immutable"
        : "no-cache";
      const body = asset.bodyB64 ? binaryFor(pathname, asset.bodyB64) : asset.body!;
      send(asset.mime, cacheControl, body);
      return true;
    }

    const index = EMBEDDED_UI["/index.html"];
    if (index) {
      // token 注入 (§6.1): HTML 出口统一挂 window.__BOT_TOKEN__——**仅 loopback
      // Host** (R2 评审 B1: 局域网访问不注入, 认证边界不因 0.0.0.0 开放而失效)
      const nonce = crypto.randomUUID();
      let html = index.body!;
      if (this.authToken && req && isLoopbackPeer(req)) {
        const injected = `<script nonce="${nonce}">window.__BOT_TOKEN__=${JSON.stringify(this.authToken)};</script></head>`;
        html = html.includes("</head>") ? html.replace("</head>", injected) : html + injected;
      }
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'`);
      send(index.mime, "no-store", html);
      return true;
    }

    // 资源未构建: 给出可操作的提示页
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><meta charset="utf-8"><title>Bot 控制台</title>` +
        `<body style="font-family:ui-monospace,monospace;background:#f6f6f4;color:#1b1c1e;display:grid;place-items:center;height:100vh;margin:0">` +
        `<div style="text-align:center"><div style="letter-spacing:.14em;font-size:.72rem;color:#8f929a">UI NOT BUILT</div>` +
        `<h1 style="font-size:1.1rem;margin:10px 0">管理界面尚未构建</h1>` +
        `<p style="color:#565860">在项目根目录运行 <code style="background:#f1f1ee;padding:2px 6px;border-radius:4px">bun run build:web</code> 后重启服务。</p></div></body>`,
    );
    return true;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;
    const method = req.method?.toUpperCase();

      // 3b-前置. Channel webhook 转发: /api/channel-webhook/<channelId>
      // 在管理台 Host/Origin 校验之前分发——回调方是外部服务器 (无浏览器 CSRF 面),
      // 真伪由渠道适配器的签名验签负责, 回调域名本来就是渠道自己的配置项
      if (pathname.startsWith("/api/channel-webhook/")) {
        const channelId = decodeURIComponent(pathname.slice("/api/channel-webhook/".length));
        const adapter = ChannelManager.getInstance().getAdapter(channelId);
        if (!adapter?.handleWebhook) {
          this.sendError(res, 404, `No webhook-capable channel '${channelId}'`);
          return;
        }
        let rawBody: string;
        try {
          rawBody = await this.readBody(req);
        } catch {
          this.sendError(res, 413, "Payload too large");
          return;
        }
        try {
          const result = await adapter.handleWebhook(pathname, url.searchParams, rawBody);
          res.writeHead(result.status, {
            "Content-Type": result.contentType ?? "text/plain; charset=utf-8",
          });
          res.end(result.body);
        } catch (err: any) {
          logger.error("WebServer", `Webhook error for channel ${channelId}:`, err);
          this.sendError(res, 500, err?.message || "Webhook failed");
        }
        return;
      }

    // NOTE: no CORS headers on purpose, but absence of CORS alone does not stop
    // cross-site form POSTs or DNS rebinding — validate Host/Origin explicitly.
    if (!isTrustedHost(req.headers.host, this.host) ||
        !isTrustedOrigin(req.headers.origin, this.host) ||
        (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)) {
      this.sendError(res, 403, "Forbidden host/origin");
      return;
    }

    try {
      // 0. bootstrap (token 下发, 先于鉴权): **仅限 loopback Host** (R2 评审
      //    B1——web_host 0.0.0.0 局域网开放时, 远程客户端的 Host 是本机网卡
      //    IP (在 TRUSTED_HOSTNAMES), 若仍下发 token 则认证边界失效; 局域网
      //    用户需从服务器读 .bot/gateway-token 或走未来 OAuth (§8-4 backlog))
      if (pathname === "/api/bootstrap" && method === "GET") {
        if (!isLoopbackPeer(req)) {
          this.sendError(res, 403, "token bootstrap is only available from loopback");
          return;
        }
        this.sendJson(res, { token: this.authToken ?? "" });
        return;
      }

      // 1. Dashboard UI (static assets + SPA fallback) 先于 token 鉴权:
      //    浏览器首次加载 HTML 时还没有 token, token 恰在 HTML 注入层获取
      if ((method === "GET" || method === "HEAD") && this.serveStatic(pathname, res, method, req)) {
        return;
      }

      // 0b. 注入式 token 校验 (§6.1): 除 bootstrap 与渠道 webhook (回调方
      //     由渠道验签负责) 外, 全部 API 需要 header
      if (this.authToken &&
          !pathname.startsWith("/api/channel-webhook/") &&
          !this.authorized(req, url)) {
        this.sendError(res, 401, "Unauthorized (missing/invalid x-bot-token)");
        return;
      }

      if (pathname === "/api/desk-files") {
        if (!this.authToken || !this.authorized(req)) return this.sendError(res, 401, "Token required");
        try { await filesApi(req, res, url); }
        catch (err) { this.sendError(res, 400, err instanceof Error && !("code" in err) ? err.message : "附件不可用"); }
        return;
      }

      // 2. Status API
      if (pathname === "/api/status" && method === "GET") {
        const agents = this.store.listAgents();
        const channels = this.store.listChannels();
        const providers = this.store.listModelProviders();
        const auditLogs = this.store.listAuditLogs(10);
        this.sendJson(res, {
          uptime: Math.floor(process.uptime()),
          cwd: process.cwd(),
          platform: process.platform,
          stats: {
            agentsCount: agents.length,
            channelsCount: channels.length,
            providersCount: providers.length,
            auditCount: auditLogs.length,
          },
          memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
          scheduler: await SchedulerManager.getInstance().status(),
        });
        return;
      }

      // 3. System Config API
      if (pathname === "/api/config") {
        if (method === "GET") {
          this.sendJson(res, this.store.getAllConfigs());
          return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody(req);
          if (body.key && body.value !== undefined) {
            this.store.setConfig(body.key, String(body.value));
            this.sendJson(res, { success: true });
          } else {
            this.sendError(res, 400, "Missing key or value");
          }
          return;
        }
      }


      // 4. BYOK Model Providers API (响应不回传明文 apiKey)
      if (pathname === "/api/providers") {
        if (method === "GET") {
          this.sendJson(res, this.store.listModelProviders().map(maskProviderKey));
          return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody(req);
          if (!body.id || !body.name || !body.apiBase) {
            this.sendError(res, 400, "id, name, and apiBase are required");
            return;
          }
          // apiKey 留空表示保留已存密钥 (脱敏响应下前端不持有明文)
          const apiKey = body.apiKey || this.store.getModelProvider(body.id)?.apiKey || "";
          const saved = {
            id: body.id,
            name: body.name,
            protocol: body.protocol || "openai-completions",
            apiBase: body.apiBase,
            apiKey,
            models: Array.isArray(body.models) ? body.models : [],
            createdAt: body.createdAt || Date.now(),
            updatedAt: Date.now(),
          };
          this.store.saveModelProvider(saved);
          // 七期：用缓存的 models.dev 目录尽力匹配新模型（不联网）；完成后 reload
          try {
            rematchProviderFromCache(this.store, saved);
          } catch (err) {
            logger.warn("WebServer", `Model metadata rematch failed: ${err}`);
          }
          AgentManager.getInstance().reloadModels();
          this.sendJson(res, { success: true });
          return;
        }
        if (method === "DELETE" &&
          this.handleDelete(url, res, (id) => {
            this.store.deleteModelProvider(id);
            AgentManager.getInstance().reloadModels();
          })
        ) {
          return;
        }
      }

      // 5. Fetch Remote Models API
      if (pathname === "/api/providers/fetch-models" && method === "POST") {
        const body = await this.readJsonBody(req);
        if (!body.apiBase) {
          this.sendError(res, 400, "apiBase is required");
          return;
        }
        // 编辑已有服务商时前端不持有明文 key。从库中补全的 key 只允许发往
        // 该 provider 已存储的 apiBase——否则管理 API 就是"把密钥发往任意
        // URL"的外带通道。目标变更时要求请求方显式提供 key。
        let apiKey = body.apiKey || "";
        const stored = body.providerId ? this.store.getModelProvider(body.providerId) : undefined;
        if (!apiKey && stored) {
          if (stored.apiBase === body.apiBase) apiKey = stored.apiKey;
          else {
            this.sendError(res, 400, "apiBase differs from the stored provider; provide the API key explicitly");
            return;
          }
        }
        this.store.recordAudit("provider.fetch_models", { apiBase: body.apiBase, providerId: body.providerId || null });
        const result = await ModelFactory.fetchRemoteModels(body.apiBase, apiKey);
        this.sendJson(res, result);
        return;
      }

      // 6. Test Model Connection API
      if (pathname === "/api/providers/test" && method === "POST") {
        const body = await this.readJsonBody(req);
        if (!body.modelId) {
          this.sendError(res, 400, "modelId is required");
          return;
        }
        // 与 fetch-models 同样的密钥外带防护: 未显式提供 key 时只允许测
        // 该 provider 已存储的 apiBase (库补 key 的前提)
        if (!body.apiKey && body.providerId) {
          const stored = this.store.getModelProvider(body.providerId);
          if (stored?.apiKey && body.apiBase && stored.apiBase !== body.apiBase) {
            this.sendError(res, 400, "apiBase differs from the stored provider; provide the API key explicitly");
            return;
          }
        }
        this.store.recordAudit("provider.test", {
          apiBase: body.apiBase || null,
          providerId: body.providerId || null,
          modelId: body.modelId,
        });
        const result = await ModelFactory.testConnection(
          body.providerId || "custom",
          body.modelId,
          body.apiBase,
          body.apiKey,
          body.protocol || "openai-completions",
        );
        this.sendJson(res, result);
        return;
      }

      // 6b. 七期：per-model 元数据（models.dev 自动匹配 + 手动覆盖）
      if (pathname === "/api/model-metadata/candidates" && method === "GET") {
        const providerId = url.searchParams.get("providerId");
        const modelId = url.searchParams.get("modelId");
        if (!providerId || !modelId) {
          this.sendError(res, 400, "providerId and modelId are required");
          return;
        }
        const provider = this.store.getModelProvider(providerId);
        if (!provider) {
          this.sendError(res, 404, `Provider '${providerId}' not found`);
          return;
        }
        const catalog = loadCatalogFromCache(this.store);
        const all = catalog ? listCatalogCandidates(catalog, provider, modelId) : [];
        const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
        const filtered = q
          ? all.filter((c) =>
              [c.providerKey, c.providerName, c.modelKey, c.displayName, c.canonicalModelId]
                .filter(Boolean)
                .some((value) => String(value).toLowerCase().includes(q)),
            )
          : all;
        const requested = Number(url.searchParams.get("limit") ?? 200);
        const limit = Number.isFinite(requested) ? Math.min(200, Math.max(1, Math.floor(requested))) : 200;
        this.sendJson(res, {
          candidates: filtered.slice(0, limit),
          total: filtered.length,
          catalog: this.store.getModelCatalogMeta() ?? null,
        });
        return;
      }

      if (pathname === "/api/model-metadata" && method === "GET") {
        const providerId = url.searchParams.get("providerId");
        const providers = providerId
          ? [this.store.getModelProvider(providerId)].filter((p): p is NonNullable<typeof p> => Boolean(p))
          : this.store.listModelProviders();
        if (providerId && providers.length === 0) {
          this.sendError(res, 404, `Provider '${providerId}' not found`);
          return;
        }
        const models = providers.flatMap((provider) =>
          modelsForProvider(this.store, provider)
            .sort()
            .map((modelId) => {
              const meta = resolveModelMetadata(provider, modelId, this.store);
              const record = this.store.getModelMetadata(provider.id, modelId);
              return {
                providerId: provider.id,
                providerName: provider.name,
                protocol: provider.protocol,
                modelId,
                displayName: meta.displayName,
                contextWindow: meta.contextWindow,
                maxOutputTokens: meta.maxOutputTokens,
                inputModalities: meta.inputModalities,
                outputModalities: meta.outputModalities,
                reasoning: meta.reasoning,
                toolCall: meta.toolCall,
                cost: meta.cost,
                costTiers: meta.costTiers ?? [],
                source: meta.source,
                priced: hasPricing(meta),
                auto: record?.auto ?? null,
                autoSource: record?.autoSource ?? null,
                manual: record?.manual ?? null,
                reference: record?.manual?.reference ?? null,
                matchedProvider: meta.matchedProvider,
                matchedModel: meta.matchedModel,
              };
            }),
        );
        this.sendJson(res, {
          models,
          catalog: this.store.getModelCatalogMeta() ?? null,
        });
        return;
      }

      if (pathname === "/api/model-metadata" && method === "PUT") {
        const body = await this.readJsonBody(req);
        if (!body.providerId || !body.modelId) {
          this.sendError(res, 400, "providerId and modelId are required");
          return;
        }
        const provider = this.store.getModelProvider(body.providerId);
        if (!provider) {
          this.sendError(res, 404, `Provider '${body.providerId}' not found`);
          return;
        }
        if (!modelsForProvider(this.store, provider).includes(body.modelId)) {
          this.sendError(res, 400, `Model '${body.modelId}' is not configured for provider '${provider.id}'`);
          return;
        }
        const existing = this.store.getModelMetadata(provider.id, body.modelId);
        let manual = existing?.manual ?? null;
        if (body.reset === true) {
          manual = null;
        } else {
          const hasReference = body.reference !== undefined && body.reference !== null;
          if (!hasReference && body.overrides === undefined) {
            this.sendError(res, 400, "overrides or reference is required");
            return;
          }

          let referenceValues: Partial<ModelMetadataValues> | undefined;
          let reference: ModelMetadataValues["reference"] | undefined;
          if (hasReference) {
            const ref = body.reference as { providerId?: unknown; modelId?: unknown };
            const refProviderId = typeof ref.providerId === "string" ? ref.providerId.trim() : "";
            const refModelId = typeof ref.modelId === "string" ? ref.modelId.trim() : "";
            if (!refProviderId || !refModelId) {
              this.sendError(res, 400, "reference.providerId and reference.modelId are required");
              return;
            }
            const catalog = loadCatalogFromCache(this.store);
            if (!catalog) {
              this.sendError(res, 409, "models.dev 目录尚未刷新，请先刷新模型目录");
              return;
            }
            const catalogProvider = Object.prototype.hasOwnProperty.call(catalog, refProviderId)
              ? catalog[refProviderId]
              : undefined;
            const entry =
              catalogProvider?.models && Object.prototype.hasOwnProperty.call(catalogProvider.models, refModelId)
                ? catalogProvider.models[refModelId]
                : undefined;
            if (!catalogProvider || !entry) {
              this.sendError(res, 404, `models.dev 条目 '${refProviderId}/${refModelId}' 不存在`);
              return;
            }
            referenceValues = modelsDevEntryToValues(entry, true);
            reference = {
              providerId: refProviderId,
              providerName: typeof catalogProvider.name === "string" ? catalogProvider.name : undefined,
              modelId: refModelId,
              displayName: typeof entry.name === "string" ? entry.name : undefined,
              matchedAt: Date.now(),
            };
          }

          let normalized: Partial<ModelMetadataValues> | undefined;
          if (body.overrides !== undefined) {
            try {
              const result = normalizeMetadataOverrides(body.overrides);
              if (result.error) {
                this.sendError(res, 400, result.error);
                return;
              }
              normalized = result.value;
            } catch (err: any) {
              this.sendError(res, 400, err?.message || "invalid overrides");
              return;
            }
          }

          if (referenceValues) {
            // 参考条目没有价格时清掉旧价格，避免沿用上一条参考的计费
            const next: Partial<ModelMetadataValues> = { ...(manual ?? {}) };
            if (!referenceValues.cost) {
              delete next.cost;
              delete next.costTiers;
            }
            manual = { ...next, ...referenceValues, ...(normalized ?? {}), reference };
          } else {
            manual = { ...(manual ?? {}), ...(normalized ?? {}) };
            // 用户显式保存手动参数后不再标记为目录参考（值仍保留为手动覆盖）
            if (manual) delete manual.reference;
          }
          if (Object.keys(manual).length === 0) manual = null;
        }
        const beforeMeta = resolveModelMetadata(provider, body.modelId, this.store);
        this.store.saveModelMetadata({
          providerId: provider.id,
          modelId: body.modelId,
          auto: existing?.auto ?? null,
          autoSource: existing?.autoSource,
          manual,
          matchedProvider: existing?.matchedProvider,
          matchedModel: existing?.matchedModel,
          refreshedAt: existing?.refreshedAt,
          updatedAt: Date.now(),
        });
        const afterMeta = resolveModelMetadata(provider, body.modelId, this.store);
        const modelChanged = JSON.stringify([
          beforeMeta.contextWindow,
          beforeMeta.maxOutputTokens,
          beforeMeta.inputModalities,
          beforeMeta.reasoning,
          beforeMeta.toolCall,
          beforeMeta.cost,
          beforeMeta.costTiers ?? null,
        ]) !== JSON.stringify([
          afterMeta.contextWindow,
          afterMeta.maxOutputTokens,
          afterMeta.inputModalities,
          afterMeta.reasoning,
          afterMeta.toolCall,
          afterMeta.cost,
          afterMeta.costTiers ?? null,
        ]);
        if (modelChanged) AgentManager.getInstance().reloadModels();
        this.store.recordAudit("model.metadata_override", {
          providerId: provider.id,
          modelId: body.modelId,
          reset: body.reset === true,
          reference: body.reference ?? undefined,
        });
        const meta = afterMeta;
        this.sendJson(res, {
          ...meta,
          priced: hasPricing(meta),
          auto: existing?.auto ?? null,
          manual,
          reference: manual?.reference ?? null,
        });
        return;
      }

      if (pathname === "/api/model-metadata/refresh" && method === "POST") {
        try {
          const stats = await refreshModelsDevCatalog(this.store);
          AgentManager.getInstance().reloadModels();
          this.store.recordAudit("model.catalog_refresh", {
            providers: stats.providers,
            models: stats.models,
            matched: stats.matched,
            builtin: stats.builtin,
            fallback: stats.fallback,
          });
          this.sendJson(res, stats);
        } catch (err: any) {
          this.sendError(res, 502, `models.dev refresh failed: ${err?.message || err}`);
        }
        return;
      }

      // 7. Agents API
      if (pathname === "/api/agents") {
        if (method === "GET") {
          const agents = this.store.listAgents();
          const conflicts = detectWorkspaceConflicts(agents);
          this.sendJson(
            res,
            agents.map((a) =>
              conflicts.has(a.id) ? { ...a, workspaceConflict: conflicts.get(a.id) } : a,
            ),
          );
          return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody(req);
          if (!body.id || !body.name) {
            this.sendError(res, 400, "id and name are required");
            return;
          }
          const previous = this.store.getAgent(body.id);
          // 可选编辑契约：客户端显式携带 originalId 时，必须与 id 一致且对象存在，
          // 防止“以为在编辑、实际创建了另一个 id”
          if (body.originalId !== undefined) {
            if (typeof body.originalId !== "string" || body.originalId !== body.id) {
              this.sendError(res, 400, "originalId must equal id");
              return;
            }
            if (!previous) {
              this.sendError(res, 404, `agent '${body.id}' not found`);
              return;
            }
          }
          // Agent id 进入工作区目录名/归档路径/技能作用域，必须是安全字符。
          // 仅限制新建：历史数据可能含旧格式 ID，编辑既有 Agent 不能被阻断。
          if (
            !previous &&
            (typeof body.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(body.id))
          ) {
            this.sendError(res, 400, "id must contain only letters, digits, '_' and '-'");
            return;
          }
          if (!body.model?.provider || !body.model?.modelId) {
            this.sendError(res, 400, "model.provider and model.modelId are required");
            return;
          }
          // 五期: 新 Agent 默认工作区带代际后缀，避免同 ID 重建继承旧技能/记忆；
          // 编辑时缺省沿用原路径。
          if (!body.workspaceDir) {
            body.workspaceDir = previous
              ? previous.workspaceDir
              : createAgentWorkspaceDir(body.id);
          }
          body.workspaceDir = resolve(body.workspaceDir);
          const workspaceChanged =
            !previous || canonicalPath(previous.workspaceDir) !== canonicalPath(body.workspaceDir);
          if (
            workspaceChanged &&
            hasWorkspaceContent(body.workspaceDir) &&
            body.adoptExistingWorkspace !== true
          ) {
            this.sendError(
              res,
              400,
              "workspaceDir 已包含 .agents/skills 或 AGENTS.md；如确认沿用旧工作区，请传 adoptExistingWorkspace: true",
            );
            return;
          }
          const workspaceError = validateWorkspaceDir(this.store, body.id, body.workspaceDir);
          if (workspaceError) {
            this.sendError(res, 400, workspaceError);
            return;
          }
          if (!existsSync(body.workspaceDir)) {
            mkdirSync(body.workspaceDir, { recursive: true, mode: 0o700 });
          }
          if (previous && workspaceChanged) {
            migrateWorkspaceAllowWrite(previous.workspaceDir, body.workspaceDir, body.sandbox);
          }
          this.store.saveAgent(body);
          // 任意配置保存都可能影响工作区读取（尤其 denyRead/allowWrite）：
          // 清进程内快照/会话缓存，让下一轮按新配置重新扫描/构建
          AgentManager.getInstance().purgeAgent(body.id);
          AgentManager.getInstance().reloadModels();
          this.sendJson(res, { success: true });
          return;
        }
        if (method === "DELETE") {
          const id = url.searchParams.get("id");
          if (!id) {
            this.sendError(res, 400, "id is required");
            return;
          }
          const agent = this.store.getAgent(id);
          if (!agent) {
            this.sendError(res, 404, `agent '${id}' not found`);
            return;
          }
          try {
            // 归档前先过 store 的删除策略（保留项/渠道绑定），避免无谓的目录移动
            this.store.assertAgentDeletable(id);
          } catch (err) {
            this.sendError(res, 400, (err as Error).message);
            return;
          }
          const archived = archiveDefaultWorkspace(agent);
          try {
            // 六期：先批量标记 + 取消该 Agent 的调度 durable task，再软删业务行
            await SchedulerRuntime.getInstance().abortForAgent(id);
            this.store.deleteAgent(id);
          } catch (err) {
            // DB 删除失败 → 回滚归档
            if (archived.moved && archived.archivePath && existsSync(archived.archivePath)) {
              try {
                renameSync(archived.archivePath, agent.workspaceDir);
              } catch (rollbackErr) {
                logger.warn("Server", `Failed to roll back workspace archive for '${id}': ${rollbackErr}`);
              }
            }
            throw err;
          }
          AgentManager.getInstance().purgeAgent(id);
          this.sendJson(res, {
            success: true,
            ...(archived.moved ? { archivedWorkspace: archived.archivePath } : {}),
            ...(archived.reason ? { archiveNote: archived.reason } : {}),
          });
          return;
        }
      }

      // 8. Channel types metadata (前端表单的单一真相源)
      if (pathname === "/api/channel-types" && method === "GET") {
        this.sendJson(res, listPublicChannelTypes());
        return;
      }

      // 8. Channels API
      if (pathname === "/api/channels") {
        if (method === "GET") {
          this.sendJson(
            res,
            this.store.listChannels().map((c) => {
              const descriptor = getChannelType(c.type);
              return {
                ...c,
                credentials: descriptor
                  ? maskChannelCredentials(descriptor, c.credentials)
                  : maskCredentials(c.credentials),
              };
            }),
          );
          return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody(req);
          if (!body.id || !body.name || !body.type || !body.boundAgentId) {
            this.sendError(res, 400, "id, name, type, and boundAgentId are required");
            return;
          }
          if (
            body.credentials !== undefined &&
            (typeof body.credentials !== "object" ||
              body.credentials === null ||
              Array.isArray(body.credentials))
          ) {
            this.sendError(res, 400, "credentials must be an object");
            return;
          }
          const descriptor = getChannelType(body.type);
          if (!descriptor) {
            this.sendError(res, 400, `unknown channel type: ${body.type}`);
            return;
          }
          const previous = this.store.getChannel(body.id);
          if (!previous && (body.id.includes(":") || ["group-v1", "local", "channel_session", "scheduler", "web-playground"].includes(body.id))) {
            this.sendError(res, 400, "保留的会话命名空间");
            return;
          }
          // terminal 只能编辑既有实例；其他类型按 creatable 判定
          if (!previous && !descriptor.creatable) {
            this.sendError(
              res,
              400,
              `channel type '${body.type}' is managed outside the admin UI and cannot be created here`,
            );
            return;
          }
          body.enabled = body.enabled !== false;
          if (!this.store.getAgent(body.boundAgentId)) {
            this.sendError(res, 400, `bound agent '${body.boundAgentId}' does not exist`);
            return;
          }

          // 先用当前快照预检给用户可读的 400；真正落库在 manager 锁内基于最新配置重算
          try {
            buildChannelConfig(descriptor, body, previous);
          } catch (err) {
            this.sendError(res, 400, err instanceof Error ? err.message : String(err));
            return;
          }

          try {
            await ChannelManager.getInstance().saveAndRestart(body.id, (fresh) =>
              buildChannelConfig(descriptor, body, fresh),
            );
          } catch (err) {
            this.sendError(res, 500, `channel saved but adapter start failed: ${err instanceof Error ? err.message : err}`);
            return;
          }
          this.store.recordAudit("channel.saved", { channelId: body.id, type: body.type, enabled: body.enabled });
          this.sendJson(res, { success: true });
          return;
        }
        if (method === "DELETE") {
          const handled = await this.handleDeleteAsync(url, res, (id) =>
            ChannelManager.getInstance().deleteChannel(id),
          );
          if (handled) return;
        }
      }

      // 8b. 渠道健康检查 (manager.getHealth, 管理台渠道卡片)
      if (/^\/api\/channels\/[^/]+\/health$/.test(pathname) && method === "GET") {
        const channelId = decodeURIComponent(pathname.split("/")[3]);
        if (!this.store.getChannel(channelId)) {
          this.sendError(res, 404, `Channel '${channelId}' not found`);
          return;
        }
        this.sendJson(res, await ChannelManager.getInstance().getHealth(channelId));
        return;
      }

      // 8c. 通用渠道认证 (QR 等)：descriptor.auth 声明，路由与前端均不感知具体渠道。
      // 旧 /qr-login、/qr-status 保留为别名（兼容旧构建产物），内部走同一逻辑。
      if (
        /^\/api\/channels\/[^/]+\/(qr-login|auth\/start)$/.test(pathname) &&
        method === "POST"
      ) {
        const channelId = decodeURIComponent(pathname.split("/")[3]);
        const channel = this.store.getChannel(channelId);
        if (!channel) {
          this.sendError(res, 404, `Channel '${channelId}' not found`);
          return;
        }
        const auth = getChannelType(channel.type)?.auth;
        if (!auth) {
          this.sendError(res, 400, `channel type '${channel.type}' does not support interactive login`);
          return;
        }
        if (!channel.enabled) {
          this.sendError(res, 400, "channel is disabled; enable it before QR login");
          return;
        }
        try {
          const qr = await auth.start(channel);
          const now = Date.now();
          for (const [key, session] of this.authSessions) {
            if (session.expiresAt <= now) this.authSessions.delete(key);
          }
          this.authSessions.set(qr.qrcode, {
            channelId,
            type: channel.type,
            updatedAt: channel.updatedAt,
            expiresAt: now + 10 * 60_000,
          });
          const dataUrl = await QRCode.toDataURL(qr.qrcodeImgContent || qr.qrcode, { margin: 1 });
          this.sendJson(res, { ...qr, dataUrl });
        } catch (err) {
          this.sendError(res, 502, `channel auth start failed: ${err instanceof Error ? err.message : err}`);
        }
        return;
      }
      if (
        /^\/api\/channels\/[^/]+\/(qr-status|auth\/poll)$/.test(pathname) &&
        method === "GET"
      ) {
        const channelId = decodeURIComponent(pathname.split("/")[3]);
        const qrcode = url.searchParams.get("qrcode");
        const redirectHost = url.searchParams.get("redirect_host");
        if (!qrcode) {
          this.sendError(res, 400, "qrcode is required");
          return;
        }
        const channel = this.store.getChannel(channelId);
        if (!channel) {
          this.sendError(res, 404, `Channel '${channelId}' not found`);
          return;
        }
        const descriptor = getChannelType(channel.type);
        const auth = descriptor?.auth;
        if (!auth) {
          this.sendError(res, 400, `channel type '${channel.type}' does not support interactive login`);
          return;
        }
        if (!channel.enabled) {
          this.sendError(res, 400, "channel is disabled");
          return;
        }
        const authSession = this.authSessions.get(qrcode);
        if (
          !authSession ||
          authSession.channelId !== channelId ||
          authSession.type !== channel.type ||
          authSession.expiresAt <= Date.now()
        ) {
          this.authSessions.delete(qrcode);
          this.sendError(res, 400, "auth session expired; restart QR login");
          return;
        }
        try {
          const result = await auth.poll({ qrcode, redirectHost: redirectHost || undefined }, channel);
          if (result.credentials) {
            const confirmed = result.credentials;
            let saved = false;
            await ChannelManager.getInstance().saveAndRestart(channelId, (fresh) => {
              // 会话必须在锁内原子 claim：并发 confirmed 只有一个能拿到
              if (this.authSessions.get(qrcode) !== authSession) return null;
              // 发起扫码后配置被编辑/删除重建 → 旧二维码不得写入新渠道
              if (
                !fresh ||
                !fresh.enabled ||
                fresh.type !== channel.type ||
                fresh.updatedAt !== authSession.updatedAt
              ) {
                return null;
              }
              saved = true;
              this.authSessions.delete(qrcode);
              return {
                ...fresh,
                credentials: { ...fresh.credentials, ...confirmed },
                updatedAt: Date.now(),
              };
            });
            this.authSessions.delete(qrcode);
            this.authSessions.delete(qrcode);
            if (!saved) {
              this.sendError(res, 409, "auth session stale (channel changed or deleted); restart QR login");
              return;
            }
            const identity = result.identity ?? String(confirmed.accountId ?? "");
            this.store.recordAudit("channel.auth_confirmed", {
              channelId,
              type: channel.type,
              ...(identity ? { identity } : {}),
            });
            logger.info("WebServer", `Channel '${channelId}' authenticated via ${auth.kind}`);
          }
          this.sendJson(res, {
            status: result.status,
            // scaned_but_redirect: 前端后续轮询必须带回来这个 host
            redirectHost: result.redirectHost,
          });
        } catch (err) {
          this.sendError(res, 502, `channel auth poll failed: ${err instanceof Error ? err.message : err}`);
        }
        return;
      }

      // 9. Skills API (三类统一: extension / skill / mcp; 文档型附正文预览)
      if (pathname === "/api/skills" && method === "GET") {
        const skills = SkillRegistry.getInstance().listSkills().map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          category: s.category,
          builtin: s.builtin,
          kind: s.kind,
          scope: s.scope ?? "platform",
          ...(s.ownerAgentId ? { ownerAgentId: s.ownerAgentId } : {}),
          ...(s.autoEnabled ? { autoEnabled: true } : {}),
          toolCount: s.extension.tools?.length ?? 0,
          ...(s.document
            ? {
                location: s.document.location,
                bodyPreview: s.document.body.slice(0, 400),
                warnings: s.document.warnings,
                disableModelInvocation: s.document.disableModelInvocation,
                ...(s.document.spec ? { spec: s.document.spec } : {}),
              }
            : {}),
        }));
        this.sendJson(res, skills);
        return;
      }

      // 9b-1b. 工作区技能/记忆（五期）: 受保护扫描 + 强制重扫
      const workspaceMatch = pathname.match(/^\/api\/agents\/([^/]+)\/workspace-skills(?:\/reload)?$/);
      if (workspaceMatch && (method === "GET" || method === "POST")) {
        const agentId = decodeURIComponent(workspaceMatch[1]);
        if (!this.store.getAgent(agentId)) {
          this.sendError(res, 404, `agent '${agentId}' not found`);
          return;
        }
        if (method === "POST" && !pathname.endsWith("/reload")) {
          this.sendError(res, 405, "use POST .../workspace-skills/reload");
          return;
        }
        // GET 走普通指纹同步（面板打开/SSE 刷新不强制全量扫描）；
        // POST /reload 才强制重扫
        const snapshot =
          method === "POST"
            ? await syncWorkspaceSkills(agentId, { force: true })
            : await syncWorkspaceSkills(agentId);
        if (!snapshot) {
          this.sendError(res, 404, `agent '${agentId}' not found`);
          return;
        }
        const agent = this.store.getAgent(agentId);
        const wsCanonical = agent ? canonicalPath(agent.workspaceDir) : "";
        const wsLexical = agent ? resolve(agent.workspaceDir) : "";
        const relPath = (p?: string): string | undefined => {
          if (!p) return undefined;
          if (wsCanonical && isInsidePath(wsCanonical, p)) return relative(wsCanonical, p);
          if (wsLexical && isInsidePath(wsLexical, p)) return relative(wsLexical, p);
          return basename(p);
        };
        const sanitizeReason = (reason: string): string =>
          (wsCanonical ? reason.replaceAll(wsCanonical, "<workspace>") : reason)
            .replaceAll(wsLexical || "\u0000", "<workspace>");
        this.sendJson(res, {
          agentId: snapshot.agentId,
          enabled: snapshot.enabled,
          roots: snapshot.roots.map((r) => relPath(r) ?? r),
          skills: snapshot.skills.map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            path: relPath(s.sourcePath ?? s.document?.location),
            warnings: s.document?.warnings ?? [],
            ...(s.document?.spec ? { spec: s.document.spec } : {}),
          })),
          // 诊断同样只暴露相对路径/文件名，避免管理 API 泄露宿主绝对路径
          diagnostics: snapshot.diagnostics.map((d) => ({
            ...d,
            path: relPath(d.path) ?? d.path,
            reason: sanitizeReason(d.reason),
          })),
          // 默认不返回记忆正文预览：只给文件名/大小/截断标记
          memory: snapshot.memory
            ? {
                path: relPath(snapshot.memory.path) ?? basename(snapshot.memory.path),
                bytes: snapshot.memory.bytes,
                truncated: snapshot.memory.truncated,
                mtimeMs: snapshot.memory.mtimeMs,
              }
            : null,
          scannedAt: snapshot.scannedAt,
        });
        return;
      }

      // 9b-2. 技能热刷新: 重扫 .bot/skills 并 reconcile durable registry——
      // 只改 SkillRegistry 是"假成功" (模型可用性由 AgentManager 的 registry 决定)
      if (pathname === "/api/skills/reload" && method === "POST") {
        const diff = await loadCustomSkills();
        const agentManager = AgentManager.getInstance();
        for (const ext of diff.upserted) agentManager.installExtension(ext);
        for (const name of diff.removed) agentManager.uninstallExtension(name);
        await McpBridge.getInstance().sync(this.store);
        this.store.recordAudit("skills.reloaded", {
          upserted: diff.upserted.map((e) => e.name),
          removed: diff.removed,
        });
        this.sendJson(res, {
          success: true,
          upserted: diff.upserted.map((e) => e.name),
          removed: diff.removed,
          ...(diff.codeReloadLimited
            ? { note: "tool skill code changed but requires a restart (ESM module cache)" }
            : {}),
        });
        return;
      }

      // 9b. MCP Servers API (凭据语义同渠道: headers/env 响应掩码, 掩码值提交还原)
      if (pathname === "/api/mcp-servers") {
        if (method === "GET") {
          this.sendJson(
            res,
            this.store.listMcpServers().map((s) => ({
              ...s,
              env: maskCredentials(s.env ?? {}),
              headers: maskCredentials(s.headers ?? {}),
            })),
          );
          return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody(req);
          if (!body.id || !body.name || !body.transport) {
            this.sendError(res, 400, "id, name, and transport are required");
            return;
          }
          // id 进入工具名 mcp__<id>__ 与连接缓存 key——必须是字符串且只允许安全字符
          // (NUL 曾造成 closeServerClients 前缀碰撞; JSON number 会被 String() 掩盖)
          if (typeof body.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(body.id)) {
            this.sendError(res, 400, "id must be a string containing only letters, digits, '_' and '-'");
            return;
          }
          if (body.transport === "stdio" && !body.command) {
            this.sendError(res, 400, "stdio transport requires command");
            return;
          }
          if (body.transport === "http" && !body.url) {
            this.sendError(res, 400, "http transport requires url");
            return;
          }
          this.store.saveMcpServer(normalizeMcpServerInput(body, this.store.getMcpServer(body.id)));
          this.store.recordAudit("mcp.server_saved", { serverId: body.id, transport: body.transport });
          // registry 重装即刻生效 (会话按名字解析扩展); 返回连接状态供前端展示
          const syncResults = await McpBridge.getInstance().sync(this.store);
          const mine = syncResults.find((r) => r.serverId === body.id);
          this.sendJson(res, {
            success: true,
            ok: mine?.ok ?? true,
            toolCount: mine?.toolCount ?? 0,
            warnings: mine?.warnings ?? [],
          });
          return;
        }
        if (
          method === "DELETE" &&
          this.handleDelete(url, res, (id) => {
            this.store.deleteMcpServer(id);
            this.store.recordAudit("mcp.server_deleted", { serverId: id });
          })
        ) {
          await McpBridge.getInstance().sync(this.store);
          return;
        }
      }

      // 9c. MCP 连接测试 (不落库不装扩展)
      if (pathname === "/api/mcp-servers/test" && method === "POST") {
        const body = await this.readJsonBody(req);
        // 已存 server 的 headers/env 掩码值在此还原后再试连
        const server = normalizeMcpServerInput(
          { ...body, id: body.id || "test" },
          body.id ? this.store.getMcpServer(body.id) : undefined,
        );
        this.store.recordAudit("mcp.server_test", { serverId: server.id, transport: server.transport });
        this.sendJson(res, await McpBridge.getInstance().testServer(server));
        return;
      }

      // 10. Scheduled Tasks API (管理台视角: 全部 Agent 的任务; 删除为逻辑删除;
      //     六期: schedule_version 代际 + durable task 生命周期 + run ledger)
      if (pathname === "/api/scheduled-tasks") {
        if (method === "GET") {
          const tasks = this.store.listScheduledTasks();
          const live = await AgentManager.getInstance().listDurableTasks();
          const byId = new Map(live.map((t) => [t.id, t]));
          this.sendJson(
            res,
            tasks.map((t) => ({
              ...t,
              liveState: t.durableTaskId ? byId.get(t.durableTaskId)?.state ?? null : null,
            })),
          );
          return;
        }
        if (method === "POST") {
          const body = await this.readJsonBody(req);
          const error = this.validateTaskInput(body);
          if (error) {
            this.sendError(res, 400, error);
            return;
          }
          const previous = body.id ? this.store.getScheduledTaskRaw(body.id) : undefined;
          if (previous?.deletedAt) {
            this.sendError(res, 404, "task not found");
            return;
          }
          const now = Date.now();
          const scheduleType = body.scheduleType;
          const task: any = {
            ...(previous ?? {}),
            id: body.id || `task-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            agentId: body.agentId,
            name: body.name,
            prompt: body.prompt,
            scheduleType,
            runAt: scheduleType === "once" ? Number(body.runAt) : undefined,
            intervalSeconds: scheduleType === "every" ? Number(body.intervalSeconds) : undefined,
            cronExpr: scheduleType === "cron" ? String(body.cronExpr) : undefined,
            enabled: body.enabled ?? previous?.enabled ?? true,
            notifyEnabled: body.notifyEnabled ?? previous?.notifyEnabled ?? true,
            runCount: previous?.runCount ?? 0,
            durableState: previous?.durableState ?? "pending",
            scheduleVersion: previous?.scheduleVersion ?? 0,
            createdAt: previous?.createdAt ?? now,
            updatedAt: now,
          };
          task.nextRunAt = computeNextRunAt(task, now);
          const scheduleChanged =
            !previous ||
            previous.scheduleType !== task.scheduleType ||
            previous.runAt !== task.runAt ||
            previous.intervalSeconds !== task.intervalSeconds ||
            previous.cronExpr !== task.cronExpr;
          const enabledChanged = !previous || previous.enabled !== task.enabled;
          const durableActive = SchedulerRuntime.isDurableActive();
          if (!durableActive) {
            // polling 回滚模式（或测试进程未初始化 Harness）：保留旧行为，不创建 durable task
            this.store.saveScheduledTask(task);
            this.store.recordAudit("scheduler.task_saved", {
              taskId: task.id,
              via: "admin",
              agentId: task.agentId,
            });
            EventBus.getInstance().publish({
              type: "task.updated",
              taskId: task.id,
              agentId: task.agentId,
            });
            this.sendJson(res, {
              success: true,
              id: task.id,
              nextRunAt: task.nextRunAt,
              durableState: task.durableState,
              scheduleVersion: task.scheduleVersion,
            });
            return;
          }
          try {
            if (!SchedulerRuntime.getInstance().isReady()) {
              this.sendError(res, 503, "durable scheduler is not ready (draining/starting)");
              return;
            }
            const saved = await SchedulerRuntime.getInstance().saveTaskDefinition(task, {
              scheduleChanged,
              enabledChanged,
            });
            this.store.recordAudit("scheduler.task_saved", {
              taskId: saved.task.id,
              via: "admin",
              agentId: saved.task.agentId,
            });
            EventBus.getInstance().publish({
              type: "task.updated",
              taskId: saved.task.id,
              agentId: saved.task.agentId,
            });
            this.sendJson(
              res,
              {
                success: true,
                id: saved.task.id,
                nextRunAt: saved.task.nextRunAt,
                durableState: saved.task.durableState,
                scheduleVersion: saved.task.scheduleVersion,
                ...(saved.aborting ? { status: "aborting" } : {}),
              },
              saved.aborting ? 202 : 200,
            );
          } catch (err) {
            this.sendError(res, err instanceof ConversationPoisoned ? 409 : 500, (err as Error).message);
          }
          return;
        }
      }

      // 10a. run ledger / reset-conversation（先于通配 DELETE 匹配）
      const runsMatch = pathname.match(/^\/api\/scheduled-tasks\/([^/]+)\/runs$/);
      if (runsMatch && method === "GET") {
        const taskId = decodeURIComponent(runsMatch[1]);
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
        const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
        this.sendJson(res, {
          items: this.store.listScheduledRuns(taskId, limit, offset),
          total: this.store.countScheduledRuns(taskId),
        });
        return;
      }
      const resetMatch = pathname.match(/^\/api\/scheduled-tasks\/([^/]+)\/reset-conversation$/);
      if (resetMatch && method === "POST") {
        if (isDraining()) {
          this.sendError(res, 503, "gateway 正在重启 (draining)");
          return;
        }
        const taskId = decodeURIComponent(resetMatch[1]);
        if (!SchedulerRuntime.isDurableActive()) {
          this.sendError(res, 409, "durable scheduler is not active");
          return;
        }
        if (!SchedulerRuntime.getInstance().isReady()) {
          this.sendError(res, 503, "durable scheduler is not ready (draining/starting)");
          return;
        }
        try {
          const result = await SchedulerRuntime.getInstance().resetConversation(taskId);
          EventBus.getInstance().publish({
            type: "task.updated",
            taskId,
            agentId: this.store.getScheduledTaskRaw(taskId)?.agentId ?? "",
          });
          this.sendJson(res, { success: true, ...result });
        } catch (err) {
          this.sendError(res, 409, (err as Error).message);
        }
        return;
      }

      if (pathname === "/api/scheduled-tasks" && method === "DELETE") {
        const id = url.searchParams.get("id");
        if (!id) {
          this.sendError(res, 400, "id is required");
          return;
        }
        const raw = this.store.getScheduledTaskRaw(id);
        if (!raw || raw.deletedAt) {
          this.sendError(res, 404, "task not found");
          return;
        }
        if (!SchedulerRuntime.isDurableActive()) {
          this.store.softDeleteScheduledTask(id);
        } else {
          if (!SchedulerRuntime.getInstance().isReady()) {
            this.sendError(res, 503, "durable scheduler is not ready (draining/starting)");
            return;
          }
          try {
            const result = await SchedulerRuntime.getInstance().deleteTask(id);
            if (result.aborting) logger.warn("Server", `Task '${id}' delete is still aborting`);
          } catch (err) {
            this.sendError(res, 500, (err as Error).message);
            return;
          }
        }
        this.store.recordAudit("scheduler.task_deleted", { taskId: id, via: "admin" });
        EventBus.getInstance().publish({
          type: "task.updated",
          taskId: id,
          agentId: raw.agentId,
        });
        this.sendJson(res, { success: true });
        return;
      }

      // 10b. 手动触发 (编辑器"立即运行"按钮; 统一走 reserve/lease/ledger/outbox)
      if (pathname === "/api/scheduled-tasks/trigger" && method === "POST") {
        const body = await this.readJsonBody(req);
        // drain 闸 body 后二次校验 (R4 评审 M-3, 与 cancel/reset 同款)
        if (isDraining()) {
          this.sendError(res, 503, "gateway 正在重启 (draining), 暂不接受手动触发");
          return;
        }
        const taskId = String(body.id ?? "");
        const durableActive = SchedulerRuntime.isDurableActive();
        if (!durableActive) {
          // polling 回滚模式：旧的手动触发路径（无 ledger/outbox）
          const task = this.store.getScheduledTask(taskId);
          if (!task || task.deletedAt) {
            this.sendError(res, 404, "task not found");
            return;
          }
          const runNumber = this.store.incrementScheduledTaskRun(task.id);
          this.store.recordAudit("scheduler.task_triggered", {
            taskId: task.id,
            via: "admin",
            runNumber,
          });
          void AgentManager.getInstance()
            .chat(
              task.agentId,
              `scheduler:${task.id}`,
              buildTriggerMessage({
                name: task.name,
                prompt: task.prompt,
                scheduledFor: Date.now(),
                manual: true,
              }),
            )
            .then((answer) => {
              const fresh = this.store.getScheduledTask(task.id);
              if (fresh) {
                this.store.saveScheduledTask({
                  ...fresh,
                  lastRunAt: Date.now(),
                  lastStatus: "ok",
                  lastResult: answer.slice(0, LAST_RESULT_MAX_CHARS),
                  runCount: fresh.runCount,
                  updatedAt: Date.now(),
                });
              }
              EventBus.getInstance().publish({
                type: "scheduler.completed",
                taskId: task.id,
                taskName: task.name,
                agentId: task.agentId,
                status: "ok",
                runNumber,
                result: answer,
              });
            })
            .catch((err) => {
              this.store.recordAudit("scheduler.error", {
                taskId: task.id,
                error: String(err),
              });
            });
          this.sendJson(res, { success: true, runNumber });
          return;
        }
        try {
          if (!SchedulerRuntime.getInstance().isReady()) {
            this.sendError(res, 503, "durable scheduler is not ready (draining/starting)");
            return;
          }
          const run = await SchedulerRuntime.getInstance().triggerManual(taskId);
          this.store.recordAudit("scheduler.task_triggered", {
            taskId,
            via: "admin",
            runNumber: run.runNumber,
            runId: run.runId,
          });
          this.sendJson(res, { success: true, status: "running", ...run });
        } catch (err) {
          if (
            err instanceof RunBusy ||
            err instanceof ConversationPoisoned ||
            err instanceof ConversationMissing
          ) {
            this.sendError(res, 409, err.message);
          } else if (err instanceof SchedulerNotReady) {
            this.sendError(res, 503, "scheduler is not ready");
          } else {
            const message = (err as Error).message;
            this.sendError(res, /not found/i.test(message) ? 404 : 400, message);
          }
        }
        return;
      }

      // 10c. Durable Tasks API (1.5.0: 只展示 live 任务；状态含 pending)
      if (pathname === "/api/durable-tasks" && method === "GET") {
        this.sendJson(res, { tasks: await AgentManager.getInstance().listDurableTasks() });
        return;
      }
      // 10d. 1.5.0: restart-limited 任务已 terminal，恢复 = 用户显式重建 durable task
      //（官方语义是“重新 submit”，不是已删除的 Harness.retryTask）。
      const recreateDurable = pathname.match(/^\/api\/scheduled-tasks\/([^/]+)\/recreate-durable$/);
      if (recreateDurable && method === "POST") {
        if (isDraining()) {
          this.sendError(res, 503, "gateway 正在重启 (draining), 暂不接受任务重建");
          return;
        }
        const taskId = decodeURIComponent(recreateDurable[1]);
        try {
          const result = await SchedulerRuntime.getInstance().recreateDurableTask(taskId);
          if (!result.ok) {
            const status = result.reason === "not_found" ? 404 : 409;
            this.sendError(res, status, `cannot recreate durable task '${taskId}': ${result.reason}`);
            return;
          }
          this.store.recordAudit("scheduler.durable_recreated", { taskId });
          this.sendJson(res, { success: true });
        } catch (err) {
          this.sendError(res, 500, (err as Error).message);
        }
        return;
      }

      // 11. Audit Logs API (四期: 事件类型 × Agent × 时间范围 过滤 + 分页)
      if (pathname === "/api/audit-logs" && method === "GET") {
        const event = url.searchParams.get("event") || undefined;
        const agentId = url.searchParams.get("agentId") || undefined;
        const since = url.searchParams.get("since");
        const until = url.searchParams.get("until");
        const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get("limit") || "100", 10) || 100));
        const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
        const result = this.store.listAuditLogsFiltered({
          event,
          agentId,
          since: since ? Number(since) : undefined,
          until: until ? Number(until) : undefined,
          limit,
          offset,
        });
        this.sendJson(res, result);
        return;
      }

      // 11a. 会话浏览 (四期 §6.2 #1): channel_sessions 列表 / 会话时间线 /
      //      全文搜索——内容经 pi-durable Conversation API 只读，不触碰私有表。
      if (pathname === "/api/sessions" && method === "GET") {
        const manager = AgentManager.getInstance();
        this.sendJson(res, this.store.listSessions().map(row => {
          const id = String(row.conversationId);
          const route = manager.resolveConversationSession(id);
          if (!route || route.agentId !== row.agentId || route.sessionId.startsWith("scheduler:")) return row;
          const { agentId, sessionId } = route;
          const mapping = this.store.getSession("channel_session", agentId + ":" + sessionId);
          if (String(mapping?.conversationId) !== id) return row;
          const scope = groupScope(sessionId);
          return { ...row, ...scope, sessionId, busy: manager.isBusy(agentId, sessionId),
            online: !!ChannelManager.getInstance().getAdapter(scope?.channelInstanceId ?? row.channelInstanceId),
            deliverable: !!destination(this.store, agentId, sessionId, id) };
        }));
        return;
      }
      // 显式会话查找 (R1 评审 B6/B14): AgentManager 的哨兵映射行 peerId 是
      // `${agentId}:${sessionId}`, 前端猜字符串形态不可靠——由后端按同一
      // 语义查 (channel_session 哨兵行 + 真实渠道行, 真实行优先)
      if (pathname === "/api/sessions/find" && method === "GET") {
        const agentId = url.searchParams.get("agentId") || "";
        const sessionId = url.searchParams.get("sessionId") || "";
        if (!agentId || !sessionId) {
          this.sendError(res, 400, "agentId and sessionId are required");
          return;
        }
        const row =
          this.store.findSessionByKeys(agentId, sessionId) ??
          undefined;
        this.sendJson(res, row ?? null);
        return;
      }
      if (pathname === "/api/sessions/search" && method === "GET") {
        const q = url.searchParams.get("q") || "";
        const conversationIds = this.store.listSessions().map((s) => Number(s.conversationId));
        this.sendJson(
          res,
          await searchConversations(q, AgentManager.getInstance().getHarness(), conversationIds),
        );
        return;
      }
      if (/^\/api\/sessions\/[^/]+\/history$/.test(pathname) && method === "GET") {
        const conversationId = Number(pathname.split("/")[3]);
        if (!Number.isInteger(conversationId) || conversationId <= 0) {
          this.sendError(res, 400, "invalid conversation id");
          return;
        }
        this.sendJson(
          res,
          await readConversationHistory(conversationId, AgentManager.getInstance().getHarness()),
        );
        return;
      }

      // 11a-2. 七期：上下文策略 / 会话观测 / 手动压缩
      if (pathname === "/api/context/policy" && method === "GET") {
        const policy = loadContextPolicy(this.store);
        const effective = this.store.listModelProviders().flatMap((provider) =>
          modelsForProvider(this.store, provider)
            .sort()
            .map((modelId) => {
              const meta = resolveModelMetadata(provider, modelId, this.store);
              const thresholds = resolveContextThresholds(policy, meta.contextWindow);
              return {
                providerId: provider.id,
                modelId,
                contextWindow: meta.contextWindow,
                keepRecentTokens: thresholds.keepRecent,
                scheduledKeepRecentTokens: thresholds.scheduledKeepRecent,
                globalThreshold: thresholds.globalThreshold,
                scheduledFallbackThreshold: thresholds.scheduledFallbackThreshold,
                fixedThreshold: thresholds.fixedThreshold,
                idleHours: thresholds.idleHours,
              };
            }),
        );
        this.sendJson(res, {
          policy,
          effective,
          catalogFetchedAt: catalogFetchedAt(this.store),
        });
        return;
      }
      if (pathname === "/api/context/policy" && method === "PUT") {
        const body = await this.readJsonBody(req);
        const policy = parseContextPolicy(JSON.stringify(body.policy ?? body));
        const invalid = validateContextPolicy(policy);
        if (invalid) {
          this.sendError(res, 400, invalid);
          return;
        }
        saveContextPolicy(policy, this.store);
        AgentManager.getInstance().applyContextPolicy(policy);
        this.store.recordAudit("context.policy_updated", {
          strategies: policy.strategies,
        });
        this.sendJson(res, { success: true, policy });
        return;
      }

      if (pathname === "/api/context/sessions" && method === "GET") {
        const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 100;
        const offsetRaw = Number.parseInt(url.searchParams.get("offset") ?? "", 10);
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;
        const agentId = url.searchParams.get("agentId") || undefined;
        const kindParam = url.searchParams.get("kind");
        const sessionKind = kindParam === "scheduled" || kindParam === "normal" ? kindParam : undefined;
        const since = url.searchParams.get("from") ? Number(url.searchParams.get("from")) : undefined;
        const until = url.searchParams.get("to") ? Number(url.searchParams.get("to")) : undefined;
        const q = (url.searchParams.get("q") || "").trim().toLowerCase();
        const result = this.store.listContextSessions({
          agentId,
          sessionKind,
          since: Number.isFinite(since) ? since : undefined,
          until: Number.isFinite(until) ? until : undefined,
          q: q || undefined,
          limit,
          offset,
        });
        const rows = result.rows.map((row) => {
          let label = row.sessionId;
          if (row.schedulerTaskName) {
            label = row.schedulerTaskName;
          } else if (row.channelName) {
            const channelId = row.sessionId.split(":")[0];
            label = `${row.channelName} · ${row.sessionId.slice(channelId.length + 1)}`;
          } else if (row.sessionId.startsWith("web-playground:")) {
            label = "Web Playground";
          } else if (row.sessionId.startsWith("terminal-main:")) {
            label = "终端";
          }
          return {
            ...row,
            agentName: row.agentName ?? row.agentId,
            label,
            fillRatio:
              row.contextTokens !== undefined && row.contextWindow && row.contextWindow > 0
                ? Math.min(1, row.contextTokens / row.contextWindow)
                : undefined,
          };
        });
        this.sendJson(res, { rows, total: result.total, limit, offset });
        return;
      }

      const turnsMatch = pathname.match(/^\/api\/context\/sessions\/([^/]+)\/turns$/);
      if (turnsMatch && method === "GET") {
        const conversationId = decodeURIComponent(turnsMatch[1]!);
        const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 50;
        const offsetRaw = Number.parseInt(url.searchParams.get("offset") ?? "", 10);
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;
        this.sendJson(res, {
          conversationId,
          turns: this.store.listLlmTurns(conversationId, limit, offset),
          total: this.store.countLlmTurns(conversationId),
          compactions: this.store.listCompactionEvents({ conversationId, limit: 200 }),
        });
        return;
      }

      const turnMatch = pathname.match(/^\/api\/context\/turns\/([^/]+)$/);
      if (turnMatch && method === "GET") {
        const turnId = decodeURIComponent(turnMatch[1]!);
        const turn = this.store.getLlmTurn(turnId);
        if (!turn) {
          this.sendError(res, 404, `Turn '${turnId}' not found`);
          return;
        }
        this.sendJson(res, {
          turn,
          requests: this.store.listLlmRequests(turnId),
          tools: this.store.listToolInvocations(turnId),
          compactions: this.store.listCompactionEvents({ turnId, limit: 100 }),
        });
        return;
      }

      const compactMatch = pathname.match(/^\/api\/context\/sessions\/([^/]+)\/compact$/);
      if (compactMatch && method === "POST") {
        if (isDraining()) {
          this.sendError(res, 503, "gateway 正在重启 (draining), 暂不接受压缩任务; 请稍后重试");
          return;
        }
        const conversationId = decodeURIComponent(compactMatch[1]!);
        const body = await this.readJsonBody(req);
        // 读 body 期间可能刚开始 drain：复检，避免启动 90s 压缩
        if (isDraining()) {
          this.sendError(res, 503, "gateway 正在重启 (draining), 暂不接受压缩任务; 请稍后重试");
          return;
        }
        const instructions = typeof body.instructions === "string" ? body.instructions : undefined;

        // busy 前置检查（与 chat/compact 使用同一 session key 推导）
        if (AgentManager.getInstance().isConversationBusy(conversationId)) {
          this.sendError(res, 409, "会话正在生成，请先取消或等待本轮结束");
          return;
        }
        try {
          const outcome = await AgentManager.getInstance().compactConversation(conversationId, instructions);
          this.store.recordAudit("context.manual_compact", {
            conversationId,
            status: outcome.status,
            beforeTokens: outcome.beforeTokens ?? null,
            afterTokens: outcome.afterTokens ?? null,
          });
          this.sendJson(res, outcome);
        } catch (err: any) {
          if (err instanceof ConversationMissing) {
            this.sendError(res, 404, err.message);
            return;
          }
          this.sendError(res, 500, err?.message || "compaction failed");
        }
        return;
      }

      // 11. Chat API (Web Playground; 四期 M0: 统一经 ChatOrchestrator——
      // 命令层先行, /reset 等在 Web 与 IM 语义一致, 未识别命令不再直达 LLM)
      if (pathname === "/api/chat" && method === "POST") {
        // drain 期间拒绝新任务 (R1 评审 B6/M6: 与 IM/WS 同一闸口)
        if (isDraining()) {
          this.sendError(res, 503, "gateway 正在重启 (draining), 暂不接受新消息; 请稍后重发");
          return;
        }
        const body = await this.readJsonBody(req);
        const { agentId, message, sessionId } = body;
        if (!agentId || !message) {
          this.sendError(res, 400, "agentId and message are required");
          return;
        }

        const effectiveSessionId = sessionId || playgroundSession(agentId);

        if (req.headers.accept?.includes("text/event-stream")) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });

          let finished = false;
          try {
            // 断开 = detach (四期 §4.1, R1 评审 B10/B13): 客户端断开/刷新
            // 不再中止生成——生成自然交付, 中止只走显式 /api/chat/cancel。
            // 多标签同看一会话时, 关一个标签不再杀掉别人正在看的 turn
            const outcome = await handleChatInbound({
              channel: "web",
              channelInstanceId: "web",
              peerId: effectiveSessionId,
              agentId,
              sessionId: effectiveSessionId,
              message,
              onChunk: (chunk) => {
                res.write(`data: ${JSON.stringify(chunk)}\n\n`);
              },
            });
            // 命令结果一次性下发 (前端按 delta 渲染, 无流式过程);
            // data (switchTo 等) 透传给前端消费 (R2 评审 B7)
            if (outcome.handled) {
              res.write(`data: ${JSON.stringify({ delta: outcome.reply, data: outcome.data })}\n\n`);
            }
            res.write(`data: [DONE]\n\n`);
          } catch (err: any) {
            res.write(`data: ${JSON.stringify({ error: err?.message || String(err) })}\n\n`);
          } finally {
            finished = true;
            res.end();
          }
          return;
        }

        try {
          const outcome = await handleChatInbound({
            channel: "web",
            channelInstanceId: "web",
            peerId: effectiveSessionId,
            agentId,
            sessionId: effectiveSessionId,
            message,
          });
          this.sendJson(res, {
            success: true,
            answer: outcome.reply,
            command: outcome.handled,
            // /agent <id> 的 switchTo 等结构化数据透传 (R1 评审 B10)
            data: outcome.data,
          });
        } catch (err: any) {
          this.sendError(res, 500, err?.message || "Chat failed");
        }
        return;
      }

      // 11b. 显式取消生成 (四期 §4.1: 客户端断开 ≠ 销毁, 取消是显式动作)
      if (pathname === "/api/chat/cancel" && method === "POST") {
        const body = await this.readJsonBody(req);
        const { agentId, sessionId } = body;
        if (!agentId) {
          this.sendError(res, 400, "agentId is required");
          return;
        }
        // drain 闸在 body 读取后二次校验 (R3 评审 M-2: 消除读取窗口竞态)
        if (isDraining()) {
          this.sendError(res, 503, "gateway 正在重启 (draining), 暂不接受取消请求");
          return;
        }
        // 取消 = 清队列 (内存 + 持久化, R3 评审 B6 统一 helper)
        const { clearQueuedForSession } = await import("../gateway/lifecycle.ts");
        clearQueuedForSession(agentId, sessionId || playgroundSession(agentId));
        const aborted = await AgentManager.getInstance().abortSession(
          agentId,
          sessionId || playgroundSession(agentId),
        );
        this.sendJson(res, { success: true, aborted });
        return;
      }

      // 11c. Gateway 事件流 (四期 §6.1): EventBus → SSE, 前端列表页订阅做
      // 静默刷新; 心跳保活, 断开即清理订阅 (browser 重连 fallback 轮询)
      if (pathname === "/api/gateway/events" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`data: ${JSON.stringify({ type: "hello", uptime: Math.floor(process.uptime()) })}\n\n`);
        this.eventStreams.add(res);
        const unsubscribe = EventBus.getInstance().subscribe((e) => {
          try {
            res.write(`data: ${JSON.stringify(e)}\n\n`);
          } catch {
            // 流已断: 靠 close 清理
          }
        });
        const heartbeat = setInterval(() => {
          try {
            res.write(`: ping\n\n`);
          } catch {}
        }, 25_000);
        res.on("close", () => {
          clearInterval(heartbeat);
          unsubscribe();
          this.eventStreams.delete(res);
        });
        return;
      }

      // 12. Reset Session API (复用统一 /reset 的 interrupt-then-dispatch 语义:
      // R1 评审 B11——busy 时先 abort 再 reset, 与 IM/TUI 同名操作一致)
      if (pathname === "/api/chat/reset" && method === "POST") {
        const body = await this.readJsonBody(req);
        const { agentId, sessionId } = body;
        const targetAgentId = agentId || "agent-default";
        const effectiveSessionId = sessionId || playgroundSession(targetAgentId);
        // drain 闸 body 后二次校验 (R3 评审 M-2)
        if (isDraining()) {
          this.sendError(res, 503, "gateway 正在重启 (draining), 暂不接受重置请求");
          return;
        }
        // 复用统一 /reset 语义: 先 abort 再 reset + 清队列 (R3 评审 B6)
        const { clearQueuedForSession } = await import("../gateway/lifecycle.ts");
        clearQueuedForSession(targetAgentId, effectiveSessionId);
        await AgentManager.getInstance().abortSession(targetAgentId, effectiveSessionId);
        await AgentManager.getInstance().resetSession(targetAgentId, effectiveSessionId);
        this.sendJson(res, { success: true });
        return;
      }

      this.sendError(res, 404, "Not Found");
    } catch (err: any) {
      logger.error("WebServer", "Request error:", err);
      this.sendError(res, 500, err?.message || "Internal Server Error");
    }
  }

  /** 定时任务表单校验 (ScheduleBuilder 五模式 → 三类型 + 自定义 cron 逃生门) */
  private validateTaskInput(body: any): string | null {
    if (!body.agentId || !this.store.getAgent(body.agentId)) return "agentId 不存在";
    if (!body.name || typeof body.name !== "string") return "name 必填";
    if (!body.prompt || typeof body.prompt !== "string") return "prompt 必填";
    const type = body.scheduleType;
    if (type === "once") {
      if (!body.runAt || Number(body.runAt) < Date.now() - 60_000) return "once 任务的触发时间必须在未来";
      return null;
    }
    if (type === "every") {
      const s = Number(body.intervalSeconds);
      if (!Number.isFinite(s) || s < MIN_INTERVAL_SECONDS) return `interval 最小 ${MIN_INTERVAL_SECONDS}s (防高频烧 token)`;
      return null;
    }
    if (type === "cron") {
      const err = validateCronExpr(String(body.cronExpr ?? ""));
      return err ?? null;
    }
    return "scheduleType 必须是 once / every / cron";
  }

  /** 统一处理 DELETE ?id=... 的样板 (异步删除: 响应等待回收完成, 防幽灵行) */
  private handleDeleteAsync(url: URL, res: ServerResponse, del: (id: string) => Promise<void>): Promise<boolean> {
    return (async () => {
      const id = url.searchParams.get("id");
      if (!id) {
        this.sendError(res, 400, "id is required");
        return true;
      }
      await del(id);
      this.sendJson(res, { success: true });
      return true;
    })();
  }

  /** 统一处理 DELETE ?id=... 的样板; 返回是否已响应 */
  private handleDelete(url: URL, res: ServerResponse, del: (id: string) => void): boolean {
    const id = url.searchParams.get("id");
    if (!id) {
      this.sendError(res, 400, "id is required");
      return true;
    }
    del(id);
    this.sendJson(res, { success: true });
    return true;
  }

  private sendJson(res: ServerResponse, data: unknown, status = 200): void {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  }

  private sendError(res: ServerResponse, code: number, message: string): void {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: message }));
  }

  private readBody(req: IncomingMessage): Promise<string> {
    const MAX_BODY = 1 << 20; // 1MB: 请求体上限, webhook 公网开放后是内存 DoS 面
    return new Promise((resolve, reject) => {
      let data = "";
      req.on("data", (chunk) => {
        data += chunk;
        if (data.length > MAX_BODY) {
          req.destroy();
          reject(new Error("Payload too large"));
        }
      });
      req.on("end", () => resolve(data));
      req.on("error", reject);
    });
  }

  private async readJsonBody(req: IncomingMessage): Promise<any> {
    const data = await this.readBody(req);
    if (!data) return {};
    try {
      return JSON.parse(data);
    } catch {
      throw new Error("Invalid JSON body");
    }
  }
}
