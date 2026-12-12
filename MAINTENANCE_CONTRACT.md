# 维护契约（Maintenance Contract）

> **给 AI 看的**。每个工作窗口开工时和当前仓库 `AGENTS.md` 一起读；每次代码改动收尾时，按「变更 → 同步表」确认哪些文档要更新，再算完成。
>
> 铁律：
> 1. **一份事实只写一处。** 同一件事不要在两个文档里各写一份，否则必然对不齐。
> 2. **文档是交付物的一部分，不是可选项。** 改完代码没同步文档 = 没改完。
> 3. **只同步命中的行。** 没动的东西不顺手改。
> 4. **先区分执行者，再记录待办。** Codex 主助手把已定下一步及等待事项记入本地工作笔记。未经小羊明确授权，主助手和子 Agent 不得调用 OB 工具，也不得通过其他途径访问私人记忆或待办。不要要求小羊代录。CC 继续用 OB Todo 记录功能和等待事项，每条一句话。技术债和需要细节的技术卡写入 Dashboard 的 `TECH_DEBT.md` 并更新索引。CC 在卡片中关联 Todo ID，闲聊时先记 Todo，工作窗口再补卡。Codex 不为补 ID 访问 OB。
> 5. **OB Todo 由小羊和 CC 按原流程维护。** 小羊可直接在前端勾选。CC 完成后及时调用 `set_todo_done`，以后遇到已完成但技术卡或交接索引未归档的事项，补齐归档。Codex 的交付不依赖 OB 状态或 CC 复核。

---

## 一、变更 → 同步表

### dashboard（ob-dashboard2）

| 你改了什么 | 必须同步 | 说明 |
|---|---|---|
| 新增 / 删除 / 改名页面（`app/*/page.tsx`） | dashboard `docs/reference.md`「文件结构速查」 | 页面表 = 导航真相，漏了新窗口就找不到页；`tests/reference-pages.test.ts` 会拦漏登记的页面目录 |
| 改导航结构（`SideRail` / `BottomTabBar` / 设置聚合页） | dashboard `AGENTS.md`「设计与组件」导航条 | |
| 新增 / 改有特殊逻辑的 API route | dashboard `docs/reference.md`「文件结构速查」`app/api` 行 | 纯透传的不写 |
| 新增 / 改共享组件 | dashboard `AGENTS.md`「设计与组件」 | 只写统一约定，不列全部组件 |
| 改 cc 引擎 / 持久化 / 滚动 / 唤醒契约 | dashboard `docs/reference.md`「cc 数据持久化契约」 | 机制说明较长的放 `docs/architecture.md` |
| 改协作 / git / 部署规矩 | 对应仓库 `AGENTS.md` | |
| 改设计 token / 配色 / 圆角 / 间距 | `DESIGN.md` + `globals.css` | |
| 新增 cc 数据 / 配置 / 用户开关 | 先查 `AGENTS.md`「cc 数据持久化规则」→ 判断存 Haven 还是浏览器 | 含密钥只能服务端读写 |
| 想做但这次不做的功能 / 活 | 按铁律 4 记录 | 技术细节另开卡，避免重复记录 |
| 需要跨窗口接续的复杂工作 | 对应 `HANDOFF-*.md` + `docs/handoff/README.md` 登记 | 写清现状、已定决定、范围边界、下一步和验收方法，完成后在索引标记归档 |
| 代码层面的遗留 / 风险 / 刻意保留项 | `TECH_DEBT.md` | 记录影响、暂不处理原因和未来处理条件 |
| 关闭以前记录过的卡 | 从 `TECH_DEBT.md` 移到 `docs/tech-debt-archive.md`，索引删掉对应行 | 附关闭日期，关联 Todo 按铁律 5 处理 |

### Haven（Ombre-Brain-Haven）

| 你改了什么 | 必须同步 | 说明 |
|---|---|---|
| 新增 / 改后端模块 | Haven `docs/reference.md`「核心模块」表 | |
| 新增 / 改 REST 路由 | Haven `docs/reference.md`「REST API」分组 | 全量以代码为准，用 `grep -oE "@mcp\.custom_route\(\"[^\"]*\"" server.py` 实时核对；Haven `tests/test_reference_routes.py` 会拦代码块里写了但不存在的路由或方法 |
| 改环境变量 / 启动 / 部署 | `ENV_VARS.md` + `README.md`「部署」 | 环境变量只写一份在 ENV_VARS，别复制进 reference / AGENTS |
| 改行为 / 记忆逻辑 / 影响外部接入 | `README.md`（系统级总览） | |
| 改给 Claude / ChatGPT 用的行为指引 | `CLAUDE_PROMPT.md` + `docs/Tool Guide.md` | 改行为后同步，否则外部接入用的是旧指引 |
| 改 cc 持久化 / 表结构 | Haven `docs/reference.md`「cc 持久化（Haven 侧）」节 | |
| 改合并 / 评分 / 召回算法 | Haven `docs/reference.md`「关键实现细节」对应节；召回链路同步 `docs/recall-pipeline.md` | |

### 跨仓库

