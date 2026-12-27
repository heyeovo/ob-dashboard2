# ob-dashboard2 查表资料

> 从原 `CLAUDE.md` 搬来的查表内容（2026-09-27）。不通读：先 Grep 关键词，再按行读。
> 入口和硬规矩在 `AGENTS.md`；详细机制说明在 `docs/architecture.md`。

## 环境变量（.env.local）

production 必须配置以下六项：

| 变量 | 用途 |
|------|------|
| `HAVEN_GATEWAY_URL` | Haven 基础 URL（不带末尾斜杠） |
| `OMBRE_SESSION` | Haven Brain 登录密码 |
| `OMBRE_GATEWAY_TOKEN` | Haven Gateway Bearer token |
| `DASHBOARD_LOGIN_SECRET` | 公网登录口令（>=12 字符） |
| `DASHBOARD_SESSION_SECRET` | session 签名 secret（>=32 字符） |
| `OMBRE_AGENT_WAKE_RUNNER_TOKEN` | Haven 主动唤醒 callback 的独立 Bearer 共享密钥；与 Brain 相同，不返回浏览器 |
| `DEVICE_EVENTS_TOKEN` | 可选，快捷指令写入手机事件的独立 Bearer；未配置时公开写入口返回 503，仅服务端环境变量保存 |
| `DRAIN_TIMEOUT_MS` | 可选，部署排空等待上限，默认 `570000`（570 秒）；必须小于 Coolify Stop grace period，另留最多 20 秒优雅停止和退出余量（当前 grace 600 秒）。容器和本地生产 start 在导入 Next 前设置 `NEXT_MANUAL_SIG_HANDLE=true`，dev 不变 |

录音转写复用 Haven 的 GPT 订阅及 `gpt-6.3-astra`，不使用额外 API Key。转写单独消耗一次订阅请求，不附带窗口上下文或工具。

本机 `npm run dev` 继续兼容旧 `OMBRE_BASE_URL` / `NEXT_PUBLIC_OMBRE_*`。
本机 `npm run dev:iphone` 从 `.env.local` 读取登录口令及 Haven 凭据，启动脚本仅在该进程设置 VPS HTTPS `HAVEN_GATEWAY_URL` 与 `DASHBOARD_PREVIEW_READ_ONLY=1`；`proxy.ts` 拦截预览中的非读取请求（登录、退出除外）。LAN 地址自动选择，也可作为脚本参数指定；VPS 公网入口变化时用 `DASHBOARD_PREVIEW_HAVEN_URL` 覆盖。该预览连接正式数据，只用于读取和 UI 验收。

## 文件结构速查

