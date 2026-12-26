# 架构与实现细节

> 详细实现文档。日常开窗不需要全读，改到对应模块时参考；入口见 `AGENTS.md`，查表见 `docs/reference.md`。

## 仓库与部署

- **前端仓库**：github.com/heyeovo/ob-dashboard2
- **OB后端仓库**：github.com/heyeovo/Ombre-Brain
- **部署**：前端与 Haven 均部署在 VPS，由 Coolify 管理

VPS production 使用仓库根目录 `Dockerfile` 多阶段构建，容器内以固定 UID/GID `10001:10001` 的非 root `cc` 用户运行 `npm run start`。运行镜像包含 `curl`，供 Coolify 对公开 `/api/health` 执行容器内 HTTP healthcheck。`/workspace/dashboard`、`/workspace/haven` 和 `/home/cc/.claude` 作为 Coolify bind mount 目标。

## cc 文件工具安全边界

cc 文件工具在 VPS production（`NODE_ENV=production`）只允许 `/workspace/dashboard` 与 `/workspace/haven` 两个根；Persona 未配置读目录时默认 `/workspace/dashboard`，写目录仍为空即全拒。`Read/Grep/Glob/Write/Edit/NotebookEdit` 对已存在目标校验 `realpath`，新目标校验最近已存在父目录的 `realpath`，因此 workspace 内文件/目录 symlink 不能逃到根外；Bash 默认放行，只有危险清单弹卡（见 `docs/reference.md`「工作模式放行规则」）。本机 `npm run dev` 保留 Windows 绝对路径、按 `process.cwd()` 解析相对路径及空读目录回退本机仓库根的现有方式。

