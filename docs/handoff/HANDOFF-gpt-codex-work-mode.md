# GPT 独立工作模式：Codex App Server 接入方案与交接

## 2026-12-26 独立整合验收

- 原功能分支 feat/gpt-codex-work-mode 已推 Dashboard 19b2f76、Haven 468ac3c，原目录审批补丁与旧日志未动。本次交付在 work1226-dashboard（本地 origin/main 7ea1598）和 work1226-haven（884b46d），均为 detached 工作副本，包含完整功能差异和未跟踪新文件。基于上述主线和原功能分支整合，真实请求结果见本节下方。
- 手工保留唤醒额度提示、窗口快照归属和多图请求限额。工作 MCP 适配人设与前台参数，不进入访客房间与唤醒快照。修复 declined 显示和保存、只有预热却显示零用量。拒绝、停止、进行中重连、部分结果、严格保存、轮换均仅有本次合成验证。
- Dashboard 初测 18 文件 210 项，随后修复主线工具接口并定向通过 3 文件 14 项及 7 文件 123 项（有重叠）。Webpack 使用临时模拟字体响应，类型检查、95 页和工作路由通过，不验证真实字体。独立全库 tsc 含既有测试夹具类型错误，生产构建通过。Haven unittest 广测 109 项通过，另外两个依赖 pytest 的模块切到已有虚拟环境 26 项通过，路由 2 项、预算 11 项和传输 8 项通过。未复验 Linux 隔离和真机。
- 12-13 的 d131a9 已关闭。同轮工具续接命中 9856/10063，恢复后下一轮 0/10220。现实现每个新请求都先 close、绑定新租约，再对已有线程 resume。普通下一轮和额外关闭再恢复共享这条路径，进行中重查不启动新轮。prior_inferences 不计预热，CacheGate 保留原阈值。旧证据无法重建可缓存前缀，也不能断定服务端零命中由重启导致。
- 12-26 已获批并完成隔离批次 b726ac，已关闭，不可重开。GPT-5.6 Sol low 同窗两轮短答，无工具、无额外 native-read，回复标记及保存均正确。含两次预热共 4/4 请求，输入 19421、输出 12、缓存 8192。首轮 0/9697，跨租约 resume 后第二轮 8192/9720（84.3%）。两次正式生成均是预热后的增量帧，不能对比完整前缀。常规恢复可命中，不证明稳定性、缓存时长或旧零命中原因。未扩大到真实拒绝、停止、手机端、进行中断线、授权轮换或部署。
- 脱敏结果在 projects/gpt-work-acceptance-20261226-b726ac/RESULT.json。临时容器、三卷、镜像及两处临时目录已清理，Brain/Gateway 健康。以后任何新真实批次仍要另批。

以下为历史记录。

## 2026-12-13 本地交付状态

- 两仓仍为 `feat/gpt-codex-work-mode`，已分别快进至 Dashboard `bb1cc22`、Haven `50c9ea5`。原草稿与旧日志保留，三处重叠文件已逐一核对，本次临时备份已清理。
- 修复工作窗口空闲轮询吞掉发送、旧请求回执影响新窗口和切回时丢失事件投影的问题。普通聊天顶栏与 6.2+ 上下文继续使用主线实现。工作窗口保留 Codex 原生指令并追加人设，默认关闭召回。
- 「新对话」已支持 Claude / GPT 与闲聊 / 工作四种组合。切换保留背景选择，模型从各自目录选取。GPT 新建只接受手选背景，带旧对话的换窗仍只新建 CHAT。沿用 Haven 已有固定快照和设置，无新增后端变更。
- Dashboard 最终定向离线回归 23 文件 253 项通过，覆盖四种新建组合、背景与模型隔离、重复保存、延迟响应、连点、切窗接回、设置、顶栏、GPT 上下文、CC 和自建。Webpack 构建含类型检查、95 页生成及工作路由通过。Haven 路由登记两项通过。Haven 运行代码与上批一致，复用下节持久层、传输及 Linux 隔离证据。本次没有真实请求。
- 下一步由主窗口汇总两仓提交范围，等待小羊确认。合并、发布和补充真实推理需分别授权。上线前仍需核对正常终态保存、拒绝、主动停止、断线接回、手机页面与授权轮换等，详见下方真实验收边界。