| 目录/文件 | 说明 |
|-----------|------|
| `app/page.tsx` | 主页：Day 计数与纪念日、协作者状态、日记、本周日历、照顾 / 待办入口；时间线 / 记忆格在 `app/memory/` |
| `app/login/` | 登录页（dashboard 密码，签发会话 Cookie） |
| `app/api/cc-voice/` | POST 浏览器转换的单声道 16 kHz PCM16 WAV，最长 120 秒，需 `X-CC-Voice: 1`。无 session 时仅通过 SIWC 转写，带 `session_id` 时仅存为 Haven voice 附件；回放走 `cc-attachments/[id]`，支持单段 Range。 |
| `app/care/` | 照顾备忘（reminders）与待办两个 Tab，从主页进入 |
| `app/bucket/[id]/` | 单个记忆桶的独立详情页（深链接用；日常查看走 `BucketDetailDrawer`） |
| `app/graph/` | 关系图谱：桶之间关联边的力导向图 |
| `app/persona/` | Persona 中心：当前内在状态指标、运行状态与最近 persona 事件（情绪系统已停，数据可能不再更新） |
| `app/prompts/` | 提示词页：后台任务（自动打标、记忆合并、日回顾、周轨迹）的提示词与权重配置，CC 和 GPT 独立唤醒说明 / 工具说明，从设置进入 |
| `app/import/` | 导入历史聊天 / 记忆，显示导入进度与新建数量，从设置进入；cc 窗口导入另在 `app/cc/import/` |
| `app/trash/` | 回收站：已删除桶的查看与恢复，从设置进入 |
| `app/artifacts/` / `app/artifacts/[name]/` | 小作品：`yanzhi's files/artifacts` 下的页面列表与全屏查看（`ArtifactPlayer` 沙箱），从工作台进入 |
| `app/breath-sim/` | 模拟 Breath：调评分权重（scoring-config）跑 `breath-debug` 看召回结果与命中统计，从工作台进入 |
| `app/tools/mcp/` | 工具 · MCP：`McpManager` 管理 MCP 服务器连接，从工作台进入 |
| `app/room/` / `app/room/[id]/` | 言之的房间：两列门牌与按北京时间分组的来访时间线（before 分页）；关门只展示门，开门可看正文、房间文件和封存来访过程；hash 定位并展开来访。主页 Clawd 是独立入口，圆点只以本机 lastSeenAt 比较新的未打开来访。 |
| `app/api/rooms/` | 登录保护的房间公开代理；仅 GET 门牌、来访、单间详情，递归移除 note；files 列表 / 内容先检查 opened，否则 404，再检查真实路径、所有祖先及文件不是符号链接，限制在 `.room/<id>/` 内。HTML 复用作品沙箱播放器；未提供 door-snapshot 或 POST visits 的浏览器代理。 |
| `app/memory/` | 记忆库（时间线 / 记忆格双视图） |
| `app/cc/` | 聊天主页（cc / selfhost）；手机端默认进入对话列表，可手动指定每个协作者唯一主窗，点入窗口后聊天，历史聊天与已删除窗口分子列表；支持同一时间线按日期跳转，以及在本窗口设置中手动维护“原换窗 / 按天滚动”的原文、日回顾、不带三态拼接和钉选桶、日记、最近普通桶、feel、随机高重要度桶长期层；滚动日期分列正文、工具、附件视觉/文件正文、召回、有效 thinking、时间戳、消息框架和 agent wake 的 token 预估，上下文拼接 Tab 以总览和日期内容／长期层／设置三段切换呈现，数字统一一位小数 k 且包含长期层；按当前 revision 的精确凭据展示完整／已精简／正文恢复／日回顾／不带与保存后变化，旧凭据缺失时只估算不标状态，手动设为“不带”的日期默认折叠；损坏的滚动窗口可经二次确认舍弃旧原生细节并用当前 raw 日期的 Haven 正文重建 transcript，不复制窗口或页面历史；从滚动切回固定模式会提示用“换窗继续”保留最新衔接；召回按钮显示完整注入的估算 token，详情弹窗分别标明完整注入与卡片/日期正文 token |
| `app/collaborators/` | 协作者提示词独立页：`[id]` 身份和模块，`[id]/base` 基础提示词，`[id]/modules/[moduleId]` 模块编辑，`new` 新建；目录权限在工作台维护，经 `/api/cc-personas` 存 Haven。 |
| `app/games/` | 游戏室（主页抽屉「家里的其他房间」进入）：跑团入口卡显示进行中的局，剧情模式占位 |
| `app/trpg/` / `app/trpg/[id]/` | 跑团局列表分进行中/结束档案，有进行中局时禁止建局；模组上传、软删除与调查员选择；单局小羊视角叙事流、行动/桌边话、掷骰、角色与线索抽屉、言之模型设置（下一回合生效）、入座背景设置（钉选/0–7 天回顾/0–30 轮主窗对话，修改后重开会话）；输入区固定在底部 Tab 上方、按实际高度留白并避让键盘，读取运行态显示思考与可关闭错误。设置抽屉可三秒内二次点击结束这局；结束后保留日志与角色卡，只读且停止定时轮询。所有团数据及 ended_at/deleted_at 存 Haven，前台按 phase 3/15 秒增量轮询，后台停止。 |
| `app/api/trpg/` | 登录保护的 Haven `/trpg/api` 白名单代理，服务端 Bearer、不转发浏览器 Cookie；禁止 phase、yanzhi-view、yanzhi-table-talk 与运行态写入；另开放 end POST 与 modules/{id} DELETE（均不触发调度），settings GET/PATCH、runtime GET；保留 400/409；action/table-talk/settle/roll 成功后异步触发调度，不等待模型。 |
| `app/workbench/` | 工作台首页按作品、文件、引擎分组；`files/[root]/[[...path]]` 浏览和预览文件，`dirs` 编辑当前协作者的读写目录，`context` 展示只读上下文审计，`session` 展示当前工作窗口状态。 |
| `app/api/files/` | 服务端文件浏览 API：`yanzhi` 映射 `YANZHI_FILES_ROOT`、`dashboard` 映射 `/workspace/dashboard`、`haven` 映射 `/workspace/haven`、`notes` 只映射 `/home/cc/.claude/projects/*/memory` 中非空目录。真实路径必须留在根内，隐藏以点开头的段、房间持久数据目录 `darkroom`、`node_modules`、`.pem`、`.key`、含 `credential` / `secret` 的名字；只有 yanzhi 可上传和删单个文件。 |
| `app/conversation-slices/` | 聊天切片检查：按日期和 session 查看离线切片、永久消息原文、版本/状态与任务；支持批准/拒绝、原因备注、重切、单日 slice-only 生成及先估算后创建的历史任务，手机端先日期列表再钻取详情；切片不进入 Context |
| `app/recall-lens/` | 召回透镜（按 session 查看 necessity、统一 relevance、utility 三档、最终生效单卡结果、完整审核候选、保留资格但未获单卡位的候选、检索来源/检索分/无 freshness 排序分，以及 explicit/contextual 语义查询故障降级证据） |
| `app/settings/` | 设置聚合页按常用、记忆与引擎、数据三组提供 10 个入口；外观行即时显示当前主题与背景状态，底部退出登录需确认。子页保留各自配置功能 |
| `app/settings/appearance/` | 外观设置：杏雾/樱粉/雾蓝/夜四主题、背景（含背景浓度、照片强调色跟随主题 / 图片）、玻璃强度、标题字体、字号、雨痕；「聊天显示」两个本机开关语义不变 |
| `app/impressions/` | 日回顾：默认周条，可展开月历，过去空白日可补写。补写与重写显示日期和已等待秒数，成功后按返回日期更新。设置 → 自动化与状态 → 独立日回顾可选 API、Claude Pro 或 GPT 订阅，手动切片共用，周轨迹不变 |
| `app/journal/` | 日记本按月阅读；月份名只取钉选「YYYY年关系时间线」桶的正文；列表与 `[id]` 阅读页共用允许丢失的模块缓存，先显示缓存再后台刷新，返回列表恢复搜索与滚动位置；单篇原地编辑、前后篇与删除 |
| `app/journey/` | 关系轨迹页 |
| `app/components/` | 共享组件 |
| `app/api/` | `cc-chat-gpt-work` 负责工作请求、状态、审批、授权列表和撤销。API 路由（大部分透传 Haven）；`cc-chat-gpt` 为独立 GPT runner，文字、每轮最多 4 张图片、停止、SSE 接回及保存核对见下方 GPT 契约；`cc-session-settings` 持久化各引擎独立设置并初始化 GPT 换窗，GPT 不调用 Claude runtime；`gpt-subscription/[operation]` 提供 Cookie 认证的授权掩码与模型目录代理，只开放 connection GET/POST、connections GET、models GET；`edit-bucket` 保留上游状态码并转换非 JSON 错误；`bucket/[id]/comments/[commentId]` 代理单条年轮修改/删除；`health` 在排空期间返回 503；`cc-chat` / `cc-chat-selfhost` 在固定模式沿用 handoff，新轮次排空时返回 `503 server_draining`（3 秒后重试），新容器遇到旧实例 11 分钟内的会话标记返回 `409 previous_instance_finishing`（5 秒后重试），已有 CC 同 request_id 可重放/接上；压缩、GC、rolling recovery 同样受门禁；`automation-pro-runner` 排空返回可重试 503（Haven 同次任务自动重试限制见 CC-09）；`cc-chat` stats 返回 `active_turn`，`cc-chat/attach` 按 SSE `id` / `after_seq` 补齐缓冲并订阅实时事件；浏览器断线只移除订阅，显式丢弃轮次才取消进程内队列与 Pro 文件锁等待，跨进程锁记录宿主机和 PID，同机持有进程死亡时立即回收；滚动模式的原文从每窗口／lane 的只追加原生存档按天筛选，日回顾、冻结钉选桶和日记仍放入背景 Context；`cc-rolling-recovery` 仅在原生存档、持久 revision 与原生 transcript 均不可用且用户精确确认窗口时，把全量 Haven 正文初始化为新存档，再物化当前 raw 日期的 seed，以旧 session ID + state version CAS 切换当前活跃 lane；`cc-rolling-state` 只读返回当前 lane/revision 的精确每日处理凭据（Haven 不受最近 50 轮限制，缺失为 null）；`cc-context-audit` 同样使用精确凭据，只读显示存档及按天筛选结果、当前持久 transcript、请求前保存的 system prompt 与去密后的模型表面诊断，不生成 revision 或修改指针；`cc-agent-wake-prompt` 按 engine=cc（默认）或 gpt 代理 Haven 同引擎唤醒提示词读写与恢复默认，仅 CC 更新后热加载 Claude 工具；`cc-agent-wake` 以 CAS 管理当前窗口 wake/silence/Bark 开关；`cc-agent-wake-runner` 以独立 Bearer 接受 Haven 的持久 wake callback（含 `agent_followup`、多闹钟拼接 reason 与 `pending_alarms`），认证失败时暂停该窗口自动唤醒并返回一小时 `Retry-After`，Pro 额度耗尽时同样返回一小时退避但不保存额度提示为 wake 消息；`cc-notifications` 服务端代理 Bark 掩码配置、最近状态与测试推送；`cc-turns` 支持按 `after_round_id`、`chat_days` 读取消息，并通过 `days=1` 按 profile/session 查询不含正文的月历日期与轮数，读写滚动上下文（保存时由服务端重取钉选桶快照，读取失败不保存；快照正文变化也生成 revision）、主窗置顶，并以 `offset + total` 分页区分活动/软删除窗口；读取 `context_days` 时同时取得 Haven 按日汇总的正文、工具、附件、召回、thinking、时间戳、消息框架、agent wake token 预估及未知附件数，其中 attachment_image_tokens 为 attachments 的子集，缺失按 0，不重复加进 total；严格轮次提交会同步 `recalled_bucket_ids`、`created_bucket_ids` 和 `breath_bucket_ids` 给 Haven 隔离账本；`conversation-slices` 以 Dashboard Cookie 代理 Haven 的离线切片检查、额度估算和任务/人工反馈接口，不参与召回或 Context |
| `app/api/cc-chat-gpt-work/` | 工作窗口的受理（含有序 attachment_ids）、状态、审批与停止，见[GPT 独立工作窗口](#gpt-独立工作窗口)。 |
| `app/api/appearance/` | 服务端代理 Haven 外观配置与单张背景图；GET 首屏读取失败回默认值，POST 保存白名单 normalize 后的配置，图片 GET/POST/DELETE 经 Dashboard 登录保护且不暴露 Haven Bearer |
| `app/api/device-events/self/` | 必须登录 Cookie 的 PWA 写入口，服务端固定 home / 我们家 / pwa；MobileShell 挂载独立 DeviceActivityReporter，仅 standalone 上报 visibilitychange / pagehide，同状态 30 秒去重 |
| `app/api/device-events/` | 手机快捷指令公开 POST，独立 token、16KB 上限，服务端用 gateway bearer 转发 Haven；不提供公开读取 |
| `app/api/care/` | 代理 Haven reminders/todos，Todo 的 DELETE 保留鉴权 Cookie 与上游状态码 |
| `app/api/cc-turns/` | 窗口状态 PATCH 可单独写入 `mcp_overrides` 整份覆盖（沿用 Haven 校验及 state version CAS）或 `recall_mode` 三态到 Haven，GET 按 session 返回该值供本窗设置刷新恢复。 |
| `app/api/cc-context-audit/` | 只读读取活跃 lane 的原生存档：entry 数、首末 chat_day、每日轮数、本 revision 重建时的每日处理与 图片／thinking／召回／attachment 清理数量（凭据按 revision 与原生 session ID 精确查询）、按当前配置重建预览；保留逐日预算、持久 transcript 的工具／召回／正文恢复统计、长期层已保存／生效 ID、当前工具和 MCP 模型表面、最近请求的 hash 与 iterator 状态。房间原生过程在浏览器投影中封存；不与 Haven 逐轮或逐条正文匹配，不生成 seed、不改变设置或会话指针。 |
| `app/lib/` | 客户端库与工具函数；`recallDisplay.ts` 统一召回 token 估算与模块拆分，`havenPersonas.ts` 每轮按 Haven 最新配置拼装基础提示词、“关于我”和可热更新提示词模块；召回背景使用规则由提示词模块维护，动态正文不重复说明 |
| `app/globals.css` | 设计 Token 定义 |
| `DESIGN.md` | 完整设计规范 |

## cc 数据持久化契约

- GPT 工作窗每轮可只发附件，也可混发文字、图片、文档（合计最多四个附件）。沿用现有上传和文档解析流程，工作请求只传本窗附件 ID，确认受理后仅清理本次草稿附件。状态恢复使用附件元数据，正式历史按原顺序回显。原声输入仍按原有语音规则处理。

- GPT 聊天和工作模式仅在明确失败时显示消息内的异常提示卡。刚发送、等待回复、后台核对进度、成功和主动停止都不显示错误卡。已保存失败轮次从 raw.generation_error 读取原因，旧记录缺失时明确提示原因未知。断联和保存待核对不表示执行失败，不自动重发。

- 同窗口 CC API 中转站切换由 `app/lib/cc/providerSwitch.ts` 在下一次发言时处理。按 Haven 已保存的最近 CC 线路，从上一 API 会话派生独立的新原生会话。保留有效的双方消息、工具调用与结果、已注入的记忆和媒体，不携带上游专属的思考块。切回旧站也从最近进度接续。滚动窗口仍按当前日期设置筛选，切换不修改原线路的存档。缺少可恢复的原生来源时停止并提示。
- GPT 聊天页随历史与增量刷新读取 session.gpt_wake_failure（quota / failed），没有新增轮次也更新，清除后隐藏。提示不写入时间线，不触发重试。
- CC 后台唤醒（含静默轮次）按实际执行线路提交。Haven 根据 `raw.cred_mode` 和 `raw.provider_id` 更新线路，`cc_lane_id` 不能替代中转站编号。保存本轮 SDK 返回的 `cc_session_id`、滚动版本与重建凭据，并保留模型、推理强度和思考开关。没拿到会话编号时沿用 Haven 已有的恢复指针。重新打开窗口使用最新接回点，联网设置仍取前台轮次。
- Pro 与其他引擎仍沿用原有衔接方式。原生会话未覆盖的跨引擎对话以 `<上次聊到这里>` 文本块注入当前 user 消息。每轮开头单独一行标 `[YYYY-MM-DD HH:mm]` 北京时间，下面接双方正文，轮与轮之间空行；取该轮 Haven `created_at` 保存时间，不表示各自发送时刻。缺失或无效时间不标注；工具调用和结果不在此正文块内。

- 窗口 MCP 覆盖属于长期配置，存 Haven `conversation_sessions.mcp_overrides`（整份替换，最多 64 个合法 server name → boolean，空对象恢复跟随默认）；全局默认值存 Haven MCP 配置的 `servers[].defaultInWindows` / `builtInDefaults`，缺省 true。生效为全局开启且（本窗覆盖 ?? 默认带上）；全局关闭不能被本窗打开。Agent Wake 沿用自己的窗口开关，不参与覆盖。CC 前台、房间内调用及后台唤醒轮次共用窗口过滤，自建引擎也按相同窗口覆盖过滤远程 MCP；自动化 Pro runner 原本使用空 MCP 集合，继续不注入任何 MCP，CC 工具调用时重读 Haven 拒绝本窗禁用工具；权限读取失败拒绝调用。无覆盖且默认全带时保持原 MCP 定义 key、SDK 配置和 disallowedTools 字节一致；切换只影响有效集合变化窗口的下一轮缓存。

- 内置 MCP `send_image` v1.0.0 在闲聊与工作模式均可用，默认自动允许；只接收 url / path 二选一及可选 caption（最多 200 字）。公网 URL 下载固定已校验 DNS 地址，每跳重验（最多 3 次重定向）、15 秒总超时、10 MB 图片 / 2 MB HTML 上限；网页依次取 og:image、twitter:image、image_src。path 复用 `yanzhi's files` 根目录与越界 / 符号链接防护。sharp 解码并将 SVG 栅格化、动图取首帧，最长边 1200 的 WebP 存入当前 session 的 Haven image 附件；模型另收最长边 512 的缩略图用于核对。数据归类：图片是 Haven 会话附件，聊天记录仅保存含 `[attachment:<id>]`、尺寸、来源和 caption 的工具结果文本，所有 MCP 的 block 数组均只提取 text，绝不把 image block base64 存入聊天记录；无新配置。前端实时结果与历史共用 `CcSentImage`，房间内调用仍留在私有过程、不向公开聊天展示图片。

- 跑团言之会话：每局模型/persona 与 context_pinned（默认 true）、context_review_days（默认 5）、context_main_rounds（默认 10）设置及 session_id、session_tokens、last_seen_seq、last_error、running_since 保存在 Haven `state/trpg.sqlite` 的 settings_json/runtime_json，按 profile 隔离；原生 SDK transcript 使用专用 `os.tmpdir()/ob2-trpg` project，可丢失，resume 不可用或超过 80000 token 时从 Haven 角色卡、公开前情提要、已公开线索和最近 40 条言之可见日志重开。新会话在角色卡之前一次性注入现实背景：getBuckets(true) 的钉选全文、该协作者最近 N 个北京时间日历日（含今天）的 /api/daily-reviews、listSessions 找到 persona_id 对应 pinned_at 主窗后 listTurns 最近 N 轮正文（不读 raw_json/附件，单条 800 字截断）。读取按来源独立失败跳过；estimateHandoffTokens 预算 30000，先丢最旧对话再丢最旧回顾，钉选不裁（单独超限仍保留）。Haven 在背景设置或 persona_id 改变时原子清会话，运行态写回携带 expected_settings 防止在途旧结果覆盖重置；模型改变不清。不写聊天归档，因此不进日回顾、做梦、自动召回与 search_chat；仅挂玩家 TRPG MCP 与配置中的 Ombre Brain（不挂文件、房间、唤醒，不开放原生工具），值得保存的桌边经历由言之自行写 OB。协作者默认沿用 `usePersonas` 无设备偏好时的列表第一位，显式 persona_id 优先；thinking/effort 沿用新闲聊窗口的 Haven 默认配置。已结束的局不触发言之或 DM；服务端请求保留 HTTP status，409 作为正常停止，不重试、不写红色错误。每局进程互斥合并触发、共用前台 Pro 账号锁，排空前登记到状态保存结束；错误只写运行态，DM 入口仍为 P3 空函数。部署前 dashboard 须配置与 Haven 一致的 `TRPG_PLAYER_MCP_TOKEN`，DM token 不进 dashboard。

- 房间：`processCollector` 的 room 状态只活在单轮；在房间里的 thinking、文字、工具与结果不进 SSE、可见正文或可见 raw。进门收走同条 assistant 消息紧邻的 thinking，出门 / open / 结束（含异常）只留 `type: room` 门牌。来访先以 Bearer 写 Haven `/api/rooms/visits`，失败不阻断轮次保存且门牌记 `sealed: false`；只进房间无正文也存轮次，wake 的门牌进入 raw.process。Haven 是封存事实源；原生 transcript 保留完整上下文，浏览器上下文核对投影封存房间内容。文件留在 `YANZHI_FILES_ROOT/.room/<room_id>/`，浏览器文件 API 不可达；open 后服务端附文件清单。在房间中需人工批准的操作自动拒绝，Write/Edit 和经校验的 mkdir/touch、单引号 echo/printf 或引号 heredoc Bash 仅对 .room 内路径自动允许（拒绝越界和符号链接），files/command 不发也不进工作台。自建引擎过滤 room。滚动窗口在日回顾之后注入「【我的房间 · 今天的门牌】」；Haven 按 session_id + context_revision 冻结（只在手动切换时刷新，换日不变，避免每天 04:00 主窗整段缓存重写；新开的房间要等下次切换才进门牌），无未打开房间或读取失败时省略，固定窗口仅有 handoff 房间数量。浏览器上下文审计与模型上下文诊断递归把门牌整节替换成标题 + 已封存；固定说明模块由用户自己维护，不写入代码。房间页可看开门后的正文、文件和来访过程，便条永不公开。Clawd 的 lastSeenAt 只在本机 localStorage，属于允许丢失的界面偏好。

> 通用硬规矩（Haven 持久化、localStorage、密钥掩码）见 `AGENTS.md`。以下是各机制的具体契约。

- 外观配置与当前背景图在 Haven `gateway_state.db` 持久化，Dashboard 根布局逐请求从 Haven 读取，渲染前把主题、字体、雨痕和滑条变量写入 `<html>`；Haven 不可用时用 `apricot` 默认值，旧 `linen` 映射为 `apricot`。客户端只用 `localStorage` 保存镜像以应对慢请求，保存结果以 Haven 为准。设置 → 外观里的「聊天显示」仍是本机开关。
- 手机底栏回聊天的位置与聊天草稿只存浏览器（`app/cc/ccNavMemory.ts`）：离开 `/cc` 时在哪个对话记进 `sessionStorage` `ob2-cc-return-session`（在列表或历史窗口则清空），从别的 Tab 点「聊天」回到 `/cc?session_id=…`；已在 `/cc` 时点「聊天」仍回列表。各对话草稿存 `localStorage` `ob2-cc-drafts`，最多 30 条，发送后清掉；草稿里已上传到 Haven 的附件信息按窗口存 `localStorage` `ob2-cc-draft-attachments`（同样最多 30 个窗口，发送或移除后清掉）。这些丢了都无所谓，不进 Haven。

- CC 前台轮次与浏览器请求解耦：生成、Haven 查询与严格提交使用服务端轮次 signal；息屏、隐藏页面、刷新或切窗口只断开本地订阅。用户停止走 interrupt 优雅收尾并保存已有内容；显式丢弃会话仍可取消轮次，内部更换凭据/提示词重建 SDK 不取消。等待会话/账号锁时停止会直接取消排队，不启动模型。后台 wake 的 deferred 重试语义及 selfhost 浏览器断线行为保持原样，部署信号统一按下面的排空契约处理。
- `app/lib/cc/turnBroadcast.ts` 以 session 为键维护一个前台轮次，挂 globalThis 防开发热重载：用户原文、附件 ID、序号事件快照和订阅者只属允许丢失的进程内运行态，不替代 Haven 持久化。完成后保留 2 分钟；事件 UTF-8 累计超过 4 MB 时清除缓冲并标记 truncated，实时订阅仍继续，补流退回等待 Haven。连续 30 分钟无原始/attach 订阅者时沿停止路径自动收尾（排队轮次取消等待），防止无限占用额度；正常部署通过下面的排空契约保护轮次，强杀/崩溃仍可能丢失运行态。
- `app/lib/serverDrain.ts` 的进程级排空和任务登记挂 globalThis：入口在首次 await 前登记，覆盖预检、排队、生成、Haven 保存及事件收尾。生产 SIGTERM/SIGINT 幂等地停止 Context GC 调度，拒绝新前台轮次和 transcript 写入任务；已有广播同 request_id、attach、stats、停止和审批继续服务。每秒核对任务、未完成广播、busy/compacting SDK registry、会话/Pro 协调器、自动化与 GC；全部空闲后等 2 秒退出。到排空时限调用 CC 现有 interrupt/取消待批准路径（排队轮次取消等待），selfhost 中止上游生成并以未中止的保存 signal 写入已生成正文/thinking，再最多等 20 秒退出。
- 排空开始同步原子写 `$CLAUDE_CONFIG_DIR/ob2-drain/<encodeURIComponent(sessionId)>.json`，包含 sessionId、requestId、startedAt、drainStartedAt、pid；为避免会话 ID 越界，文件名编码，常规 ID 不变。同会话全部任务完成后删除，退出前仅删除本次 drain 拥有的标记（校验 PID、开始时间及 requestId，容器 PID 可能相同）。这是**允许丢失的运行态协调文件**，放现有 Claude 持久卷是为了新旧容器都能看到，不是长期配置或 Haven 的替代。新进程在前台 CC/selfhost、wake、手动压缩、手动/自动 Context GC、rolling recovery 开始前检查标记；11 分钟内返回 409/deferred，超过 11 分钟清理后继续，读取异常 fail closed。
- 前端 CC/selfhost 遇到 `503 server_draining` / `409 previous_instance_finishing` 保留用户和生成中助手气泡，用 detached 灰色提示「正在切换到新版本，稍后自动重发」，按 retry_after_ms 重发同一序列化请求（request_id 与 expected_last_round_id 不变），最多 12 分钟；超时或取消自动重发保留核对/重试入口。页面隐藏/切窗取消本地等待后，回到窗口仍沿原请求和原截止时间继续。CC detached 在新容器 active_turn 为空且 Haven 尚无结果时继续每 5 秒检查，等待 12 分钟才判未保存；同 request_id 的已保存消息仍原位替换。
- 前端发送与 attach 共用事件处理，按 seq 去重；页面加载、进入会话、focus/visible 时恢复 active_turn（可见页面每 5 秒再核对）。断流保留用户与助手气泡并标 detached，期间输入保持生成中且停止可用。无活跃轮次后以 Haven 同 request_id 的完整用户/助手消息原位替换占位并保留 renderKey；未找到保存结果先等部署恢复窗口，超时才保留核对/重试入口。
- CC 只把窗口创建时选定的统一 handoff 固定在 Haven；没有 handoff 的历史窗口才读取旧独立日回顾快照，二者不同时注入。协作者基础 system、定位、提示词模块及 session 静态信息每轮按最新配置重组，不从旧 `frozen_persona_append` 恢复整串。
- 注入 OB 记忆按窗口决定，cc 与 selfhost 同序：请求体显式 `recall` → Haven `conversation_sessions.recall_mode`（`on` / `off`）→ 模式默认（CHAT 开、WORK 关）。本窗设置的三态写入 Haven，下一轮生效并在刷新后保留；空值表示跟随模式。协作者旧 `recall_on` 值继续保存、透传，但不再决定是否召回。
- Haven 持久保存永久消息 ID、滚动配置、revision 与 turn watermark；Claude resume key 包含 lane 和 revision。滚动原文由 `app/lib/cc/rollingArchive.ts` 从每窗口／lane 的只追加原生存档按天生成，禁止与 Haven 逐轮对齐。迁移来源只读；压缩分界线与摘要只保存在存档，不进入 revision。存档位于现有持久卷 `$CLAUDE_CONFIG_DIR/ob2-rolling-session-store-v1/archive/`，不是进程内或临时目录唯一存储；只记录有原生 UUID 的 entry，无 UUID 的 user／assistant／attachment 报错，其余无 UUID 元数据不入档也不进入 revision。新 revision 较早 raw 日保留 thinking、清理召回／过期提醒并以 `[图片]` 替换 user 与 tool_result 图片，最新日不变；每日诊断新增可选 imagePrunedBlockCount，按天筛选的 thinkingPrunedBlockCount 保留且新数据恒为 0，中转站切换的兼容性过滤另计。每日实际状态精确读取 Haven 的原有 rolling_seed 凭据，旧 thinking 删除计数仍有效；显式保存的 rebuild_revision 仅用于配置相同但需要应用新规则时推进 revision，同 revision 冷恢复不重拼。详细迁移、筛选与恢复流程见 `docs/architecture.md`「原生存档按天切」。
- seed 必须先原子落 RollingSeedStore，再物化到真实 `CLAUDE_CONFIG_DIR/projects`，然后只用普通 `resume` 启动；长期 query 禁止传 `SessionStore`。成功轮次在现有同一把 SessionTurnCoordinator 锁下，追加未入档的原生 entry，把 `ob2ArchiveUuid` 写回当前 transcript 与 RollingSeedStore；clone 保留此标记。前台 turn、后台 wake 与空筛选后新建的 Claude 会话均走同一路径。
- 日回顾、钉选桶和日记继续作为背景 Context；selfhost 仍使用 Haven 原生 messages。钉选桶使用 Haven `rolling_context.pinned_snapshot` 冻结的 ID、标题、正文和顺序（空数组同样有效），CC 前台、后台 wake、selfhost 与上下文审计共用；修改正文、钉选、取消钉选或删除桶不会改当前快照。只有显式保存滚动拼接配置才重新捕获；同配置但钉选快照变化也生成新 revision，其他背景层仍按原规则读取。旧 revision 缺快照时，首次模型请求先以 profile/session/persona + revision 校验原子补齐，保留原提示词标题，不推进 revision/state_version；并发初始化采用先写入者的内容，失败或版本冲突则停止请求，重启沿用已保存快照。上下文审计仅预览缺快照的旧窗口，不写入。滚动设置不再读取／写入 `allow_fixed_body_restore` 或 `previous_day_modes`，Haven 字段本次保留。审计页以存档与持久 transcript 为证据，不使用正文候选、缺失轮次或失败隔离等旧对齐指标。
- 请求终态账本 `turn-outcomes-v1.jsonl` 继续保留 UUID、request ID、终态、短原因和时间，服务于请求诊断；滚动存档迁移和 revision 重建不再读取或依赖它。召回隔离规则不变：原文期 `hold`、原文期 `breath`、最新 raw 日／当前 revision 已召回三类；内容离开 Context 且无其他隔离原因时重新获得召回资格。
- 每个协作者可手动指定一个主窗，`pinned_at` 只用于列表置顶，不等同于滚动模式。软删除会清除主窗标记与该窗口 wake 记录；已删除窗口禁止通过后续 turn 隐式复活。
- Claude Pro 最近额度按 profile 在 Haven 保存全局单条快照，各窗口共用并显示上次读取时间，新值覆盖旧值
- GPT 唤醒从 raw_json.agent_wake 恢复短原因和静默标记。完成的 noop 无工具时用量显示在唤醒行，有工具时保留工具行及其用量，均服从 Token 开关。仅原文范围内带 gpt_noop_history=true 的新 noop 在手聊和后台历史中按 assistant 还原为 `[agent_wake_noop]` 加已有短原因，不生成用户消息。
- CC 前台用户 turn 与后台 wake 共用进程内 `SessionTurnCoordinator` 和同一个长寿命 Agent SDK iterator：前台排队优先，后台遇到生成、压缩或待审批直接 deferred；后台取得锁后重新读取当前 Haven 窗口版本，且必须在 Claude transcript 同步与 Haven 严格追加全部完成后才释放会话锁，禁止前台消息在 wake 的 CAS 保存阶段插入。所有 Claude Pro 前台 turn 和 Pro 自动化共用账号级互斥，并在持久 `CLAUDE_CONFIG_DIR` 中使用跨进程/跨容器锁，Pro 后台 wake 遇到其他 Pro 调用时 deferred；回收会话必须调用 SDK `Query.close()` 终止底层 Claude CLI。subscription query 启动时只保存 `.credentials.json` 的不可逆指纹，每轮前发现文件已刷新就关闭旧 query，按原 Claude session 用新凭证 resume，不记录或输出凭证正文；任一 assistant/result 报 `authentication_failed` 或 401 时立即关闭旧 Query，认证错误不写成正常 assistant 记录，后台 wake 同时暂停到下一条用户消息并返回一小时退避；后台 wake 命中现有 `pro_limit` 判定时不写 conversation turn，把额度状态返回 runner 并使用一小时 `Retry-After`，普通前台仍保存用户原话和额度中断状态。后台只恢复 Haven 中 `cc_overrides.active_cred` 对应的最后活跃 lane、固定窗口 handoff、最新热更新提示词与该 lane 的 resume id。协作者提示词、工具或 MCP 定义变化都会更新 request-prefix 指纹，回收旧 iterator 后按原 Claude session `cold_resumed`；闲聊 custom 与工作 preset 都显式设置 `snapshot: false`，确保 SDK 续接旧会话时采用最新 system prompt，固定窗口 handoff 仍保持开窗快照；普通定义变化不复制 transcript。只有 transcript 控制格式版本升级时才一次性 `cold_rebased`：复制原生对话，移除 SDK system 控制记录和 user 文本中的旧 `<system-reminder>`，保留用户/助手正文、thinking、`tool_use`/`tool_result`，原 transcript 不改。内置 MCP 统一登记实例、模型可见定义和管理页目录；开关持久化在 Haven MCP JSON 中，无 URL 的内置服务也能在工具 · MCP 页面启停。`WebSearch` / `WebFetch` schema 在前台、后台及关闭联网开关时始终固定存在，实际联网权限按每轮状态在 `PreToolUse` 拒绝，避免模式切换产生 prompt-cache 分支；每轮只记录 prompt/tools/MCP/迁移版本/options hash、工具名称、lane、CC session 与 iterator 冷热状态，不记录提示词正文。`ombre_agent_wake` v1.3.0 不再提供 server instructions；完整 Wake 行为说明和调用规则合并进始终加载的 `set_agent_wake` 顶层工具 description，MCP 页面关闭后整个服务及说明都不进入上下文。每窗口最多 5 个主动闹钟，以 Haven `agent_wake_alarms` 为事实源；`next_agent_wake_at` / `wake_reason` 始终镜像最早一条，没有闹钟时为空。`set_agent_wake` 的 schedule 追加、cancel 带 alarm_id 逐条取消（不带时取消全部及 followup）、list 查询；工具每次返回本轮操作后的闹钟，北京时间显示。本轮 `wake_ops` 按调用顺序随 assistant 原文、usage、cache refresh、活动时间和 wake event 在 Haven 同一事务提交，失败不生效；旧 `wake_decision` 兼容一版。claim 记录已到期闹钟 ID 和按时间拼接的原因，成功 wake 只消耗已响闹钟，失败/deferred 保留；callback 携带剩余闹钟提示，原 claim/lease/CAS/调度策略不变。消息读取 `wake_ops`，旧 `next_wake` 历史继续显示；窗口设置只显示最近一条及多条时的「共 N 条」，取消按钮清空全部闹钟；后台禁止联网及所有需要人工批准的 MCP；Bash 与写文件按下面「工作模式放行规则」执行。唤醒三档只识别 trim 后正文开头的 marker，noop 优先；`[agent_wake_quiet]` 去掉开头标记后按正式主动消息保存，正文、process text 与 display_segments 不含控制标记，wake event 的 `delivery` 为 `quiet`；普通主动消息写 `loud`，noop 不写，旧记录缺省按响档显示。quiet 分隔线同一行追加「· 没有提醒你」，可见消息、缓存保活解除和 followup 与响档一致。No-op wake 可在固定 marker 后带一行最多 30 字的用户可见 skip reason；skip reason 写入 wake event，SDK thinking 留在 raw 历史；noop 命中时不保存含 marker 或仅空白的 process text，工具与房间事件保留。前端读取 agent_wake 历史时过滤以 `[agent_wake_noop]` 开头的 process text，兼容旧记录，不生成重复助手气泡。页面显示当前协作者和可选 no-op 原因，SDK thinking 使用独立折叠区，token usage 复用普通消息右下角入口与消耗明细。`set_agent_wake` reason 最多 50 字。Cache refresh 只在成功 result 的 usage 确认 cache read/write 后，按模型请求开始时间计算。
- 正常用户 turn 成功提交时在 Haven 事务内只采样一次 conversation silence timer；下一条用户消息进入模型前原子取消尚未触发的 timer。缓存保活临时暂停会在下一条用户消息进入模型前解除，或在 Claude 正式主动消息成功保存时于同一 Haven 事务解除；后台 no-op、失败和 deferred 不解除。新 assistant 轮次保存版本化 `display_segments`，历史仍保留一轮一条原文；页面可见且空闲时按 round 游标增量刷新后台 wake 消息。
- 设置 → 提示词与本窗口设置 → 主动唤醒复用 WakePromptEditor。每个引擎全局一份，独立读写、恢复默认和维护进程缓存。CC 两段合入唤醒工具描述，GPT 唤醒说明只附在后台 developer 消息末尾，工具说明用于前后台唤醒工具。页面读取失败可重试，模型请求读取失败沿用该引擎最近成功值或默认文本。
- Haven 每 30 秒按持久 `due_at` claim 后调用 `cc-agent-wake-runner`；Dashboard 只有取得同一 `SessionTurnCoordinator` 的后台门禁后才向 Haven 原子 begin。旧 schedule version、无效 silence 来源、重复 `wake_id`、busy/compacting/待审批、失败退避、过期 lease、用户闲置暂停和滚动后台 turn 上限均在模型请求前处理；deferred 不生成 wake event。
- 「本窗口设置 → 主动唤醒」按当前窗口和线路共用一套设置。总开关关闭保留闹钟和分项配置，恢复时到期闹钟可能立即触发。彻底停止需确认，会清空闹钟与追问并关闭各触发项。自主闹钟与追问共用开关。两端均可单独开启每日两次随机唤醒、对话沉默检查、长沉默唤醒。长沉默从成功手聊起算，同一段沉默按两档时间各触发一次。
- 原 GPT 独立心跳改为空闲保活。CC 以确认缓存读写的请求开始时间、GPT 以成功模型调用完成时间更新计时，包括 Noop。成功活动后预计下一次保活顺延。保活默认关闭，CC 默认 55 分钟、GPT 默认 40 分钟。可按线路修改间隔、北京自然日次数上限、睡眠暂停时段、用户闲置暂停时长。旧 GPT 心跳迁移、到期避让和后台上限见 Haven 唤醒契约。保活会使用模型额度，预计时间不保证命中。
- `cc-agent-wake-runner` 对 GPT 使用窗口所选模型、原子请求登记及同窗门禁，只接受与当前引擎匹配的线路。GPT 后台正式消息继续走严格轮次保存与 Bark outbox，静默和跳过沿用现有标记。停止全部会关闭各类触发并取消闹钟与 Followup，并取消正在运行的本实例 GPT 唤醒，Haven 会拒绝其他实例随后提交的已失效唤醒。真实调度启用条件见 Haven 部署说明。
- Bark profile 配置和密钥只存 Haven，Dashboard 读取只得到掩码；窗口设置只持久化 `bark_notification_enabled` 并显示该 scope 最近状态。可见 agent wake 与 outbox 在 Haven 同一事务提交，no-op 和普通前台回复不推送；通知复用已保存 `display_segments`，按渠道无关的 `agent_wake.delivery` 映射 Bark 级别：`quiet` 所有段 passive，`loud` / 缺省 / 非法值首条 active、后续 passive，支持持久重试、AES-128-CBC 正文加密和 `/cc?session_id=...` deep link。
- 后台 wake 轮次在北京时间戳后追加一行天气（行内不写城市名，坐标只在代码里）（`app/lib/weather.ts`，Open-Meteo，3 秒超时、进程内缓存 20 分钟，属可丢运行态）；查不到整行不写，前台用户轮次不注入。手机使用记录刻意不注入唤醒轮次（2026-11-08 小羊定：言之想知道时自己用 Haven `device_activity` 工具查）；Haven `/api/device-events/digest` 保留备用。
- CC 每轮 Context 快照优先采用 Agent SDK result 的 `modelUsage[当前模型].contextWindow`，同步本轮 usage 和本窗设置的百分比；缺值才按模型名回退到预置上限。selfhost 的 Context 预算另行计算。
- cc 换窗的折叠逐项选择、统一 token 预算、Haven 固定快照及 CC/selfhost 一致注入契约见 `docs/architecture.md`
- 「本窗口设置 → 窗口减负」只处理 Claude transcript 中可重取的 `ombre:<bucket_id>#...` 动态召回，以及 `breath`、`search_chat`、`WebSearch`、`WebFetch` 的纯文字结果；OB 单行引用为“召回内容已清理：title（bucket_id）”，工具结果单行以“已清理：…”标识，原工具调用 block 和完整参数始终保留。用户/助手正文、`date_recall`、报错/非文字结果及名单外工具不得修改。执行时用 Agent SDK `forkSession` 复制会话、只原子改写副本，再由 Haven CAS 切换该 CC lane 的 `cc_session_id`；Dashboard `ob2-*` 窗口 ID 和 `conversation_turns` 不变。每窗口可保存“始终保留”、释放 token 估算和历史；05:30 香港时区自动 runner 默认关闭。固定窗口保持原行为；按天滚动窗口在 RollingSeedStore 版 GC 完成并通过真实验收前，服务端硬性禁止手动减负且自动 runner 无条件跳过。

- CC 闲聊模式使用纯自定义 persona system prompt，不加载 `Read` / `Grep` / `Glob` / `Write` / `Edit` / `Bash` 及 Claude Code preset；工作模式保持完整 Claude Code preset 与文件/命令工具。闲聊可通过 chat-only 内置 MCP `yanzhi`（管理页显示名 `yanzhi's files`）在固定挂载点 `/data/cc-chat-files` 下执行受限 `list` / `search` / `read` / `write` / `patch` / `mkdir`；无 server instructions，管理页关闭后整个定义不进入上下文，且工具拒绝绝对路径、`..`、符号链接越界、删除、移动和命令执行。工作模式不挂这个 MCP，而是由 `builtInWorkDirs()` 把同一挂载点内置追加到 `additionalDirectories` 和写目录（不走协作者配置与 VPS workspace 白名单；未挂载或挂载点是 symlink 时跳过），用原生 Read/Edit/Write/Bash 操作，按下面「工作模式放行规则」放行。两种模式写到 `artifacts/*.html|svg` 都会出聊天卡片并进入小作品页，存储时整页 content 统一瘦身为标题 + 字数（`artifactMeta.ts`）。CC 自动记忆（`~/.claude/projects/<cwd>/memory`）只给工作模式：闲聊传 `settings.autoMemoryEnabled: false`，不再收到 `MEMORY.md` 索引附件；该设置不进缓存指纹，已有闲聊窗口历史里的旧附件保持不动。模式或工具定义变化只回收 iterator 并 resume 原会话，不触发 transcript rebase。
- 工作模式放行规则（2026-10-09 起默认全放行，`app/lib/cc/bashPolicy.ts` + `ccOptions.ts` 的 `builtInToolVerdict`，PreToolUse 与 canUseTool 共用）：写目录内的 Write/Edit、WebFetch（窗口开关与域名规则仍在 hook 里执行）和一般 Bash 直接放行，不弹卡；只有「永远要问」清单弹卡：push main / 强推 / 删远端分支 / 不写目标分支的 push、`git reset --hard`、`git clean -f`、删写目录外或整个仓库根或 `/data`、碰凭据路径与 `printenv`、DELETE 请求、`pkill`/`killall`、`curl | sh`。房间与后台 wake 遇到清单项直接拒。后台另加一层：主仓库检出 `/workspace/dashboard`、`/workspace/haven` 只读，写文件、git 提交类命令、包管理器安装/构建只能在 `/workspace/worktrees/` 下的 worktree 里，可 push 非 main 分支。`builtInWorkDirs()` 在 production 工作模式每轮按需建 `/workspace/worktrees` 并加进读写目录（容器临时目录，重建即清空）。按词法判断，是防手滑护栏而非沙箱。MCP 仍按工具 · MCP 页面的 allow/ask/deny。
- 工作台上传文件写入 `YANZHI_FILES_ROOT`（宿主机挂载卷，持久），不写入 Dashboard 仓库或临时目录。目录权限仍经 `/api/cc-personas` 存 Haven。
- 内置 MCP 权限以 Haven MCP JSON 中的 `builtInPermissions` 持久化，不进入模型表面 hash：Agent Wake 固定自动允许；`yanzhi's files` 默认自动允许，可在 MCP 页切换为每次询问。要完全禁止时直接关闭服务，避免保留无法使用的工具定义。


手机使用事件属于持久用户数据，事实源为 Haven `state_dir/device_events.sqlite`（保留 14 天）；`DEVICE_EVENTS_TOKEN` 仅存 dashboard 服务端环境变量，不返回浏览器。


### GPT 订阅聊天

语音：HTTPS 下点按录音，试听在浏览器内存中处理。转文字只追加到草稿；语音＋文字发送带「【语音转文字】」前缀的转写。仅 `gpt-6.3-astra` GPT 闲聊可直发原声：不转写，当前轮及本轮工具续接通过 SIWC 发送 `input_audio`，后续历史仅保留「【原声消息】」占位，不能检索录音内容。两种语音消息均通过 `voice-<附件 ID>` 关联 Haven 回放，重试沿用原 ID，审计只记录摘要和字节数。清理契约见 Haven REST API。

前台手聊在模型目录提供推理力度且所选或默认力度不为 none 时附加 reasoning.summary=auto，保留原 effort 选择。后台唤醒沿用原请求。仅把 Haven 的 thinking 摘要增量送入 CC 的过程时间线，沿用当前轮展开、历史折叠的规则。按每次模型请求到首段正文或该次流结束估算时长，含传输等待，不含工具执行。无摘要不显示。每轮最多接收 128 KiB 摘要，随 raw_json.process 保存和回放，记录过大时优先保留工具与正文。摘要不拼入 assistant_text 或后续轮次提示词，同轮工具续接沿用上游原生输出项。

首字准备（2026-12-20）：前台和唤醒在同一轮内复用已读取的完整历史，按日滚动仍按原规则过滤、排序，绝不跨轮复用。前台 GPT 按配置顺序分组，每组最多同时连接 4 个 MCP 服务并发现工具，输出顺序、权限检查、实际调用和关闭流程保持原样。模型能力请求使用内部 `models?purpose=chat`，允许 Haven 按认证版本短暂复用模型目录；设置页手动刷新仍查上游。
前台每轮首次非空正文在服务端记录一次 `[gpt-first-text]`，只有数字。总耗时为预检（含历史、图片及准入）、生成前准备、首次发起模型流到首段正文三段之和。准备耗时已含工具之前、工具发现和目录查询，不能重复相加。流阶段含 Gateway 传输及先于文字的工具续接（`stepsBeforeText`），不含手机网络和渲染。无正文、回放和后台唤醒不打此点。

Haven默认将所有GPT聊天窗口和主动唤醒的上游调用统一使用WebSocket全量发送，无需配置窗口名单或关闭主动唤醒。Dashboard的SSE、完整上下文、工具执行和严格保存语义不变，不发送previous_response_id，不自动重试状态未知的模型或工具请求。连接、可信窗口隔离及审计证据的唯一契约见Haven `docs/reference.md`「GPT订阅授权与传输」；可选HTTP手动回退配置唯一维护在Haven `ENV_VARS.md`。默认行为随新版部署生效，不代表真实缓存收益已验收。

#### MCP

GPT 主动唤醒与手聊共享上下文组装，后台不做新召回，历史图片跟随原消息。普通 MCP 后台授权按窗口线路独立控制（CC 默认开，GPT 默认关），独立唤醒工具不受此开关影响。GPT 关闭普通工具时不连接普通服务，仅在同进程同窗同协作者、55 分钟内且有效配置摘要一致时复用模型可见定义（最多 32 组，每组 512 KiB），不复用客户端和执行权限。打开后重新建立本轮工具运行环境，执行前复核窗口覆盖、服务配置、工具权限和唤醒开关，需人工确认的工具拒绝执行。两端 Noop 可附最多 30 字短话；静默留言使用 Bark passive，Noop 不推送。

GPT 闲聊复用 Dashboard 的 MCP 管理和窗口 MCP 设置。配置中的 HTTP、SSE、stdio 服务、发送图片和言之文件内置 MCP 走同一执行链，按服务、子工具及窗口开关过滤，沿用自动允许、每次询问和拒绝。执行前重新读取窗口和工具权限。MCP 服务连接或权限失败由现有 Tools 区域显示。GPT 房间复用上述 CC 来访封存、门牌与开门显影。仅当前窗口自动允许 room 时加入滚动门牌，后台还需开启唤醒 MCP。房内需询问的调用直接拒绝，避免批准卡泄露参数。提供 room 时暂存紧邻的思考摘要，到正文或工具出现再判断是否公开。只列门牌且未定位具体房间时不挂靠任意房间。open 仅展示公开参数、开门结果与文件清单。沿用 GPT 工具轮数和参数、续接结果大小限制。

Dashboard 只向模型提供可用工具定义。模型发起调用后，Dashboard 执行 MCP，按 call_id 把结果连同上一段模型输出续接给同一轮。每轮最多执行 8 次工具并续接 4 次，各结果最多 8 KiB，最后一步关闭工具调用。订阅用量展示合计已返回的各段用量，任一段缺失的字段保留未知。GPT 默认随轮次把调用参数、状态和返回内容存入 Haven，刷新或重放时恢复原工具卡。下一轮把选入上下文的 GPT 历史工具记录作为资料附在原轮次的助手消息中，计入输入预算。旧轮次只能恢复当时实际保存的内容。

关闭、拒绝或停止后未发出的操作不会执行。断线接回、同标识重试和保存重试不会重复执行。操作已发出后若连接中断，工具状态可能需要核对，应用不会自动重试。

#### GPT 授权与模型的浏览器代理

浏览器只调用 Dashboard 同源路由，使用既有 ob2_session Cookie；proxy.ts 统一执行登录门禁、生产未配置时拒绝访问，以及只读预览禁写。浏览器 Authorization 不被采用，Cookie/查询参数不透传 Haven；服务端 gptGateway 使用既有配置向 `/gateway/api/gpt-subscription/…` 注入 Bearer。没有新增密钥、配置存储或登录导入能力。所有响应 `Cache-Control:no-store`，不转发上游响应头、原始正文或任意错误诊断。

| Dashboard 路由 | Haven Gateway 路径（反向代理前） | 浏览器请求与返回类型 |
|---|---|---|
| `GET /api/gpt-subscription/connection` | `GET /api/gpt-subscription/connection` | 无 body，`GptConnectionResponse`。 |
| `POST /api/gpt-subscription/connection` | `POST /api/gpt-subscription/connection` | `GptConnectionRequest`：仅 `{action:"select",connection_id}` 或 `{action:"disconnect"}`，无其他字段；返回 `GptConnectionResponse`。connection_id 沿用 Haven 的 1–100 位字母数字、下划线或连字符。 |
| `GET /api/gpt-subscription/connections` | `GET /api/gpt-subscription/connections` | 无 body，`GptConnectionsResponse`。 |
| `GET /api/gpt-subscription/models` | `GET /api/gpt-subscription/models` | 无 body，`GptModelsResponse`。 |

上述类型在 `app/lib/gptSubscription/contract.ts` 定义，由 `app/cc/types.ts` 重导出，具体结构：

- `GptConnectionResponse` 成功为 `{ok:true,configured,status,sharing,login_method:"local_ssh_import",limits:null,usage_url,connection_id?,label?,account?,error?}`；status 固定 disconnected / connecting / connected / reauth_required；account 即使上游误传完整邮箱也再次掩码为首字符加 ***，label 去除已知密钥、Bearer/JWT/常见凭据形态与邮箱。usage_url 固定为可信 ChatGPT Settings 用量页，不采用上游任意 URL，limits 永远 null。
- `GptConnectionsResponse` 成功为 `{ok:true,connections:[{connection_id,label,status,sharing}]}`；`GptModelsResponse` 成功为 `{ok:true,models:[{slug,displayName}]}`。所有对象按字段白名单新建，不返回原始授权对象或令牌字段。
- 三种失败统一为 `GptConnectionFailure={ok:false,error:GptConnectionError}`；错误只含 `{code,message,retryable,action,status?}`，action 为 reconnect / usage_settings / enable_sharing / retry / inspect。message 由代理生成安全提示，不回显上游 exception/message/responseShape/request headers。连接状态中的 error 使用同一过滤规则，状态标签不能掩盖存储/配置错误。
- 保留有效上游 HTTP 4xx/5xx；非法 JSON、网络错误或不符合契约的成功数据返回安全 502。不支持的 operation 返回 404，connections/models POST 返回 405（Allow: GET）；请求导入、附加凭据/profile 字段均拒绝，不发往 Haven。POST body 限制 4 KiB。

此代理不开放 Responses、取消或聊天登记的通用透传；聊天发送、停止和接回走下方 runner 契约。

#### 聊天 runner

GPT 手动发送优先于空闲状态轮询，取消未返回的查询并忽略其迟到结果。实际生成和接回仍互斥。输入框在 GPT 发送请求返回成功响应后才移除该次提交的附件。

GPT 图片沿用 `/api/cc-attachments` 的上传、预览、清除与 Haven 轮次持久化；每轮最多 4 张 JPEG、PNG 或 WebP（单张压缩前 25 MB，压缩后 2 MB）。GPT 手动聊天和主动唤醒均按原消息重带当前上下文内全部未清除的 GPT 用户图片，包括旧窗口已有的图片。新图不替换旧图，清除或滚出原文范围后不再带入。后台读取历史图片失败或超限时，本次唤醒失败，不静默丢图。附件实体只绑定当轮，raw_json.gpt_attachment_ids 保留本轮选择顺序，不保存图片正文。含图模型请求总上限 64 MiB（含 base64 和协议开销），非图片部分仍限 4 MiB。读取失败或超预算不降级为纯文字；文档和生图不开放。请求身份依旧由 request_id 与请求指纹共同校验，附件 ID 会参与指纹，重试不重复绑定历史图。

- 引擎及轮次 `source` 固定为 `gpt_subscription`；实现为 `app/lib/gptSubscription/{contract,context,transport,runner}.ts`，不进入 Claude SDK。浏览器安全类型由 `app/cc/types.ts` 重导出 `GptRequest/GptEventMap/GptDone/GptError/GptUsage`；旧 CC/selfhost 类型和行为保持兼容。
- 每窗口的选择以 Haven 为事实源：`local_engine_preference="gpt_subscription"`，`gpt_subscription_overrides={model, effort?}`；旧窗口缺省 `{}`，不会覆盖 `cc_overrides/selfhost_overrides`。`POST /api/cc-session-settings` 接 `{session_id,persona_id,engine:"gpt_subscription",model}`，CAS 保存并返回 `{ok,applied:false,session}`，表示下轮使用，不启动或修改 Claude 进程。`PATCH /api/cc-turns` 也接受该引擎偏好。协作者 engine 字段可携带 GPT 值，但首版模型选择只存本窗口，不增设协作者 GPT 默认模型。

| 方法与路由 | 请求与响应 |
|---|---|
| `POST /api/cc-session-settings`（GPT 新对话） | `background_snapshot` 与显式 `mode` 一起初始化新的 CHAT 或 WORK。拒绝混用换窗字段、聊天条目、旧聊天正文及覆盖其他窗口。Haven 的 `handoff_snapshot` 保存固定背景，关闭单独的日回顾注入。仅新建时允许模型留空并引导用户在新窗配置。 |
| `POST /api/cc-session-settings`（GPT 换窗） | GPT 设置请求带 `handoff_snapshot` 时，仅初始化一个新聊天窗：继承 GPT 引擎和原窗模型，与选定快照一并写入 Haven 后才切窗，不调用模型、不重复注入日回顾。相同初始化重试可读回已存结果，冲突不覆盖。通过该新窗会话链接刷新时，首发前也可恢复设置和快照。 |
| `POST /api/cc-chat-gpt` | `{session_id,request_id,persona_id,text,attachment_ids?,expected_last_round_id,model?,mode?:"chat",recall?,include_daily_review?,handoff_snapshot?}`；`request_id` 为 1–100 位字母数字、下划线或连字符。`model` 优先于已保存的窗口选择。`expected_last_round_id` 必须是数字整数。空附件数组兼容接受，非空允许 1–4 个互不重复的 32 位 Haven 图片 ID；图片可不带文字。work、tools、未知字段返回 400。预检冲突返回结构化 409，Haven 会话/历史读取失败为可重试 502。成功返回 SSE。 |
| `GET /api/cc-chat-gpt?session_id=…` | `{ok,active_turn}`；该进程活跃请求包含 `request_id/user_text/engine/started_at`。没有活跃项不证明历史未保存。 |
| `GET /api/cc-chat-gpt?session_id=…&request_id=…&after_seq=N` | 本进程有缓冲时为 SSE，按 `id` 补发 N 之后事件；亦接受 `Last-Event-ID`。否则核对 Haven：已保存为 JSON `{ok:true,status:"saved",turn}`（整轮规范正文和永久 ID）；登记未收尾为 `{status:"running",retry_after_ms:5000}`；过期登记为 `interrupted`，无已保存轮次的完成登记为 `finished_without_turn`，未登记为 `not_found`。这些都不是模型成功，不自动重新发起生成。 |
| `DELETE /api/cc-chat-gpt` | `{session_id,request_id}`，仅停止精确匹配的本进程 GPT 轮次，返回 `{ok,cancel_requested,request_id}`；不会停止其他 GPT 窗口或 CC。不存在当前轮次返回 409；旧实例仍运行时通过 GET 等待收尾，不能假装已停止。 |

SSE 事件沿用聊天名称，所有事件带递增的 `id`；具体 payload 以 `GptEventMap` 为准：

- `start/init`：请求、窗口、引擎及实际所选模型；`delta={id:"text-0",text}`，正文是增量。
- `recall`：沿用 `CcRecallInfo` 的卡片与注入信息；`context` 是应用侧预算与估算，`model_context_limit` 取模型目录已验证的容量，未取得保持 null；真实占用来自最后一次调用的输入与输出，不使用工具步骤累计 usage。`usage={usage}`，其中 usage 为官方实际数字或 null，单个未提供字段也为 null。
- `error`：`code/message/stage/retryable/request_id`，可附 `action/http_status/generated_not_saved/persistence_unknown/partial_saved`。授权或额度提示保留 Gateway 的 reconnect / usage_settings 等 action；不推断额度恢复时间。
- `done` **只在严格保存成功后发出**，包含永久 turn/round/user/assistant ID、`engine/model/usage/idempotent_replay/outcome/interrupted/elapsed_ms`。`outcome=completed|cancelled|failed`；只有 completed 是模型成功。取消和失败后的已保存轮次同样有 done，但 interrupted=true，失败提示还会带 partial_saved=true。模型前失败没有保存正文，不发 done。

用量不转换成 Claude 成本、缓存写入或 Pro 余量。UI 用 `CcMessage.gptUsage/gptOutcome`，不把 GPT 数据强塞进 `CcTurnUsage`；有待核对保存的消息可用 `gptRetryRequest` 保留完整原请求。

GPT token 总数在消息原操作栏显示，点击展开沿用原明细样式；官方总数缺失且输入/输出均已取得时只相加这两项，缓存是输入子集、推理是输出子集，不再相加。缺失数字显示“未取得”，真实零保留。消息级模型/来源与上下文入口服从现有运行信息开关，顶部姓名下渠道/模型/力度常显；Token 开关独立控制总数和明细，失败与保存核对入口不受两者影响。`CcMessage.gptContext` 从实时 `context` 或 Haven `raw_json.context` 规范化而来，与 CC context 分开；应用输入预算不当作模型上限，模型上限未知时不生成占比，也不借用其他引擎数据。`gptElapsedMs` 取完成事件的 `elapsed_ms`，0（已存记录重放的占位值）视为未取得；当前 runner 未把耗时写入历史，刷新恢复缺失耗时显示“未取得”，不推算。以上字段只作浏览器展示投影，不新增持久层或本地缓存。额度沿用现有位置显示“未取得”，未接入尚未真实核验的额度候选证据，`scope:unverified` 不视为账号总额度。

窗口配置 CAS、滚动上下文加载及图片读取成功后，才进行 Haven 持久请求登记并进入生成。准备失败不消耗 request_id 的永久准入，可用完整原 body 和同一 request_id 重试。明确的图片拒绝或历史图片超出预算时，前端解除该次待核对状态并提示重新选图；已有生成但保存未确认时仍须核对 Haven。已登记请求的永久防重规则不变。

请求身份与恢复：同 request_id 只能对应同一份规范化请求（包括显式模型、召回、日回顾和 handoff 选择），重试须保留原 body。相同活跃请求接回原流，不再次调用模型；不同内容复用标识、旧轮次号或同窗另一活跃请求拒绝。Haven 持久请求登记防止重启后重复生成；进程内缓冲只为可丢失的接回运行态，2 分钟保留、4 MiB 上限。缓冲超限返回 409 stream_buffer_lost，等待 Haven 已保存历史；无效游标返回 stream_cursor_invalid。POST 核对已保存请求时重放完整正文，不续接旧序号，客户端须原位替换同请求消息，不能再次追加成新轮。

保存失败不发 done；本进程仍有未保存草稿时，新 request_id 返回 409 persistence_pending，先核对或重试保存，避免覆盖草稿。`persistence_unknown` 表示无法确认结果。原进程仍保留草稿时，相同 POST 先按 request_id 核对 Haven，存在则重放，不存在则只重试严格保存，绝不再次生成；保留期过后/重启丢失的未保存草稿无法恢复，登记阻止静默重跑，用户应核对历史后另发新请求。刷新或断网仅断订阅，显式停止、9 分钟单轮上限或部署排空截止才中止生成；最终保存不沿用被取消的 signal。部署沿用 serverDrain 的旧实例标记和门禁，GPT 不碰 Claude 订阅锁。共享事件缓冲用 engine 标记来源，CC attach/发送重放和 selfhost 预检拒绝把 GPT 当成旧引擎轮次，CC active_turn 不冒充报告 GPT。跨实例/多副本实时接回不在当前单 Gateway 部署契约内。

GPT-6.2 及以上版本将人设和窗口背景合为首条 `developer` 消息，顶层 `instructions` 只放当轮能力说明。旧型号及无法识别版本的模型仍将三者合并在 `instructions`。本轮召回作为独立 developer 消息放在已有历史之后、当前 user 消息之前，历史召回在原轮次重放。新 GPT 轮次的运行时间文字随现有 strict commit 存入 Haven `raw_json.gpt_runtime_context`，历史恢复原样追加，预算包含该文字与当前召回消息；旧记录缺失、元数据无效或其他引擎轮次不补造时间。该字段为轮次元数据，不重复保存聊天正文；保存重试沿用原草稿，不刷新时间。此契约用于保持应用侧可比较前缀，不保证上游缓存命中。

上下文与保存实现细节见 `docs/architecture.md`「GPT 文字 runner」；Gateway 授权、传输、登记与后端持久层事实见 Haven `docs/reference.md`。UI 发送/停止/恢复必须实现上表的 SSE 与 JSON 两种响应，不能只解析一种。

GPT 上下文审计复用 `GET /api/cc-context-audit?session_id=…` 与现有面板。窗口偏好为 GPT 或显式 `engine=gpt_subscription` 时返回独立 GPT 投影，不走 CC transcript、工具或当前背景重建；返回连续轮次的真实 usage、估算 context 和发送前指纹，旧数据缺证据保留 null。新记录另带可选请求设置摘要，现有两轮对比同时报告设置差异，缺失时标明无法比较。`before_cursor` 与 `before_turn_id` 分别翻页审计记录和历史轮次（0 表示对应列表已读完）；接口返回 `before_cursor/before_turn_id/has_more_turns`，并精确补查当前页轮次的审计记录，避免失败请求挤占分页后把已有证据误报为未记录。`records_error` 明确区分读取失败与旧数据未记录。模型容量仅采用目录已验证值，缺失保持未知；缓存 token 是输入子集，不制造缓存写入或账号剩余额度。完整比较语义见 architecture「GPT 上下文审计」。

GPT 模型目录透传有效的 `contextWindow/maxOutputTokens/reasoningEfforts/defaultReasoningEffort`；不根据模型名推断容量或力度。窗口和顶部快捷入口可保存 GPT 力度至 Haven JSON 设置，普通发送、后台请求及换窗沿用所选力度，真正发送 `reasoning.effort`，上游未提供支持项时只保留默认选择。会话信息使用真实占用优先、缺失才显示估算，模型切换后等待新调用确认，不借用旧模型占比。

### GPT 独立工作窗口

工作窗服务端自动处理常规命令（含系统工具绝对路径、常用测试环境前缀）和当前工作区静态新增/更新补丁；敏感路径、删除、动态脚本、额外权限和受保护推送仍需核对。后台状态查询短暂失败按 1/2/4/8 秒退避，不重发任务。Haven 保存后按 Bark 总开关发送完成或异常提醒，主动停止除外。

在「新对话」选择 GPT 和工作即可直接创建 WORK，所选固定背景与自动召回开关相互独立。「换窗」只新建 CHAT，原窗口保持原模式。带旧聊天记录的窗口不能转为 GPT 工作窗口。顶栏按当前模式显示 CHAT 或 WORK，模型和力度快捷菜单在两种模式都可用。

新窗口选择 GPT 订阅后可选工作模式。已有对话不能中途切为工作或换走原生工作运行时；召回沿用 `recall_mode`，默认随工作模式关闭。模型与力度、mode、MCP 覆盖保存在 Haven；浏览器只做界面投影和重连游标。`app/cc/useGptWork.ts` 与 `app/lib/gptWork/` 负责独立协议、原生 item/turn/RPC 事件和服务端 MCP monitor；`useGptChat.ts` 与普通 runner 保持 chat 契约并拒绝 work。

工作模式的 MCP 发现与执行按前台人设重新核验，不写入闲聊唤醒的工具快照。原生工作事件没有闲聊的访客隐私处理，工作目录和执行映射均排除 room。原生 declined 工具在实时卡和保存记录中均标为已拒绝。

`POST/GET/DELETE /api/cc-chat-gpt-work` 分别受理唯一请求、读取持久状态/原生事件与审批、停止。服务端组装人设追加、默认关闭的召回和稳定动态 MCP 定义。浏览器不能指定 profile、worker、代理或策略。原生 command/file/MCP 事件复用聊天过程及工具卡，工作窗口不启用主动唤醒或普通按天重建上下文。

工作历史与实时消息按 request_id 和角色合并，恢复缓存时清除逐段动画。工作模式补拉已保存轮次直接显示全文。收到 saved 后只回读正式历史，不再往占位写入终态事件；已有正式记录时忽略迟到事件并解除本地锁。保存不确定时只查原请求，不重跑命令。

`app/lib/gptWork/approval.ts` 在服务端复用 CC 命令规则，限定窗口根目录。日常开发、普通显式分支推送和工作区内普通新增、修改自动批准。路径不明、敏感文件、复杂脚本、递归删除、受保护 Git 更新等仅允许单次决定。规则是词法检查，不能判断项目脚本内部行为。Git 服务还会核对实际分支和提交，主分支、非快进或删除可能在命令确认后再次要求确认。项目副本和 Git 配置见 Haven worker 说明。

原生审批卡（`codex:`）默认提供「仅这次批准」和「拒绝」。可记忆操作另有「本次对话允许」「始终允许」，按相对目录与完整命令或单文件删除路径精确匹配。服务端重读原生请求生成授权键，Haven 保存，窗口设置 → 会话 → GPT 工作授权可撤销。提交期间防连点，确认后移除卡片。回执失败时先核对同一窗口的待审批列表，仍待处理才允许手动重试。核对也断线时恢复按钮，重试会先重新核对，不自动重发决定。Claude 和 MCP 审批沿用原规则。

Gateway 与独立固定版本 Codex worker 执行工作，Dashboard 断线不重跑命令。MCP 在 Haven 先 claim，再由原有执行器复查当前开关和权限；结果未知不重新执行。只有 Haven 严格提交后显示已保存；保存重试不重新推理。WS/usage 证据专属于 `runtime=codex_app_server`，未知值保留未知，不冒充普通 GPT snapshot 审计；具体隔离/恢复/部署验收边界见 Haven `integrations/codex_worker/README.md`。
