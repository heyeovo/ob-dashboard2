# ob-dashboard2

Ombre Brain 记忆系统的前端 + cc 聊天引擎。Next.js 16 App Router + Tailwind CSS + TypeScript。和后端 Haven（相邻仓库 `Ombre-Brain-Haven`）一起部署在 VPS，由 Coolify 管理。手机是主要使用场景。

本仓库的项目入口是 `AGENTS.md`。Claude Code 通过 `CLAUDE.md` 的 `@AGENTS.md` 读取。Codex 从父目录或其他工作副本开始时，先核对实际工作目录、分支和本文件。技术细节按需查 `docs/reference.md`。

## 开工必读

| 什么时候 | 读什么 |
|---|---|
| 每个工作窗口 | 本文件 + `MAINTENANCE_CONTRACT.md`（改完怎么同步文档、待办记在哪） |
| 涉及 Haven | Haven 仓库的 `AGENTS.md` |
| 动页面 / 组件 / 布局 / 样式 / 交互 | `DESIGN.md` 完整读一遍 |
| 动 cc 聊天引擎 / 持久化 / 滚动窗口 / 唤醒 | `docs/reference.md`「cc 数据持久化契约」对应条目 |
| 找页面、API、环境变量 | `docs/reference.md`，先 Grep 再定点读 |
| 处理技术债或技术卡 | `TECH_DEBT.md` 顶部索引，再按卡号定点读 |

### 开工自检（CC 工作窗口）

状态以源头为准，不靠上个窗口转述。读完上表后跑一次，把结果和上个窗口的收尾清单对一下，有出入以源头为准：

```bash
for r in /workspace/dashboard /workspace/haven; do cd $r && git fetch -q --prune origin && echo "== $r" && git status -sb | head -5 && git log --oneline origin/main..HEAD && git branch -r --no-merged origin/main; done
```

- 本地有未推提交时问小羊是否推送。核对远端未合并分支的用途，区分待处理工作和刻意保留的备选（`try/…` 前缀）。Codex 分支不自动转给 CC 验收。
- `docs/handoff/README.md` 里 🔨 进行中 / 🔎 待验收的行
- `list_todos(domain="tech", done=false)`：顺手核对有没有其实已经做完的，做完就勾

## 文档地图

| 文档 | 职责 |
|---|---|
| `AGENTS.md` | 入口：必读清单、硬规矩 |
| `MAINTENANCE_CONTRACT.md` | 改动收尾流程、变更 → 文档同步表、待办分流 |
| `docs/reference.md` | 查表：环境变量、文件结构、API 特殊逻辑、cc 持久化契约 |
| `docs/architecture.md` | 详细实现：换窗 / 滚动 / 注入等机制说明 |
| `DESIGN.md` + `app/globals.css` | 设计规范与 Token |
| `TECH_DEBT.md` | 代码债务、刻意保留项、技术卡 |
| `docs/handoff/README.md` | 复杂交接与历史档案的状态索引，正文按需查阅 |

## 待办去哪

按 `MAINTENANCE_CONTRACT.md` 铁律 4、5 区分执行者。Codex 用本地工作笔记接续任务，未经明确授权不得访问 OB。CC 沿用 OB Todo，等待小羊实测等事项也要登记。

## 协作规范

### Codex

- 沿用用户全局协作准则。主窗口可以接续多个话题，由主助手划分任务、按需分工并统一验收。先讨论产品体验，目标和执行范围已确认就推进。只在需要小羊决定或授权时提问。
- 主助手和子 Agent 均遵守隐私与范围限制。排障优先核对可安全取得的证据。按维护契约验收、记录进度，不要求小羊转交任务或另开窗口。
- Windows 上若创建符号链接因 `EPERM` 失败，保留原测试和系统设置，记录受影响的用例。主助手在可用的 Linux 环境补验，无法补验时明确说明限制，不把跳过当作通过。

### Claude Code（CC）

- 沿用先讨论后动手的流程。高风险改动先列清单等确认，单文件小改可直接执行。只改约定范围，排障先问小羊，再按假设验证。
- 一个窗口处理一个问题，换窗前按「待办去哪」记录未完成事项。先搜索定位，再读有关片段。截短冗长输出，向小羊说明结论。

## Git 与部署

- CC 自己的活先在分支上做（`feat/…` / `fix/…`），commit 和 push 分支不用问；合并进 `main` 前报告改了什么，push `main` 的命令会弹批准卡，小羊点批准即同意上线。commit message 由 AI 拟
- 后台醒来的活只在 `/workspace/worktrees/<仓库>-<主题>` 的 worktree 分支里做，可以 push 分支，不碰 `main`（代码层面有拦，见 `docs/reference.md`「工作模式放行规则」）
- Codex 由主助手验收并提出提交建议。说明仓库、改动范围、提交说明、目标分支及上线影响，等小羊明确同意后才执行 commit 和 push。只提交获批内容，范围或目标变更需重新确认。推送功能分支后核对远端分支，合并或推送 `main` 上线须取得对应授权。子 Agent 不提交、不推送、不部署。
- push `main` 后 Coolify 自动部署：镜像构建先跑 `npm test` 再 build，测试失败则部署失败、旧容器继续服务；确认最新 deployment 对应目标 commit 且健康，未触发或失败时再手动 Redeploy
- 生产收到 SIGTERM/SIGINT 后旧容器排空，等进行中轮次及 Haven 写入结束后再退出（上限约 10 分钟）；Coolify Stop grace period 当前为 600 秒，必须大于 `DRAIN_TIMEOUT_MS` 并额外留出 20 秒停止收尾及退出余量，变量定义见 `docs/reference.md`。feature 分支 push 不等于已上线。
- 每次任务收尾主动告知是否需要上线
- 启动：`npm install` → `npm run dev`（localhost:3000）；同 Wi-Fi 的 iPhone 只读预览用 `npm run dev:iphone`（详见 README）；生产 `npm run build && npm run start`，VPS 用根目录 `Dockerfile`