原执行聊天：`实现 GPT 独立工作模式（Codex App Server）`，thread ID `01a228d0-4e9e-7260-a3fe-766b97e5d262`，host `local`。以下为历史过程和原方案，当前状态以文首为准。

## 2026-12-07 续作结果与下一步（历史证据）

- 两实现目录及 `feat/gpt-codex-work-mode` 分支不变；保留全部原有未提交改动及日志，没有 stash/reset/rebase、新建提交、推送、合并到 main 或部署。真实推理仅限下述已授权且已关闭的批次。
- 已成功 fetch 并审查远端。Dashboard 与 origin/main 基线一致；Haven 已安全快进到 `3dd613b`（恢复隐藏的 Sol/Terra 模型选项）。唯一重叠的 reference 先备份并精确移开本地 patch，快进后恢复；核验两部分文档均保留，其余原有修改/未跟踪文件逐项 SHA-256 不变，20 个既有草稿文件均保留，暂存区仍为空。备份位于本机临时目录 `gpt-work-main-sync-5yn312_r`，无需删除或提交。
- 已补实现：worker 固定包实际主程序位于 `bin/codex`，保留整个官方平台资源树；监督进程增加 DAC_OVERRIDE，以读取/删除非 root UID 的 0700 native 目录，工具无该权限。启动拒绝没有 UID 映射的数据目录；正常退出与崩溃均清理同 UID 后代，并重扫避免 fork 逃过停止。
- 已补实现：停止/账号撤销/关服先取消并等待派发协程；旧已完成请求及保存中请求不能误停同窗新任务；尚未建立 native Thread 的确认停止可严格保存 cancelled；账号撤销保留已停止的部分输出及工具过程，旧审批作废。保存失败仍只重试保存。
- 已补实现：GPT 模型设置不再隐式写 mode；上游响应声明的模型不匹配也停止租约。定向覆盖召回注入先于用户派发且只注入一次，沿用已有 MCP 实时权限执行器。

### 最终离线证据

- Dashboard：GPT/设置/selfhost/页面登记 20 文件 173 项通过；补充 CC 严格保存、断线、恢复、广播、窗口 MCP 及后台输入边界 10 文件 56 项通过。两批有少量重复用例，不相加为独立总数。最终 `npm run build -- --webpack` 通过（含 TypeScript、95 个静态页面生成）。新增运行文件引用已查，`git diff --check` 通过。
- Haven：补非法 Unicode 准入校验后，`test_gpt*.py` 与 `test_reference_routes.py` 广回归 110 项及 67 个 subtests 通过；随后按实际原生 `availableDecisions` 补拒绝映射，最终工作生命周期/持久层专项 23 项通过。原缺失 pytest 已仅装到临时目录，不改项目依赖或全局 Python；pytest 使用独立新临时目录，避免既有目录权限冲突。
- 订阅 Node 全套：整合远端模型目录更新后，125 项通过、1 项 Windows 平台跳过（owner-only file enforcement and symlink rejection survive encryption changes）；包含工作传输专项 8 项。没有真实 SIWC 请求。
- Docker Linux 镜像构建通过。最终 `smoke.py` 通过：固定版及配套可执行资源、native thread/inject developer/resume、人设与两段注入的顺序及重启持久化、跨 UID/native/supervisor 环境隔离、只读根、脱离进程组后代停止、App Server 崩溃清理与恢复、精确 native 删除并保留另一窗口及 workspace。容器 `--network none`，不发 `turn/start`，真实模型请求 0；各轮临时容器和三卷已核对清理。仅保留本地测试镜像及构建缓存，不代表服务已启动或部署。

### 真实验收批次 c5f2a9（已关闭，不能续费或重置）

