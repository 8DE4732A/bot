# Bot Workbench 预览版

![进行中的模拟会话](workbench.png)

## 会话首页

Mac 窗口直接进入会话。左边按 Agent 分组，可搜索会话标识、渠道或 Agent，点「新建会话」选择 Agent。右边显示历史、实时回复和工具执行过程。窄窗口点左上角「会话列表」展开导航。

左下角「设置」进入完整控制台。点「返回会话」回到原会话，打开设置不重建聊天连接。选择和草稿仅在当前 WebView 的 sessionStorage 中按工作目录、Agent 和会话隔离，发送确认后清除对应草稿。关闭窗口隐藏时可保留，完全退出后不保证恢复。浏览器默认仍打开管理概览。桌面入口为 `/?desktop=1#/chat`。

[新建会话](workbench-new.png) · [控制台与返回入口](workbench-settings.png) · [窄窗口](workbench-narrow.png)

升级时，若旧 Gateway 仍在运行，它会继续提供旧界面。请先等待任务结束，确认工作目录后通过旧版菜单停止对应后台，退出旧版，再用新版打开原工作目录。系统托管服务请通过原服务管理方式升级。无需复制或重置 .bot。

## 试用

1. 从分支的 Desktop preview Actions 运行下载对应架构的 artifact。Apple Silicon 选 aarch64，Intel 选 x86_64。解压后使用 DMG 或 Bot.app.zip。预览包未经 Apple 公证，受管理的 Mac 可能禁止打开。请保留系统安全策略。
2. 选择可信的项目工作目录，原有数据位于该目录下的 `.bot`。选择 `.bot` 本身会取父目录。新目录需在启动前确认。切换目录不会复制、清空或自动停止旧目录的服务。勿同时启动两份包含相同 IM 凭据的副本。
3. 仅连接监听 127.0.0.1 的实例，检查控制套接字返回的目录、PID 文件、端口。旧网关不会自动替换，使用本分支的网关才能看到完整工作台。若 PID 或套接字残留，请先在相同目录运行 `bot gateway status` 检查。菜单栏「停止当前后台」会展示目录和 PID 并要求确认，使用原连接请求排空。系统托管的服务仍由 launchd 管理。
4. 关窗隐藏，菜单栏可重新连接或退出工作台并保留后台。模型、沙盒、IM 和定时任务都由 Gateway 运行。概览、对话渠道及定时任务保留在原控制台。需关闭所有进程时，先停止后台，再退出工作台。
5. 在会话工作台按 Agent 新建本地会话，首次提交后持久化。也可从会话浏览全文搜索，选中记录后继续。调度记录只读。断线重新 attach 后回放本轮，历史以 REST 快照为准，未确认输入不会自动重发。长轮次的环形缓存可能截断，等待结束后同步。终端与原有单二进制、VPS 用法保持不变，Web 入口为 `/#/chat`。

## 会话边界

- 本地会话使用随机 UUID。桌面提交默认不向 IM 发送，工具仍在原 Agent 的授权范围内运行。共用会话也共用上下文，后续 IM 回答可能引用之前的内容。私密内容请另开本地会话。请勿把凭据贴到提示词中。工作台发起的常规轮次创建定时任务默认关闭通知。
- 「直接发送至原 IM」确认后仅投递当前输入的文本，不执行模型，不解析媒体标记，不自动重试。网关重新验证已 attach 的会话、真实渠道行、内部映射、Agent 和渠道绑定，不用备用渠道。平台仍可限制主动发送。旧群共享记录仍指向原群，发送前请核对目标。
- 旧直聊及群共享历史不搬迁、不复制到新成员。后续群入站按渠道实例、peer 和真实发送者创建独立会话，缺少发送者时拒绝。Telegram 另按 message_thread_id 隔离并带回文本回复，其他渠道没有独立话题保证。新群会话不开放工作台主动投递，话题定时通知关闭以避免发到主群。
- SQLite v8 给 Gateway 队列加来源列，旧记录标为 gateway。v9 保存新桌面排队时选中的 conversation ID，出队时若映射已变则丢弃该项。旧队列记录保留原行为。升级前建议按既有方式备份数据。WS 队列持久化，IM 的被动回复上下文和附件只在进程内排队。二者共用会话锁和取消入口，不保证跨入口严格 FIFO。旧历史没有逐轮来源，新增常规轮次在审计中记录 chat.origin，不复制正文。
- 首版不发布 Windows 包，不提供无沙盒运行、跨机器网关管理、额外 IM 或通用工具审批。不要对公网开放管理 API。

## 开发