Claude Code 子进程环境从空对象按明确 allowlist 构造，不继承 Dashboard/Haven/数据库/部署平台或其他模型 secret。Linux production 只传运行所需的基础系统变量、`CLAUDE_CONFIG_DIR` 与固定 SDK client 标识；Windows 本机开发另保留系统、用户配置和临时目录等标准路径变量。API 模式只额外传当次选定的 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN` 与主模型 family 映射，未从 Haven 取得覆盖时仍可逐键回退本机 `.env.local`；subscription/OAuth 模式不传任何 `ANTHROPIC_*`，继续使用 Claude 配置目录中的登录状态。

## 认证流程

Dashboard 自身公网入口由根 `proxy.ts` 统一保护。`/login` 只通过 POST body 提交口令；成功后签发 HMAC-SHA256 签名、7 天过期的 `ob2_session` cookie，production 设置 `HttpOnly + Secure + SameSite=Strict + Path=/`。production 缺少或弱化 `DASHBOARD_LOGIN_SECRET` / `DASHBOARD_SESSION_SECRET` 任一项时，私人页面和 API 都返回 503，不默认开放；旧 `?k=` 与明文 `ob2_lan` cookie 不再接受。未配置鉴权变量的本机 `npm run dev` 继续直开，非 production 可用旧 `OB2_LAN_SECRET` 作为兼容登录口令并派生仅开发用签名 key。

登录失败按客户端做指数退避，并有单实例全局失败上限；这部分只属于允许重启丢失的运行态，不作为持久用户数据。登录成功、失败和退出均返回相对 `Location`，避免 Coolify/Traefik 反向代理下把容器内 `localhost:3000` 泄露为浏览器跳转目标。退出入口位于设置页，POST `/api/auth/logout` 清 cookie 与浏览器 cache；轮换 `DASHBOARD_SESSION_SECRET` 会让全部旧 session 失效。公开边界只含登录、`/api/health`、精确 PWA 文件、`/_next/static/*`，以及由自身共享 Bearer token 严格认证的精确 `/api/automation-pro-runner`；其余 Dashboard 页面、cc/批准接口、Gateway/Haven/MCP 代理和私人 API 都校验 session。service worker 只缓存不可变代码资源，不缓存 HTML、API 或私人图片。

Dashboard 到 Haven Brain 的后端认证仍由 `lib/api.ts` 中 `getSessionCookie()` 统一管理，并使用 5 分钟内存缓存避免每次 fetch 重复 POST Haven `/auth/login`；Gateway/cc 持久化调用只由服务端注入 `OMBRE_GATEWAY_TOKEN`，不接受浏览器提供的 Haven 认证头。这与浏览器访问 Dashboard 的 `ob2_session` 是两套隔离凭据。

## 共享组件

### 导航系
| 文件 | 说明 |
|------|------|
| `SideRail.tsx` | 桌面端左侧竖栏（`md:flex`；次级入口含日记、轨迹） |
| `BottomTabBar.tsx` | 手机端底部 5 栏 Tab Bar（主页/记忆库/聊天/工作台/设置，聊天为中间突起） |
| `MemoryViewSwitch.tsx` | 记忆页时间线/记忆格/待处理三格切换 |
| `MobileShell.tsx` | 全站布局容器 |

### 弹窗系
| 文件 | 说明 |
|------|------|
| `DetailPanel.tsx` | 统一弹窗壳：`mode="drawer"` / `mode="modal"` |
| `BucketDetailDrawer.tsx` | 桶详情内容区（噪声标记、moments、关联、年轮、相似记忆、合并预览） |
| `cc/CcWindowSettings.tsx` | CC 本窗口设置弹窗；顶层分为“会话信息 / Context 分析”两个 Tab |
| `cc/CcContextAnalysis.tsx` | Context 分析页；并列展示产品模块预估与用户手动触发的 SDK 官方精确分类/消息明细 |

### UI 原子组件
| 文件 | 说明 |
|------|------|
| `StatusBadge.tsx` | 桶状态标签，导出 `statusLabel()` |
| `DataBadge.tsx` | 数字展示胶囊 |
| `Stat.tsx` | 统计格子 |
| `Card.tsx` | 统一卡片壳（4 variant） |
| `SearchBar.tsx` | 药丸搜索框 |
| `FilterBar.tsx` | 筛选按钮行 + `FilterPill` |
| `KnobRow.tsx` | 评分旋钮滑条 |
| `KnobToggle.tsx` | 评分旋钮开关 |
| `ScoreBar.tsx` | Pipeline 四维评分条 |
| `TimelineDayGroup.tsx` | 时间线按天分组容器 |
| `EntryGrid.tsx` | 记忆格视图网格容器 |
| `HomeToolDrawer.tsx` | 主页工具抽屉 |
| `McpManager.tsx` | MCP 工具管理组件；按服务/工具实时显示下轮 context 预估，工具开关先更新估算、保存失败回滚 |
| `ServiceWorkerRegister.tsx` | PWA service worker 注册 |

> 完整设计规范见 `DESIGN.md`。

## API 路由

大部分 route 是简单透传。以下是有特殊处理逻辑的：

| 路径 | 说明 |
|------|------|
| `search/route.ts` | GET — 透传全部 query params（simulate, include_vector, include_noise, limit 等） |
| `historical-chats/route.ts` | GET — 历史聊天只读代理；只允许窗口目录与单窗口原文分页参数 |
| `edit-bucket/route.ts` | POST — 噪声标记/撤销、字段修改、delete:true 软删除 |
| `breath-debug/route.ts` | GET — 模拟 breath 四维评分 |
| `gateway/[...path]/route.ts` | cc 生态总代理 → OB Gateway |
| `haven/[...path]/route.ts` | 通用 OB 后端代理（Haven Brain `/api/*`） |
| `cc-chat/route.ts` | cc 聊天主入口：SSE 流式执行，幂等预检/重放，写入成功后才完成 |
| `cc-chat-selfhost/route.ts` | 自建聊天入口：无状态链路，服务端读取配置/历史/MCP，直连 SSE |
| `cc-attachments/route.ts` + `[id]/route.ts` | 图片/文件上传、私有读取与分类清除 |
| `cc-turns/route.ts` | 会话轮次 + Haven 窗口状态 |
| `cc-stop/route.ts` | 停止生成（保留已生成部分） |
| `cc-compact/route.ts` | 复用在线空闲 CC 会话发送 `/compact` |
| `cc-context-analysis/route.ts` | 手动读取当前在线、空闲且线路匹配的 Agent SDK Context 精确分析；结果仅在 live session 内缓存，每次模型调用后失效，不参与正常轮次或自动轮询 |
| `cc-personas/route.ts` | 协作者配置 |
| `cc-upstream/route.ts` | 上游模型配置 |
| `cc-mcp/route.ts` | MCP 工具配置 |
| `cc-permission/route.ts` | 写权限批准 |
| `cc-session-settings/route.ts` | 本窗会话配置 |
| `cc-pro-usage/route.ts` | Pro 用量读取；实时成功后覆盖 Haven 全局快照，重部署后回显上次值 |
| `cc-notifications/route.ts` | Bark profile 掩码配置、当前窗口最近状态与测试推送的服务端代理；真实 key 不返回浏览器 |
| `automation-pro-runner/route.ts` | 日回顾/每周轨迹 Claude Pro 单次执行入口 |
| `cc-web-settings/route.ts` | web 工具开关 |
| `cc-workbench/route.ts` | 工作台数据 |
| `cc-polaris-import/route.ts` | Polaris 聊天历史导入 |
| `care/[...path]/route.ts` | 照顾备忘/待办 |
| `persona/route.ts` | 用户画像状态 |
| `daily-chat-memory/route.ts` | 每日聊天记忆 |
| `daily-reviews/route.ts` | 日回顾列表、手动微调与指定日期生成代理 |
| `journeys/route.ts` + `[id]/route.ts` | 关系轨迹目录、详情与认证人工纠错代理 |
| `automations/[...path]/route.ts` | 自动化白名单代理 |
| `auth/login/route.ts` + `auth/logout/route.ts` | 公网登录/退出 |
| `health/route.ts` | 公开存活检查 |

其余 route（buckets、bucket/[id]、add-bucket、journal、to-journal、config、prompts、touch、archive、import-*、trash、scoring-config、hit-stats、recent-searches 等）均为透传代理。

## 页面

| 路径 | 说明 |
|------|------|
| `page.tsx` | 主页面（时间线/记忆格，噪声筛选 + 乐观更新） |
| `memory/page.tsx` | 记忆库页（时间线/记忆格/待处理三格切换） |
| `cc/page.tsx` | 聊天主页（cc/selfhost 可切换，Vercel 强制 selfhost；SSE/严格保存、引擎/Provider/模型/上下文展示、附件、转发、历史聊天） |
| `workbench/page.tsx` | 工作台（批准执行 + 四格面板） |
| `settings/page.tsx` | 设置聚合页 |
| `login/page.tsx` | 登录页 |
| `settings/upstream/page.tsx` | 上游模型配置 |
| `settings/memory-processing/page.tsx` | 记忆处理设置 |
| `settings/models/page.tsx` | 召回/自动记忆/日回顾模型设置 |
| `settings/recall/page.tsx` | 召回设置 |
| `settings/automation/page.tsx` | 自动化与状态 |
| `settings/notifications/page.tsx` | Bark server、device key、正文加密、deep link、分段间隔、每轮上限、测试推送与最近状态 |
| `persona/page.tsx` | 用户画像 |
| `impressions/page.tsx` | 日回顾月历 |
| `care/page.tsx` | 照顾备忘 + 待办 |
| `breath-sim/page.tsx` | 5 Tab Pipeline 模拟 |
| `graph/page.tsx` | 关系图谱 |
| `journal/page.tsx` | 日记页 |
| `journey/page.tsx` | 关系轨迹页 |
| `import/page.tsx` | 导入工作台 |
| `trash/page.tsx` | 回收站 |
| `prompts/page.tsx` | 产品 Prompt 配置 |
| `cc/import/page.tsx` | cc 会话导入 |
| `tools/mcp/page.tsx` | MCP 工具管理页 |

## `app/lib/`

`havenConfig.ts`：Haven/Gateway 服务端运行时配置、URL 校验/拼接、production loopback 拒绝和错误 secret 擦除。`api.ts`：`getSessionCookie()`（带 5min 缓存）、`clearSessionCookie()`、`getBuckets()`, `getBucket(id)`, `searchBuckets(q, includeArchived)`。

cc 生态客户端库：`ccMcp*`、`ccModes.ts`、`ccChannel.ts`、`ccSession.ts`、`ccEnv.ts`、`ccDirs.ts`、`haven*`（Personas/Upstream/Turns/Attachments/Recall/Permissions）、`attachments/*`（PDF/DOCX/CSV/纯文本解析）、`cc/runTurn.ts`、`cc/ccOptions.ts`、`cc/ccHistory.ts`、`cc/processCollector.ts`、`cc/sseEvents.ts`、`cc/turnState.ts`、`selfhost/mcp.ts`、`polarisExport.ts`、`format.ts`、`ccDiff.ts`。

## 噪声系统

噪声 = `resolved=true AND importance=1`。标记时保存 `importance_before_noise`；撤销时自动恢复。`search()` 默认排除，`include_noise=true` 可包含。

## 回收站

软删除：文件移到 `buckets/trash/`，保留 `original_type` + `trashed_at`。

## 相似记忆与合并

1. BucketDetailDrawer 打开时自动查询 top 5 相似桶
2. 点击「合并预览」→ POST merge-preview → LLM 生成合并结果 + 费用估算
3. 弹窗三栏对比（A 源 / B 目标 / 合并结果）
4. 确认 → POST merge-commit → 更新 B 内容+元数据，删除 A

## 桶详情可观测性

`BucketDetailDrawer` 打开普通桶时通过 `/api/moments?bucket_id=...` 读取派生 moments、桶内 moment 边和带目标桶名称的跨桶边，并从桶 metadata 单独展示年轮。跨桶目标链接到 `/memory?bucket=...` 自动打开对应桶。

## 乐观更新

主页对 touch、archive、noise 标记等操作使用乐观更新，先改 UI 再等后端确认。

## 会话 Cookie 缓存

`getSessionCookie()` 5min 内存缓存。避免每次 API 请求重复 POST `/auth/login`。

## Prompt 配置

Prompt 页面以 Haven `/api/prompts` 为唯一事实源，不使用 `sessionStorage` 或浏览器持久化。每项携带 `source/customized/revision/updated_at`，以及只读的 `runtime_layers/model_hard_constraints/server_validations`；页面把可编辑产品层、运行时自动叠加、实际模型固定约束和模型返回后程序校验分区展示，后三区不能编辑。保存和恢复默认都带 expected revision，冲突时要求刷新，不静默覆盖。只有自动打标和记忆合并提供草稿试跑，日回顾和 weekly journey 不创建测试记录或候选。自动打标的模型运行参数来自「记忆处理」页面现有 dehydration 配置，不在 Prompt 页面重复维护。

## cc 聊天架构

“本窗口设置”顶层分为“会话信息 / Context 分析”两个 Tab。会话信息继续显示 Prompt cache 的 1 小时系统缓存与 5 分钟会话缓存倒计时；Context 分析把提示词、换窗资料、MCP、Web、本窗对话及“未归因差额”的产品估算与 SDK 官方精确数据分开显示。官方分析只允许用户在当前原生 lane 在线且空闲时手动读取，明确提示可能产生额外 Pro/API 请求；结果仅缓存于当前 live session，每次模型调用完成后失效，不自动轮询。官方页展示 SDK categories、前缀聚合与 message breakdown，但 MCP 服务/工具级占比仍只在 MCP 配置页展示。

“主动唤醒”Tab 的窗口级 Bark 开关写入 Haven `agent_wake_schedules`，profile 级 Bark 地址、密钥、AES 加密和分段策略统一在“设置 → 通知”维护。可见 agent wake 的 `conversation_turns` 与 notification outbox 在 Haven 同一事务提交；Dashboard 不执行通知发送。通知 body 复用已持久的版本化 `display_segments`，首段 active、后续 passive，默认 1 秒和最多 8 条。`/cc?session_id=...` 会直接恢复对应窗口，供 Bark deep link 使用。

CC 首次启动窗口时把最终 `personaAppend` 作为不可覆盖的冻结前缀写入 Haven `conversation_sessions`；后续轮次、Dashboard 重部署与换设备均读取同一正文，进程内 Map 只作热路径缓存。这样部署本身不会改变 1 小时系统 Prompt Cache 的前缀；上游 TTL、模型或工具集合变化仍可导致正常重写。

MCP `tools/list` 同步时持久化每个工具的名称、说明和 `inputSchema`。工具页按实际会送给模型的 tool definition 形状预估每个工具和服务的 token，并以全部已启用 MCP token 为占比分母；服务/工具开关会立即刷新“下轮预估”，实际 CC query 在下一句话重载。旧目录没有 schema 时页面提示先刷新工具清单。

协作者的基础提示词可独立编辑；其余长期提示词按模块保存到 Haven，每条包含名称、正文、排序位置和"新窗口默认开启"状态。旧的单一 `prompt` 会无损显示为一个默认开启模块，保存后迁入新结构。协作者设置页负责新增、编辑、排序、删除和全局默认，聊天输入框「＋ → 提示词模块」只保存当前窗口的启停覆盖。窗口覆盖缺省时跟随协作者默认。

新对话与换窗共用折叠选择弹窗，分为日回顾、全量钉选桶、最近记忆、feel、journal 和旧窗口聊天原文；每组可逐项勾选并有独立的全选/全不选。只有钉选桶默认全选，其余默认全不选；日回顾默认展示最近 5 天、可调 0–366 天，最近记忆、feel、未锁定且有正文的 journal、旧聊天候选数量均可输入任意非负整数，不设 50 轮上限，旧聊天由 Dashboard 经 Haven 500 条一页完整分页后展示。弹窗显示每组及总计的字数与统一预估 token；handoff 预算为 100,000 预估 token，超出时明确警告，逐项选择的非聊天资料优先保留，聊天从最新轮次向前装入，最终恢复时间正序。确认后把裁剪完成的统一正文和统计作为窗口固定快照首次写入 Haven `conversation_sessions`，后续不得覆盖；CC 每条原生线路启动时与无状态 selfhost 每轮都读取同一份快照，因此切引擎、重启或换设备不会丢失或重新筛选。

订阅、API 中转站和 selfhost 共用同一份协作者基础提示词；默认值是原 cc 闲聊模式提示词。cc 工作模式仍保留 Claude Code preset，再追加同一份协作者配置。最终都按"协作者基础 system + 定位 + 当前有效提示词模块 + 固定窗口 handoff + 运行时信息 + 动态召回"组装，每个提示词模块以 `【模块名称】` 开头。新窗口不再初始化独立日回顾快照；日回顾若被选择就属于统一 handoff，无 handoff 的历史窗口才兼容旧独立日回顾，二者不同时注入。selfhost 与 cc 都在每轮读取最新协作者配置；cc 对完整 request prefix 计算启动指纹，协作者提示词或模型可见 MCP instructions / 工具名称 / 说明 / schema 变化时回收空闲 SDK query，并用原 Claude session resume。handoff 内容本身在窗口内固定。每轮隐藏运行时信息直接提供北京时间和中文星期；工作模式（含后台 wake）再追加一行工作状态：上一轮结束时的上下文用量，订阅线路另附进程内最近一次读到的 Pro 5 小时 / 每周额度、重置时间与读取时长，读不到写“读不到”，闲聊模式不注入。工作模式订阅轮次结束后顺手刷新进程内额度缓存。

### cc-chat/route.ts

cc SSE 流式入口，内部拆 `runTurn` / `ccOptions` / `ccHistory` + `processCollector` + 一轮状态机。要求 `request_id + expected_last_round_id + persona_id`；执行前查询 Haven 幂等记录，命中则重放，模型生成后以严格 compare-and-append 写入，Haven 成功后才发送 `done`。

CC Pro (`subscription`) 与每个 CC API provider (`api:<provider_id>`) 分别从 Haven `cc_lanes` 恢复自己的 Claude 原生 session 和 `seen_round_id`，切换线路时回收空闲 query。订阅模型 ID 原样交给 Claude Code，不改写成动态别名；只有 API provider 的 Opus 4.6 模型继续使用内部映射。浏览器断连后子进程会被回收。

### CC 中转站之间接续

同窗口选择另一条 API 线路后，首次发言按 `cc_lanes` 的最大有效 `seen_round_id` 选取上一次实际使用的 CC 线路。仅当源和目标都是不同的 API 线路时派生新会话。切换选择本身不推进进度。按源线路的保存点截去可识别的未保存尾部，复制当前有效的原生消息链，重建会话 ID、消息 UUID 和父子关系。工具调用和结果保留配对 ID，既有图片、附件正文和召回保留在各自原消息中。移除上游签名相关的思考块和过期系统提醒。凭据、模型、工具权限由目标线路决定。已有文本衔接块不逆向解析。

滚动窗口沿用当前有效消息，revision 变更时先按天重建。模型只接收有效内容。目标存档在生成成功后的同步阶段按 `ob2ArchiveUuid` 继承来源，同前缀只追加新增项。旧站独立历史与来源分叉时，用 `ob2ProviderBranchStart` 标记新段起点，旧段仍在磁盘，后续读取只使用当前段。原生会话无法恢复时保留原线路并报错。Haven 严格保存成功后才推进目标游标。

Pro 和跨引擎补齐继续使用 `<上次聊到这里>`，只处理已接续范围之后的增量文本，避免同一段原生历史再次进入当前用户消息。

### 原生存档按天切

滚动窗口把 archive 与当前 revision 分开。`rollingArchive.ts` 按 Haven session ID + lane ID 保存一份只追加 JSONL；首次入档以原生 UUID 标记 `ob2ArchiveUuid`，后续 revision 的 UUID 重编仍保留这个标记。同步重试也以原生 UUID 防止已追加但尚未写回标记的 entry 重复入档。无 UUID 的 SDK 元数据不入档；user／assistant／attachment 缺 UUID 则报错，不生成替代 ID。当前原生 transcript 的元数据保留给 SDK 自身使用。

生成 revision 时以 primary user entry 开始一轮，工具结果与 SDK 续写留在同一轮；按用户消息 timestamp 转窗口时区，再减 `day_start_hour` 得到 chat_day（缺省 Asia/Shanghai、4 点）。跨零点或跨日界线的助手回复不拆。存档 prefix、压缩分界线（system／compact_boundary）及带 isCompactSummary 的 user 摘要不带入 revision，避免 SDK resume 丢弃分界线前的原文；日回顾／不带的整轮移除；较早 raw 日期保留全部 thinking（含 redacted_thinking），清理召回与过期 SDK attachment／system reminder；user 内容和 tool_result.content 中的 image block 原位替换为 text `[图片]`，保留工具链配对、顺序与 `<window_file>` 文件正文。存档最新一天若为 raw，原样保留。Haven 完成时间与原生用户时间的日界线差异可以落在相邻天，不做逐轮补偿。

只有存档整天不存在而该天选择 raw 时，才用 Haven 恢复该天全部正文并标记 `body_restored`；已有存档日期不按 Haven 补轮次。筛选不写回 archive，因此“原文 → 不带 → 原文”仍从存档恢复工具、图片和正文，再应用当次筛选规则。筛选为空时不生成 seed、不 resume，清除当前 revision 的 resume 指针并启动新 Claude 会话，只注入既有背景 Context；新会话产生的轮次照常入档，以后改回 raw 时可和旧日期一起恢复。

冷启动先初始化／读取 archive，再选择同 revision 的持久 seed 直接 resume，或从 archive 生成新 revision。固定 → 滚动首次切换通过 SDK 官方导入原生 transcript 作为 archive 初值；存量滚动窗口无 archive 时用当前 RollingSeedStore 初始化，持久副本缺失才导入现有原生 transcript。模型表面格式变化也从 archive 生成滚动 seed，禁止回退到 Haven 正文；固定窗口原有 rebase 行为不变。迁移初始化只读取固定原始 transcript 或旧 RollingSeedStore，不写回标记、来源文件字节不变；同步去重依赖原生 UUID，成功轮次仍给当前 transcript 写回存档标记。全新无历史窗口可初始化空 archive。

所有原生来源丢失时明确报错，用户在上下文检查页二次确认后，`cc-rolling-recovery` 在窗口协调锁内把全量 Haven 正文作为新 archive 初值，再生成当前 raw 日期 seed；旧日期以后仍可改回 raw。先持久化 seed，再以旧 CC session ID 与 state version CAS 切换 Haven lane 与本地 resume；CAS 失败不激活新 resume。只读检查页同时展示本 revision 已保存的重建处理与按当前配置的预览，不导入来源、不生成 seed、不写配置。每日处理凭据仍以 Haven 轮次 `raw_json.rolling_seed.days` 为唯一事实源；按 profile/session + contextRevision + newSessionId 精确查询，不受最近轮数限制。上下文拼接页经轻量 `cc-rolling-state` 读取凭据，新增日期按完整显示；凭据缺失时隐藏状态并按规则估算。当前估算按已保存 treatment 和计数扣除召回、图片；旧诊断的 thinkingPrunedBlockCount 仍读取，按天裁剪的新计数恒为 0，中转站切换单独记录兼容性过滤，imagePrunedBlockCount 可选以兼容旧数据。保存后估算使用草稿与新规则；显式保存需重拼但配置相同时，以一次性 rebuild_revision 请求在 Haven CAS 下推进 revision，不持久化该请求标记。同 revision 冷恢复仍直接 resume 原 seed。

### cc-chat-selfhost/route.ts

无状态聊天链路：浏览器只提交 `session_id`、`request_id`、`expected_last_round_id`、`persona_id` 和当前正文；服务端从 Haven 读取一切配置。`lib/selfhost/` 负责 Persona → recall、保守上下文预算、Anthropic-compatible `/v1/messages` 请求与 SSE 解析，以及远程 MCP 工具循环：只连接已启用的 HTTP/SSE server，一轮最多 8 次工具调用。预检阶段 GET 连接异常短暂重试一次；HTTP 错误、写入和主动取消不重试。

### 前端消费

`useCcChat.ts` + `ccSseConsumer.ts` 统一消费两种引擎的 `start / recall / context / init / thinking / delta / usage / done / error`。`local_engine_preference` 与窗口固定 `handoff_snapshot` 存 Haven，Vercel 只在运行时强制 `effective_engine=selfhost`。CC Pro、CC API 和 selfhost 各自保留供应商/模型选择，空闲时可在同一窗口人工往返。

Pro 订阅线路收到 SDK `rate_limit_event: rejected` 或额度耗尽时，按可保存的中断终态处理：用户原话与已有半截回复原子写入 Haven，`raw_json.interrupted_reason=pro_limit`。普通 provider、断流和其他上游错误不保存，但 SDK 非成功 `result` 会原样保留已生成正文和工具过程。CC thinking 开启时，对 Opus/Sonnet 4.6+ 及 5 代全家（Fable / Mythos / Haiku 5+）显式使用 `adaptive + summarized`（`thinkingConfigForModel`，新模型名要进这个正则，否则落到“未知模型”不传 thinking）；关闭时显式 `disabled`。中途切换 thinking 会保留线路原生 session、回收空闲 query。

Pro 额度属于当前 profile 的订阅账号，不属于单个窗口。任一在线 Pro 窗口成功读取 SDK 实验性额度后覆盖 Haven 单条全局快照；其他窗口和 Dashboard 重部署后显示同一份快照并标注上次读取时间，下一次实时读取再覆盖旧值。

selfhost thinking：中转站若把 `<thinking>` / `<think>` 放进 `text_delta`，流式解析器会跨 chunk 剔除该区段。

### 附件

图片：JPEG/PNG/WebP，原图上限 25MB，每轮最多 4 张，浏览器缩到 2000px + WebP，上传硬上限 2MB。Haven 保存压缩文件和元数据。cc 组装 Agent SDK image block，selfhost 组装 base64 block 并只重放最近 2 个图片轮次。图片不进入 handoff 或跨引擎补齐。

文件：PDF/DOCX/MD/TXT/CSV，单个原文件上限 4MB。解析正文作为带边界的用户资料文本发送，不进入长期记忆或召回。每轮图片与文件合计最多 4 个。

### 消息转发

普通窗口与历史聊天支持选择可见正文作为转发块放入输入框；桌面端右上角"选择"，手机端长按消息进入。转发原文以边界标签随 user text 保存，消息行解析成紧凑转发卡片。

## Coolify 发布

- VPS Dashboard 的 Coolify Application 来源为 Public GitHub `heyeovo/ob-dashboard2`、分支 `main`，已开启自动部署
- 发布：push `main` 后由 Coolify 自动部署；完成后检查 commit、healthcheck 和关键功能，未触发或失败时再从 `Actions → Redeploy`
- 回滚：`Git Source → Commit SHA` 填入上一 SHA，保存后 `Redeploy`

## 待办

统一维护在 `TECH_DEBT.md`。


## GPT 文字 runner

GPT 使用独立的 `gptSubscription/runner.ts`，复用 Haven 的上下文读取、`recordTurnStrict` compare-and-append 和 `cc/turnBroadcast` 订阅缓冲。MCP 复用 Dashboard 的客户端与权限通道，授权的工具调用与结果通过 Responses 续接当前轮次。共享广播增加可选 engine 标记，旧 CC 值缺省不变；旧引擎的接回与已存请求重放显式拒绝 GPT 来源，通用会话丢弃的 abort 仍能转发到 GPT 生成。具体路由/事件及恢复契约唯一维护在 reference「GPT 订阅聊天（文字）」。

预检先按 request_id 查已保存轮次，校验 GPT 来源、窗口、协作者与规范请求摘要，再读窗口、人设和完整历史，检查 last_round_id 和删除状态。服务端先 CAS 保存本窗口 GPT 选择及日回顾/handoff 首次快照，再加载滚动上下文；两项准备成功并确认未取消后，才向 Haven 原子登记请求并交给生成任务。登记保存请求摘要、状态及无正文的发送前审计记录，正文仍唯一保存于现有 conversation_turns；已登记标识无论超时或重启都不能自动再次调用模型。实际 Gateway 状态表与登记机制以 Haven reference 为准。

固定窗口复用 composeWindowPersonaAppend 的 handoff/日回顾及 session 静态背景；滚动窗口复用 loadRollingWindowAppend 的 raw/review/omit 日期、revision 冻结钉选桶、所选日记及其他既有长期层，通过 includeRooms:false 关闭房间读取和注入（旧调用缺省仍开启）。当前召回使用已有排除集合和冻结钉选 ID，历史召回从 raw_json.recall.additional_context 重放。当前召回作为独立 developer 消息放在全部历史之后、当前 user 消息之前，恢复历史时保留其原轮次位置。当前文字追加北京时间，历史正文、GPT 工具记录和附件的投影规则见 [reference「GPT 订阅聊天」](reference.md#gpt-订阅聊天)。人设、固定事实与模块开关沿用 Haven。

GPT-6.2 起，Responses API 将顶层 `instructions` 排在 `input` 之后，每次都按未缓存输入处理（[官方缓存说明](https://developers.openai.com/api/docs/guides/prompt-caching)）。前台和主动唤醒共用 `buildGptContext`，把 `composeWindowPersonaAppend` 的结果放在历史之前，作为第一条 `developer` 消息。图片、工具可用性或唤醒要求等当轮说明留在顶层。工具续接直接在原输入末尾追加调用和结果。首条背景参与输入估算和 2000 条消息限制，审计来源轮次为 null，不计入聊天历史轮数。背景或工具配置变化可能缩短可复用的前缀，实际命中量以返回的 `cached_tokens` 为准。

应用以 UTF-8 bytes / 3 加 5% 余量估算输入（包含当前工具定义），完整保留所选历史并按原顺序追加，不再使用固定 120k 预算或自动裁剪早期轮次。容量仅取当前账号模型目录中有效的 contextWindow，未取得时保持未知；达到已知容量或 Gateway 的 2000 条消息/4 MiB 传输限制时明确提示换窗，不自动压缩或移动历史起点。容量包含输入与输出，界面在 80%/90% 提醒准备/及时换窗。工具步骤的累计 usage 只用于消耗统计；窗口占用单独记录最后一次模型调用的真实输入与输出，缓存 token 不扣除。只收到官方 completed 才记 completed；EOF、取消、额度或认证失败都保存为 cancelled/failed 和实际已收到的正文，usage 缺失为 null。

生成任务与浏览器订阅分离。服务端从预检到最终 Haven 写入均登记 drain work；单轮 9 分钟上限，Haven admission lease 12 分钟，lease 到期只允许新 request_id 进入、从不重新执行原请求。停止仅中断生成，最终 strict commit 用独立超时。raw_json 保存引擎/模型、请求摘要、上下文 revision、召回、应用预算、官方 usage 与响应标识、outcome 和去密后的错误；正文和永久消息 ID 沿用现有历史，所以日回顾和日期正文读取不增加第二套数据源。

保存不明时，进程保留期内可复用原草稿，仅核对/重试保存；丢失草稿后不会假装从服务端恢复未落库正文。GPT 线路保存为窗口偏好后，loadBackgroundTurnInputs 在加载 Claude 后台运行配置前拒绝执行，旧 wake 配置留存但不在 GPT 窗口运行；切回旧线路是否恢复开关由 UI 明示处理，不静默改掉用户旧配置。

### GPT 上下文审计

Haven默认供所有GPT窗口及主动唤醒共用的WS全量传输复用现有prepare/snapshot；body_hash 保持规范模型请求表示，另加带版本的 transport_evidence 记录真正 WS response.create 载荷摘要和匿名连接 ID。两个摘要不可混称。WS 的私有请求事件同样等待数据库确认再发送，原 HTTP 与历史记录兼容；具体字段、连接管理和失效语义唯一维护在 Haven reference「GPT 订阅授权与传输」。前端 runner/transport 不新增上游连接状态。

新请求在原 snapshot 中增加可选 `request_settings`，把实际首段请求的工具定义、推理设置、缓存设置和其余选项分开计算摘要，格式及分组白名单见 Haven reference「GPT 发送前上下文证据」。现有两轮比较同时报告文字前缀与请求设置差异；任一轮缺少设置摘要时明确显示“请求设置未记录，无法比较”，不推断一致。比较结果只定位应用发送的差异，不将设置变化直接认定为缓存未命中的原因。发布须先部署兼容该可选字段的 Haven，再部署 Dashboard；已有审计不回填。此补充不改变模型请求、工具顺序或缓存策略，不额外调用模型。

`context.ts` 在保留原拼接、时间和历史裁剪逻辑的同时，返回指纹所需的分段来源；`audit.ts` 对实际组装结果生成 SHA-256 元数据。runner 在调用传输前通过 Haven `prepare` 持久保存；失败或无法确认时不调用模型。这里的 body_hash 覆盖最终 SDK 请求对象的 model/instructions/input/store/stream 及实际携带的 tools/reasoning 等选项，按对象键排序、数组原序进行 UTF-8 JSON 序列化；它不是原始 HTTP 字节抓包。`gpt_request_fingerprint` 仍只用于原发送参数幂等，不能代替 body_hash。

Haven 在最终 SDK 调用处校验 body_hash，并通过私有管道等待数据库确认后才发 HTTP 请求。准备、开始发送、上游回执和终态分别记录，崩溃或断线缺少回执时不推断送达。Haven 持久化格式、隔离、迁移和删除边界唯一维护在 Haven reference。Dashboard 不把审计信息加入模型 input，也不在 raw_json 重复保存审计副本；保存重试不重新生成指纹或再次请求模型。

`cc-context-audit` 的 GPT 分支在 CC transcript/MCP/背景重建之前分流，只读 Haven 轮次真实 usage 和持久指纹；当前 revision 只标为当前配置。原 `ContextAuditPanel` 内的 GPT 内容支持两轮选择、较早记录分页和首次不同消息位置，比较共同前缀而非整包哈希。旧轮次缺少原运行时间时仍可能成为首个差异，不能用当前时钟补造；新轮次按 reference 的持久时间元数据契约恢复。旧轮次无证据显示“未记录”；记录读取失败显示失败，不当作缺失；真实缓存 0 与字段未知分开。哈希不能证明上游内部路由、分词、缓存保留或必然命中。

### 新对话与换窗的边界

`CcHandoffDialog` 在 `fromSessionId === null` 时分两行选择引擎和模式，默认沿用当前 Claude 或 GPT 窗口的选择。远程环境的本地执行路径仍为自建。切换选项不重新获取背景，不重置勾选和预算。只有从已有窗口发起的换窗才加载旧聊天候选，GPT 换窗只创建 CHAT。

`windowChoices.ts` 按引擎和协作者从最近选择、已加载窗口摘要和可用目录中决定模型。Claude 优先沿用仍有效的线路与选择，其余沿用上游配置。GPT 只使用当前目录内的型号，力度失效时恢复上游默认。没有匹配的历史选择时用目录首项，目录不可用时先保存新窗并打开本窗设置，配置完成前不能发送。已有窗口不会自动换模型。

GPT 新建时用独立请求字段提交所选背景。服务端校验后按新会话 ID 一次保存模式、引擎、模型和固定快照，确认成功后才切换页面。相同请求重试复用目标 ID。Claude 和自建按原路径在首发时带入快照，临时快照绑定目标会话 ID，切窗后不会带入别的会话。

## 独立 GPT 工作运行时

普通聊天的 GPT-6.2+ 背景组装仅用于聊天 runner。工作窗口通过 Codex 的 `developerInstructions` 追加人设与固定背景，保留原生编程指令。开启召回时在本轮用户输入前以独立参考资料注入，默认关闭。

浏览器按窗口登记正在受理的请求。发送使该窗在途的空闲轮询失效，重复点击不会再次派发。切窗后旧请求回执不更新新窗口，返回时按原请求查询。事件游标跟随助手消息，丢失临时消息时从头读取原事件，重复事件按序号去重。

工作窗口按 `engine=gpt_subscription + mode=work` 分流到 useGptWork 与独立工作 API；普通 useGptChat/runner 只接受 chat。Dashboard 服务器 monitor 接续现有 MCP 执行与权限，浏览器轮询只读原请求状态。Gateway 在既有 SQLite 中持久登记窗口、请求、native thread/turn 映射、事件游标和审批 CAS，原生执行历史留在独立 worker 专用卷；最终/中断聊天仍写 Haven 原 conversation_turns。

工作窗口每次新发消息都重新绑定租约和恢复已有原生线程。只读接回进行中任务沿用旧请求。工作工具目录与执行共用独立过滤，不进入闲聊 Room 或唤醒目录。

独立 worker supervisor 与工具使用不同 Linux UID，控制密钥不进入工具环境，native 目录/工作目录按窗口隔离。Gateway 的 WS-only 代理通过现有官方客户端与刷新锁取当前授权；工具只接收随机租约。HTTP fallback、缺失 usage、应复用前缀但零缓存都停止租约；停止会终止窗口 UID 的命令后代。重启仅核对 journal/native thread，不 turn/start；结果未知时锁住窗口，保存重试只写持久层。部署配置和必须执行的容器/真实验收见 Haven worker README，不能用 mock 结果替代。