- 用户明确授权：`gpt-5.6-sol / low`，最多 8 次上游请求（含预热）、发送前保守估算累计输入不超过 100000 token、已回报输出达到 4000 token 后阻止后续请求；只操作临时项目，不提交推送或部署。不使用 11 月旧实验预算。
- 本机已配置免密码 SSH 别名 `racknerd`，由只读 SSH config 找到，实际连接与 Gateway 授权 connected 状态已验证；不需要用户提供密码、私钥或 token。后续仍先只读确认当时运行容器，不能只依赖旧容器名。
- 全部真实授权始终留在既有 Gateway。临时 worker 只挂三只合成卷、只读根、独立 UID、cap-drop 与五项 supervisor caps，无真实数据/代码/授权挂载或 Docker socket，无公开端口。监督进程在 Gateway `/tmp` 内运行本轮代码及新 SQLite，工具不进入 Gateway 容器。Gateway 没有 npm，依赖通过本机准备的纯 JS 临时包提供，没有修改生产依赖或启动配置。
- 首次中文指令经 Windows 交互控制台出现 surrogate 编码损坏。核验 native thread 无 turn、worker 无 dispatch；仅发出 1 次预热、输入 2 token。原始失败记录保留，没有重发旧 request。随后用 ASCII 指令、新合成窗口继续同一累计账本，首次预热费用没有清零；这次实际暴露了损坏文字会在准入后卡住窗口，已补受理前 UTF-8 可编码校验及测试。
- 真实结果：模型读两个合成文件、复现 3 项中 2 项失败；接受一次性命令及文件审批后，只修改 slugify.py，测试文件哈希不变；原生最终命令的 unittest 输出 3 项通过，独立复验亦 3 项通过；动态 `haven_mcp_call` 经过持久 claim，真实 App Server 收到 `SYNTHETIC_MCP:417` 回执。合成目录未初始化 Git，模型自行追加的 git diff 按无仓库语义比较两个文件并返回 1，不能把整个组合命令记成 exit 0。
- 最终预算：8 次请求（2 次预热、6 次实际推理）、64822 输入、778 输出、53120 缓存输入；pending=null，closed=true，stop_reason=budget_stop。第 9 次发送前被保护拦住，未继续耗用量。Haven 严格保存了部分正文/工具过程，并发出 `done outcome=failed error=acceptance_budget_stop`；没有正常最终回复，不能写为整轮 completed。
- 证据在本机 `projects/gpt-work-acceptance-20261207-c5f2a9/evidence/RESULT.json`、`new-budget.json`、合成 SQLite 备份及 native rollout；原始白名单归档 SHA-256 为 `6799911b139f173ca6c0425f9637ac0327ebb503892aeffc8335e63e61405b06`。这些是验收记录，不混入两仓提交。已清理 VPS 临时 worker、三只卷、测试镜像、Gateway 临时目录及控制文件；正式 Brain/Gateway 健康，未部署新功能。
- 本轮收尾再补：命令环境保持 inherit=none，仅显式设置安全 PATH、当前窗口 HOME、C.UTF-8，修正实际命令中的 id 路径告警；逐键 TOML 参数在最终本地无推理 smoke 通过，尚未用新真实批次验证该路径。原生可选审批只有 accept/cancel 时，用户拒绝映射为 cancel；23 项专项通过。验收预算保护 10 项通过，支持同批明确安全接续且累计计数不变，预算耗尽/缓存停止/未知请求不能接续。

### 后续范围与验收边界

1. 远端模型目录更新已整合并复验，不需要重复整合。
2. 上述批次已达到请求上限；不得再运行它、清零或另起账本绕过上限。补充真实推理必须再次给出具体剩余任务及新预算并获得授权。
3. 下一批优先自动化短场景：实际命令确认安全 PATH；审批拒绝/cancel；命令运行中主动停止并确认后代退出；对原请求重新订阅/原生恢复不重新执行；完成一轮正常最终保存。测试项目先初始化合成 Git 基线，避免无关 git diff 失败额外续接消耗。不要重复做已取得证据的完整查错改文件任务。
4. 手机实际页面离开接回、真实 Dashboard MCP 执行器的端到端 UI 和授权轮换尚未完成；脚本直接驱动真实 Gateway 工作 service + worker，不等于手机验收。不能以 mock 或这批部分成功替代。
6. commit/push、合并 main 与正式部署均待另行明确授权。默认保留当前本地状态；Codex 不自行合并 main。