| 场景 | 要动的 |
|---|---|
| 后端接口改了，前端调用方跟着改 | dashboard `docs/reference.md`「文件结构速查」`app/api` 行 + Haven `docs/reference.md`「REST API」 |
| 跨仓库功能想做 / 完成 | 待办按铁律 4、5 处理，完成事实按上表同步两端对应文档 |
| 跨仓库代码遗留新增 / 关闭 | `TECH_DEBT.md` 新增卡 / 移入归档 |

---

## 二、执行与收尾

1. **明确范围。** 按 Dashboard `AGENTS.md`「协作规范」中对应角色的约定执行。Codex 主助手在开工时确定范围、边界和完成标准，已确认的事项不重复请示。
2. **按改动验收。** 纯文档改动检查差异、引用及规则一致性即可。Dashboard 代码改动执行 `npm run build`，Haven 代码改动按 Haven `AGENTS.md` 做对应测试。涉及两端时分别覆盖受影响部分。
3. **检查影响。** 新增代码文件确认有实际引用，删除文件检查无残留引用。共享核心、持久化和部署改动覆盖相应风险。主助手复核已有证据，同一版本和条件下不重复验证。出现失败、关键证据不足或条件变更时再补查。
4. **同步文档。** 只处理第一节命中的行，按铁律 4、5 记录进度或待办。交接文档只用于确需接续的复杂工作。
5. **交付结论。** 区分本地完成、可推分支、可上线和已上线。说明影响交付的限制及是否需要上线。推分支不以完成所有上线前检查为前提。
6. **提交和推送。** 按 Dashboard `AGENTS.md`「Git 与部署」区分 Codex、CC 和后台任务权限。提交说明由助手拟定。
7. **确认部署**：Dashboard push `main` 后由Coolify自动部署；Haven同样按用户确认的现行流程推送`main`触发原有自动部署，无需重复询问构建来源（见Haven `AGENTS.md`）。线上已不再使用`HAVEN_RELEASE_SHA`选择版本，不要求用户查看或更新它，不沿用旧的`deploy-haven`更新SHA步骤。确认最新deployment采用目标版本且健康，未触发或失败时再按实际配置处理。

---

## 三、长期维护

- 主窗口的讨论可以延续。每件事分别核对范围、验收结果和提交内容，不能夹带其他工作。CC 的换窗习惯按 Dashboard `AGENTS.md` 执行。
- 换窗前保存未完事项，按第一节处理复杂交接。历史交接记录只用于追溯，分支、版本和部署状态按需核实。
- 刻意保留的回退代码在文件头注明用途，避免误删。域名、端口、环境变量等长期事实写入对应正式文档。

---

## 四、跨仓库文档地图（定位用）

### ob-dashboard2（前端，VPS / Coolify）
| 文档 | 职责 |
|---|---|
| `AGENTS.md` | 入口：开工必读、协作 / git / 部署 / 设计 / 持久化硬规矩 |
| `CLAUDE.md` | 只有一行 `@AGENTS.md`，不放内容 |
| `MAINTENANCE_CONTRACT.md` | **本文件**：维护契约 |
| `docs/reference.md` | 查表：环境变量、文件结构、API 特殊逻辑、cc 持久化契约 |
| `docs/architecture.md` | 详细实现机制 |
| `TECH_DEBT.md` | 开着的代码债务 / 刻意保留项 / 技术卡，顶部索引 |
| `docs/tech-debt-archive.md` | 已关闭的卡 |
| `docs/handoff/README.md` | 复杂交接与历史档案的状态索引 |
| `DESIGN.md` | 设计 token 规范 |

### Ombre-Brain-Haven（后端，VPS / Coolify）
| 文档 | 职责 |
|---|---|
| `README.md` | 系统级总览 / 架构 / 部署 / 客户端接入（**系统事实源**） |
| `AGENTS.md` | 入口：开工必读、持久化 / 发布硬规矩 |
| `CLAUDE.md` | 只有一行 `@AGENTS.md`，不放内容 |
| `docs/reference.md` | 查表：模块 / 配置 / REST 路由 / 实现细节 / 调试命令 |
| `docs/recall-pipeline.md` | 召回链路架构 |
| `docs/memory-system-roadmap.md` | 记忆系统运行基线与后续方向 |
| `ENV_VARS.md` | 环境变量唯一清单 |
| `CLAUDE_PROMPT.md` | 给 Claude/ChatGPT 的行为指引 |
| `docs/Tool Guide.md` | 粘贴给外部平台的工具指南 |
| `docs/memory-layer-contract.md` | 记忆层契约 |
| `docs/handoff/README.md` | 复杂交接与历史档案的状态索引 |
| `docs/operations/` | 运维手册（如 VPS 备份） |
| `docs/archive/` | 已归档的旧文档（Zeabur 部署、INTERNALS、BEHAVIOR_SPEC、合并规则），只作追溯 |

### 记忆库（OB记忆系统/）
| 文档 | 职责 |
|---|---|
| `代码侧速查手册.md` | 我想干什么 → 去哪改 |
| `部署速查.md` | 部署精确步骤 |
| `调试速查.md` | 出问题怎么查 |
| `链路优化清单.md` | 已知未修坑（P0/P1/P2） |