## 设计与组件

GPT 回复异常统一复用消息内 GptNotice 卡片，保留保存核对操作。用户主动停止沿用原状态。

- 动 UI 前完整读 `DESIGN.md`。优先复用现有组件；颜色、边框、背景、圆角、阴影和动效必须用现有设计 Token，禁止硬编码或自行拼装重复组件。缺语义 Token 时先更新 `globals.css` 和 `DESIGN.md` 再用
- GPT 共享额度提示统一用 GptNotice，在手聊与主动唤醒中显示中文原因。仅确认保存时显示保存结果，保留保存核对入口。
- GPT 消息复用原 token 操作栏与明细样式，不另加来源/用量行；模型来源和上下文入口服从现有运行信息开关，token 服从 Token 开关。GPT 的输入估算、真实 token、耗时及未知值边界见 `docs/reference.md`「GPT 订阅聊天」。
- 字号只用 `DESIGN.md` 的命名档位类，不再写 `text-[Npx]`；标题、正文、小字各由独立系数缩放
- 移动端优先：新功能和样式调整先保证手机端体验
- 弹窗统一 `DetailPanel`（`mode="drawer"` 右侧滑入，`mode="modal"` 居中）；自己写的全屏浮层包 `BodyPortal` 挂到 body，否则会被底部 Tab 压住（见 `DESIGN.md`「层级」）
- 卡片统一 `Card`（variant: interactive / outline / ghost / empty）
- 言之通过 `send_image` 发来的图片统一用 `CcSentImage`，在工具条下直接显示、不随 Tools 折叠；复用聊天附件尺寸与清除占位，caption 用小字档。
- 房间的门牌与关门大门共用 `RoomDoor`；聊天成功 open 用 `RoomRevealCard` 原位显影（历史和减少动态效果不播），房间来访复用聊天折叠样式与 `CcToolDialog`，HTML 共用 `ArtifactPlayer` 沙箱。
- 手机子页面返回入口统一 `SubpageBackButton`（小圆形半透明玻璃、居中 SVG 箭头与不小于 44px 的点击范围），不要各页另画箭头；正文大标题随页面滚动，主页面顶栏保持固定
- 页面自写的加载 / 空状态早返回也必须撑满 `min-h-screen`；日记编辑与新增共用 `JournalDateField`，按北京时间显示并唤起系统日期时间选择。
- 主页与日回顾周条共用 `WeekCalendar` 和 `home-week-*` 样式，新增选中态不另画一套星期、日期或圆点。
- 记忆详情用共享 `BucketDetailDrawer`：正文卡片优先、固定八格底部操作栏；抹除与年轮删除均需三秒内两次点击，年轮可逐条编辑，相似记忆展开后才请求。抹除、年轮删除、跑团结束与模组删除的二次确认统一用 `useDoubleConfirm`。
- 桶正文原位编辑用 `BucketContentEditor`：视觉字号与阅读正文一致，短正文贴合高度、长正文内部滚动；只在正文编辑时开启 `DetailPanel` 的 `preserveHeight` / `keyboardAware`，其他抽屉默认行为不变。
- 记忆时间线的桶卡片标题右侧复用抽屉的 `bucket-state` 状态小框，显示所有已激活操作状态；记忆格不加状态小框。
- 导航：桌面 `SideRail`，手机 `BottomTabBar` 底部 5 Tab（主页 / 记忆库 / 聊天 / 工作台 / 设置），全站 `MobileShell` 包裹（挂载独立 `DeviceActivityReporter`，仅主屏 standalone 经登录 Cookie 上报我们家的可见/隐藏事件）；记忆库顶栏用共享 `MemoryViewSwitch` 薄玻璃药丸切换时间线 / 记忆格；手机点聊天 Tab 回 `/cc` 对话列表，session deep link 直接进聊天；主页抽屉「家里的其他房间」有游戏室 `/games`，跑团 `/trpg` 从这里进（以后剧情模式也放这里）；设置聚合页按常用、记忆与引擎、数据分组，外观在 `/settings/appearance`
- 全站外观由 `AppearanceProvider` 即时预览并保存到 Haven，`RainLayer` 在效果开启时挂载；背景图和配置均以 Haven 为事实源，`localStorage` 仅镜像缓存。固定导航外框可用玻璃模糊，长列表卡片和聊天气泡不逐项模糊
- Next.js 16 动态路由 params 是 Promise：`const { id } = await params`。这版 Next.js 有破坏性变更，写之前查 `node_modules/next/dist/docs/` 里的对应文档

- 本窗口设置的主动唤醒页签按当前线路复用 `CcAgentWakeSettings`；窗口与全局提示词入口共用 `WakePromptEditor`，按引擎分别保存。

## cc 数据持久化（硬规矩）

- 长期配置由 Haven 持久化，不得用 `process.cwd()`、`.data`、`/tmp` 或模块全局变量作唯一存储
- 进程内状态只用于允许丢失的运行态
- `localStorage` 只用于换设备后丢失也没关系的界面偏好
- 含密钥配置只能服务端读写，浏览器只接收掩码
- 新功能自查时写明数据属于哪一类、最终存在哪；不能先用临时文件上线再补持久化
- 具体契约（滚动 revision、唤醒、锁、Bark、窗口减负、闲聊/工作模式等）见 `docs/reference.md`