下节为暂停时的历史快照，其中旧测试数量、暂停授权及 Docker 不可用描述不再代表当前状态。

## 2026-12-07 暂停状态与新窗口接续（历史快照）

### 实际落盘位置

- Dashboard 实现：`projects/gpt-work-dashboard`。
- Haven 实现：`projects/gpt-work-haven`。
- 两者分支均为 `feat/gpt-codex-work-mode`；改动尚未提交、推送、合并或部署。原资料仓库的既有脏改动未混入实现。
- 本次只核对状态并补交接，没有恢复开发，没有调用真实推理。用户先前的“暂停”仍有效；下一窗口需用户明确继续后才恢复实现。
- 当前本地 origin/main 引用显示 Haven 实现落后 1 个提交；本次未 fetch。续作时先核实远端和差异，保留未提交草稿，不能直接 pull/rebase/reset 覆盖。

### 已有实现草稿

- Haven：gpt_work.py / gpt_work_store.py、私有工作路由及 Brain 转发、SQLite 请求/映射/事件/审批持久层、普通 GPT 互斥、账号变更及删除撤销、保存重试与原生历史核对。
- 独立 worker：固定版本构建、完整配套资源检查、私有控制协议、按窗口 UID 目录隔离、事件 journal、停止后代、原生数据卷和无推理 smoke.py；尚未做容器验收。
- Gateway：独立 WS-only 模型代理，沿用现有 SIWC 客户端与刷新锁，随机可撤销租约，HTTP fallback/零缓存/未知 usage/模型不匹配停止。
- Dashboard：useGptWork、独立 API、原生事件和审批卡片投影、独立工作窗口入口及模型/力度、默认关闭的召回、稳定 MCP 桥接与服务端 monitor。普通 useGptChat 仍拒绝 work。
- 两端 reference/architecture/README/ENV_VARS 已有草稿同步，仍须最终按维护契约核对；不能据此声称已部署。

### 已运行的检查，注意时点

- Dashboard 曾通过 `npm run build -- --webpack`。默认 Turbopack 不接受 worktree 外 node_modules 联接；Webpack 构建在沙箱外完成。该次构建之后还有代码修改，必须重跑最终构建。
- Dashboard 最近保存日志为 3 文件 / 49 测试通过；随后又修改审批、展示及部分准备逻辑并增补测试，最后一批尚未复跑。
- Haven 最近保存日志为新增生命周期 15 测试通过；随后补了审批原生类型校验和保存过程投影等，需复跑。
- Node 既有订阅回归曾为 120 通过 / 1 Windows 平台跳过；之后工作传输专项 7 项通过（真实本机合成 WS、早到帧、假授权轮换、零缓存、HTTP 阻断、模型不匹配）。没有真实 SIWC 推理。
- Python GPT 广回归跑到 85 项，失败 1 个模块导入：本机缺 pytest，test_gpt_agent_wake 未运行；不能写成全绿。
- Windows asyncio / 本机 WS 在受限沙箱会阻塞或 EACCES；既有成功结果是在允许本机回环的沙箱外运行，未修改系统设置。

### 下一窗口范围和必须补齐的验收