在项目根目录执行 `bun install --frozen-lockfile`、`bun run typecheck`、`bun test`、`bun run build:binary`。macOS 构建需 Rust、Xcode 工具与 Bun 1.4.3。在本机架构执行以下命令。

```sh
mkdir -p desktop/binaries
cp bin/bot "desktop/binaries/bot-$(rustc -vV | awk '/^host:/ {print $2}')"
cd desktop
bunx @tauri-apps/cli@2.9.6 icon assets/icon.svg
bunx @tauri-apps/cli@2.9.6 build --ci --bundles app
bash package-macos.sh
```

预览包只使用 ad-hoc 签名，不含 Developer ID，未经 Apple 公证。脚本先签 Gateway，再签整个应用。从只读挂载的 DMG 复制应用，并解压 ZIP，分别检查两份副本的签名、架构和内容一致性。CI 在独立临时目录启动两份副本并验证桌面退出后后台仍响应。未模拟 Safari 下载隔离或 Gatekeeper 的最终决定。

解开 Actions 外层压缩包，在包含 SHA256SUMS 的目录执行 `shasum -a 256 -c SHA256SUMS`。将应用复制到「应用程序」后执行 `codesign --verify --deep --strict --verbose=2 "/Applications/Bot Workbench.app"`。如果仍提示损坏或验证失败，停止运行并检查来源。仅在确认来源可信、完整性验证通过且系统提示无法验证开发者时，参阅 [Apple 的单个应用打开说明](https://support.apple.com/zh-cn/102445)。无需改变全局安全策略。

浏览器回归可在构建后运行 `node scripts/workbench-browser.mjs`，需要 Chrome 或通过 CHROME_PATH 指定 Chromium。脚本在临时目录启动本地 Gateway，模型、历史和 IM 渠道使用模拟数据。

## 桌面对话与附件

会话行显示 Agent、来源和活动日期。本地标题从可用历史的首条用户消息或附件名提取，不调用模型。点输入区的 ＋ 多选文件，或拖放、粘贴截图。按 ⌘ / Ctrl + Enter 发送，也可只发附件。支持 PNG、JPEG、GIF、WebP、PDF 及 UTF-8 文本（如 TXT、Markdown、CSV、JSON），最多 4 个，每个 8 MiB。Finder 复制仅在 WebView 提供 File 对象时生效，未出现卡片请用文件选择器。应用不会根据粘贴的路径或 URL 读取文件。

文件先用管理令牌上传到当前 Gateway。会话草稿在当前标签页保存引用，二进制留在 SQLite 的独立 desk_files 表。上传期间请等卡片出现再切换。删除未发卡片时请求清理。未提交或未完成的文件 24 小时后、已完成的文件 30 天后在下次访问附件时回收，持久队列里的待执行批次保留。总容量 512 MiB，最多 16384 条，每个会话最多暂存 16 个未提交文件。过期后历史仍保留名称，预览可能不可用。删除附件缓存不会删除模型历史或备份。

点击提交才会交给 Agent。视觉模型沿用图片适配流程，能力未知时给路径，明确不支持时拒绝。普通文件由工具按路径读取，不保证解析任意格式。执行期间在对应 Agent 工作区创建随机临时副本，结束时清理。异常退出可能留下副本。路由校验隔离附件引用；同一 Agent 的各会话共享工作区，不能视为独立安全域。敏感资料请用独立 Agent 和工作区。附件不能直接投递到 IM，后续 IM 对话仍可能引用共享历史。

[附件示例](workbench-attachments.png) · [本地群聊设计（后续）](LOCAL-GROUP-CHAT.md)


## 正式版

在 [GitHub Releases](https://github.com/8DE4732A/bot/releases) 选择 Apple Silicon 的 Bot-arm64.dmg 或 Intel 的 Bot-x86_64.dmg。同架构的 .app.zip 也可直接下载。Release 根目录的 SHA256SUMS 覆盖四个 macOS 文件与四个 CLI 压缩包。将下载文件和清单放在同一目录，执行 `grep '  Bot-arm64.dmg$' SHA256SUMS | shasum -a 256 -c -`（Intel 请替换文件名）。应用仅 ad-hoc 签名，未经 Apple 公证。请勿全局关闭 Gatekeeper。

维护者推送新的稳定版 vX.Y.Z 标签会按其提交构建并校验，在草稿中核对所有资产摘要后发布。工作分支执行同样的构建和组装，跳过发布。PR #1 的一次性标签工作流仅匹配指定旧主干及双亲合并提交，后续发版仍用手动推送新标签。