1. 先核实两实现目录、未提交差异和远端更新；做当前草稿的集中审查，不能把本窗口“写过代码”当作实现已经完整正确。
2. 核对 Linux 权限边界：当前 compose 的 supervisor caps 是 SETUID/SETGID/CHOWN/KILL。按窗口 0700 目录下，root supervisor 在缺 DAC 权限时的原生数据读取/永久删除及 smoke 检查尚未验证；需要定点确认并选择最小正确权限方案，不能直接声称隔离可用。
3. 检查 worker 停止所有后代、崩溃后 native resume/read、未知派发锁窗、保存失败只重试保存、过期/旧请求审批拒绝和永久删除的 profile 隔离；补齐实际发现的缺口。
4. 核对人设保留、召回默认关闭/打开后的顺序及去重、MCP 新开关与实时 allow/ask/deny、浏览器离开后服务端 monitor 续接、普通 GPT/CC/selfhost 回归。按最终代码重跑定向测试、文档契约检查和 Dashboard build。
5. 用户若允许继续并能启动 Docker Desktop Linux 引擎，再构建独立镜像，运行不联网、不推理、不挂正式数据的 smoke.py；核对固定程序和 code-mode host、developer 注入持久化、UID/环境隔离、三卷恢复及命令停止。上次 Docker daemon 不可用，用户随后要求暂停；不能反复重连或替用户启动 Docker。
6. 上述检查通过后再准备具体真实任务和预算，申请真实 SIWC 验收授权；真实验收通过前不能交付为可上线。commit/push、合并 main、正式部署均另需明确授权，Codex 不自行合并 main。

### 不得扩散的边界

- 不改普通 GPT 聊天、CC/selfhost 的产品行为；不接后台工作或工作唤醒，不重写滚动/缓存/唤醒旧逻辑。
- 不使用原实验剩余预算，不重置预算，不自动请求真实推理，不把真实 SIWC 授权或 Gateway 数据卷交给工具。
- 不覆盖两个资料仓库及实现 worktree 中已有未提交改动；不顺带提交日志或用户文件。
- OB Todo 仍未创建成功，不重试旧 404 插件。待办原句：接入 Codex App Server 作为 Dashboard 的独立 GPT 工作模式，保留普通聊天，完成前台工作、权限审批和会话恢复验收。

## 已确认的产品决定与授权

- GPT 工作模式使用成熟的 Codex App Server 执行循环；普通 GPT 聊天沿用现有 runner。
- 独立新建工作窗口。首版不做闲聊/工作中途切换或 CC/GPT 原生上下文互换。
- 首版完成前台工作：调查、文件修改、命令/测试、审批、停止、断线接回与重启恢复。不接后台自主改代码或工作模式主动唤醒。
- 保留协作者人设。自动记忆召回参考 CC，提供开关、默认关闭；MCP 配置与能力保留，并遵守现有开关和 allow/ask/deny。
- 缓存是继续运行的条件。首轮允许冷缓存；稳定前缀后续应命中却不命中时停止，不用 HTTP 回退或自动重试继续消耗。
- 用户明确要求：方案整理完成后，带提示词创建新聊天并直接执行。该授权覆盖本方案内的跨仓库实现，不必再次停下要求同一范围的批准。
- commit/push、合并、正式部署不在本次直接执行授权中；遵守全局 Git 确认规则与仓库 Codex 不合并 main 的规则。
- 本轮实验已结束，不延续或重置实验额度。新聊天可以完成离线实现、mock 测试和无推理容器检查；新增真实 SIWC 推理须另行说明预算并获得授权。

## 实验证据及边界

事实源：`projects/codex-siwc-probe-20261130/RESULT.json`。
原始记录：同目录 `run-1.jsonl`、`worker-run-1.jsonl`。复现脚本保留在该目录。

- 固定 Codex `0.171.0-alpha.13.2`、`gpt-5.6-sol`、low。
- 现有 SIWC access token 通过监督进程注入上游 WebSocket；Codex 子进程仅持有本地代理占位凭据。
- App Server 使用 stdio；模型推理使用 Responses WebSocket，provider 的 `supports_websockets=true`。
- 已有真实 `commandExecution`：`cat sample.txt`，exitCode 0，输出 `SYNTHETIC_VALUE=417`。
- 已有真实 `mcpToolCall`：synthetic/probe_echo，返回 `MCP_PROBE:735`，且独立 MCP 审计记录吻合。
- 补测工具续接两次输入合计 19,981 token，缓存 19,456，约 97.37%；同一 upstream socket，无 HTTP 回退。
- 两批累计 11 次请求（含 2 次预热）、90,133 输入、577 输出、85,248 缓存输入。没有超出 12 次/10 万输入上限。不把缓存比例换算成订阅额度节省。
- 初次安装漏提取 code-mode host，且初版停止条件漏拦工具宿主失败，造成额外失败后回复；已记录并修正。不能把第一批工具失败写成成功。
- 现有 Gateway 容器内 bubblewrap 不能创建 namespace。成功补测使用单独批准的 Docker 外部隔离：非 root、只读根、cap-drop ALL、无特权、无正式数据/代码挂载、无 Docker socket；临时读写区只放合成文件。
- 测试容器与临时公开二进制/依赖已清理。真实授权未刷新、未复制到执行容器、未输出；生产服务与配置未改。
- 未验证：真实项目编辑与测试、人机审批、动态召回、长任务、跨重启恢复、token 轮换、所有已配置 MCP、长间隔或大型上下文缓存稳定性。

## 推荐的正式架构

三层职责，不把自制模型/工具循环重新塞进 Dashboard：

1. Dashboard：窗口入口、请求控制、现有 SSE/工具/命令/文件卡片投影、批准和停止。
2. Haven/Gateway：现有 SIWC 授权唯一管理方；私有 worker 协议适配与模型传输代理；profile/session 隔离；工作请求状态、线程映射与最终聊天记录持久化。
3. 独立 Codex worker：固定版本 App Server、原生文件/命令工具与 MCP、原生历史/压缩。首版采用独立服务容器，不要求每次任务动态创建容器，也不把宿主 Docker socket 交给 Agent。

用户入口仍是 GPT 引擎 + 工作模式；内部运行时明确区分 `codex_app_server`。倾向保持 `engine=gpt_subscription` 并以 mode/runtime 区分，避免再添加一个无必要的产品引擎选项。事件/审计必须能识别运行时，不能混入普通聊天的活动请求或上下文。

执行隔离使用独立 worker 容器。主仓库只读，允许工作目录/工作树按授权可写；授权密文、加密密钥、Gateway 数据卷不得挂给工具进程。生产 worker 与临时实验的容器配置不能机械照搬，需把持久目录、工作目录和控制通道落实成可审查配置。

模型传输代理是透明传输与授权/审计边界，不负责 Agent 执行循环。使用当前有效 access token，复用既有刷新锁与账号状态，不建立第二份 refresh token 存储。worker 仅接收作用域受限、可撤销的代理身份，浏览器不得接触真实 SIWC token。

worker 控制接口不公开暴露，必须认证并由服务端绑定 profile/session/租约；不信任请求体自报归属。账号切换、断开与删除窗口时撤销对应租约并停止旧任务。MCP 凭据也只能交给对应执行域，不泄露其他 profile 的配置。

## 持久化与请求恢复

- Haven 保存窗口选择、模型/力度、自动召回开关、runtime 选择、profile/session -> 原生 Thread 的映射和工作请求状态。
- Codex 原生 thread/rollout 数据放专用持久卷，由运行时所有权隔离；Thread ID 本身不足以恢复。Haven 聊天正文继续作为用户可见聊天事实源。
- 工作请求需持久唯一 request_id，关联 native threadId/turnId、执行状态和保存状态，纳入现有会话互斥、删除、排空与重试约束。
- 分清：浏览器断线（只断订阅）、监督进程重连、App Server 重启、显式停止、保存重试。副作用执行未知时先核对原生状态，不重新 turn/start，更不能重新跑命令。
- 只有 Haven 严格保存成功才向浏览器发送成功 done。failed/interrupted 与已保存的部分结果保持可区分。
- 普通 GPT 聊天的逐次完整请求 snapshot/body_hash 审计不能假装直接覆盖 Codex 内部多次推理；为工作运行时建立真实证据投影，缺值显示未知。

## 人设、召回与 MCP

- 复用 `buildPersonaAppend` / 窗口人设组合；通过 `developerInstructions` 追加，保留 Codex 原生编程指令，不拿 CC preset 替换它。
- 自动召回开关默认关闭，参考 CC 的现有作用域与保存方式；关闭时不自动注入召回，但保留用户授权的主动 MCP 查询。
- 开启时，每轮召回以明确标记的参考内容追加到该 native Thread，再发送当轮用户请求；不要每次重建整段 Haven 聊天来覆盖 native 工具历史。
- `thread/inject_items` / 当前版本的 context 输入是候选接口。锁定所用二进制导出的 schema，验证 developer 条目接受、顺序、持久化和去重后实现，不把 main 分支文档字段直接当作该二进制已支持。
- MCP 复用配置、开关与权限语义；可通过受控桥接让现有 MCP 执行器继续负责权限，也可投影为 worker 的 MCP 配置，但模型/工具定义需稳定，关闭和权限变化必须实时生效。
- 首版不引入后台工作唤醒；不得因此修改普通 GPT 聊天已上线的主动唤醒行为。

## 交互与权限

- 复用 `ccChannel`、`turnBroadcast` 与聊天工具展示组件的产品形态；添加 Codex 专用协议适配，不把 Claude SDK 类型硬套给 Codex。
- 映射 command/file/MCP/plan/agentMessage、审批请求与结果；原生 itemId/turnId/RPC request id 分别保存，不混用。
- CC 的 `PreToolUse` / `canUseTool` 不能拦截 Codex。目录边界与“关键操作必须批准”要落实到 Codex policy/审批路由或可信执行边界。不能仅靠人设提示词或看到卡片就声称权限完成。
- 普通允许操作减少弹窗；关键操作沿用现有产品规则。防止客户端重新连接、租约切换后误批准旧请求。停止任务时取消待批准项。
- 冷启动可以无缓存；后续存在可复用前缀却返回零缓存时终止当前工作链路并显示原因。HTTP fallback 必须被明确阻断/报告；以实际模型请求和 usage 判断，不只检查配置 true。缺失 usage 为未知，不能显示 0% 或声称已通过缓存验收。
- 缓存停止与 token 刷新/原生恢复之间的关系需要测试：重连不等于缓存必然清零，也不承诺连接保留即稳定命中。采用保守可解释的规则，不隐式继续烧额度。

## 文件范围与实施顺序

以下新增名为建议，可按现有结构小幅调整；范围不变时由执行聊天自主决定，无需反复询问用户。

### 第一阶段：协议、持久化与 worker

Haven：
- 新增 `gpt_work.py` / `gpt_work_store.py`：请求生命周期、native 映射、归属、幂等及恢复。
- `gateway.py`：新增私有工作路由与现有窗口接口的最小扩展；普通 responses/chat runner 保持行为。
- `gateway_state.py`：仅处理命中的窗口设置/迁移；先精确定位，不把大文件全部通读。
- `integrations/gpt_subscription/`：通过已有授权管理器增加私有传输适配。普通 `websocket.mjs`、聊天 worker 不做行为重写。
- 新增独立 worker 目录与容器构建/启动配置，包含固定 Codex 版本、配套执行程序、持久卷、健康检查、资源限制、私有控制通道与停服收尾。不得只复制主 codex 二进制，遗漏 code-mode host/所需资源。
- 部署资料只给出新增 worker 的明确差异。仓库 compose 不等于当前线上配置，不恢复已经停用的 HAVEN_RELEASE_SHA 发布流程。

### 第二阶段：Dashboard 前台工作闭环

- 新增 `app/lib/gptWork/` 协议/事件/请求适配与 `app/api/cc-chat-gpt-work/route.ts`（或等价独立路由）。
- 新增 `app/cc/useGptWork.ts`，在 `useCcChat.ts` 中按 engine+mode 分流。保留 `useGptChat.ts` 的普通聊天请求契约和原 runner。
- `CcChatComposer.tsx`、`CcWindowSettings.tsx`、现有新建会话入口：允许 GPT 新建工作窗口、模型/力度选择、默认关闭的召回开关；移除仅针对新工作线路的禁止提示。
- `cc-session-settings`、共享类型与 Haven 窗口持久化：最小兼容扩展；不能让普通聊天路由接受 work 后悄悄按 chat 跑。
- `ccChannel.ts` / `cc/turnBroadcast.ts`：有针对性地抽取通用事件/审批包络或增加适配；保持 CC/selfhost/GPT chat 的既有行为与类型兼容。
- 动 UI 前完整读 `DESIGN.md`，复用 token/组件，优先手机界面；不扩散到其他面板或重设计整页。

### 第三阶段：验收、文档和可审查交付

- 先用 mock App Server/假 SIWC 传输覆盖协议与状态，不用真实推理反复开发。
- 持久层覆盖迁移重入、归属隔离、CAS/重复请求、未知派发结果、保存重试、删除/账号切换撤销。
- 覆盖审批接受/拒绝/过期/停止、断线接回、同一窗口互斥、进程重启后 resume、token 轮换后重连、HTTP fallback 阻断和零缓存停止。
- 覆盖默认召回关闭、开启后的注入顺序/去重/MCP 权限、普通聊天及 CC 路径回归。
- Dashboard 跑定向测试和维护契约要求的 build；涉及新共享契约再扩大回归。Haven 跑定向 Python/Node 测试。Windows 的符号链接 EPERM 限制按仓库要求报告，必要时在 Linux 合成环境核验。
- 离线检查通过后，真实验收任务为“调查 -> 修改指定测试项目文件 -> 运行测试 -> 展示结果”，另覆盖手机退出接回、审批和停止。真实推理预算与部署须到这时再具体申请，不现在预先索要。
- 回退：停用新工作入口/配置，仅停止独立 worker，保留原生数据与映射；原 chat/CC 继续运行。迁移必须兼容旧数据，不回滚正式数据到旧结构。
- 按维护契约同步两仓 reference、architecture、环境变量/部署 README、命中的共享组件约定；不把尚未实现方案写成现有系统事实。

## 下一聊天的仓库起点与边界

- Dashboard 当前资料位置：`projects/gpt-cache-settings-dashboard`，origin 为 `https://github.com/heyeovo/ob-dashboard2.git`。
- Haven 当前资料位置：`projects/gpt-cache-settings-haven`，origin 为 `https://github.com/heyeovo/Ombre-Brain-Haven.git`。
- 当前两仓均非干净主线：Dashboard `fix/gpt-cache-settings-audit` ahead 1，并有原 handoff/index 修改；Haven `fix/siwc-websocket-full` ahead 1、reference 已改。不能 stash/reset/覆盖或顺带提交这些改动。
- 新聊天先读两仓 AGENTS 与维护契约，核实远端最新 main。需要同步时 fetch；在独立实现目录/分支上工作。不得为了全局“切换前 pull”把当前脏分支强行拉取、变基或混入实现。
- 本交接和索引是本轮新增文档，尚未 commit/push。新聊天要显式读取当前绝对路径，不依赖远端已有该文件；实现目录需要携带时仅复制这份交接，不带其他脏改动。
- 不改普通 GPT 聊天、CC/selfhost 的产品行为；不重写普通聊天缓存/滚动/唤醒，不接本轮无关功能。
- OB Todo 创建尝试失败：插件指向旧 `zeabur.app/mcp` 返回 404；未获得 Todo ID。不要连续重试或声称已记录。待办原句：接入 Codex App Server 作为 Dashboard 的独立 GPT 工作模式，保留普通聊天，完成前台工作、权限审批和会话恢复验收。

## 官方依据

- https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server
- https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
- https://learn.chatgpt.com/docs/app-server
- https://github.com/openai/codex/tree/main/codex-rs/app-server

官方支持 SIWC env token、native Thread 与恢复；所选二进制的 WebSocket/工具链已有本次实测。正式使用时仍锁定版本并以该版本 schema 为准。
