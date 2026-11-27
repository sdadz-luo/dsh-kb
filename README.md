# dsh-kb

> 给 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的知识库插件：**会话开局索引注入 + 写库契约守卫 + `/kb` 命令与工具**。

把个人知识库（Obsidian vault / 纯 Markdown 目录）接进 AI 编程助手里，通常要自己拼三样东西：一个扫目录生成索引的脚本、一条 git 钩子、一句「写库前先读契约」的自觉。**dsh-kb 把它们收进一个插件**：每个会话开局有一份库索引，写库前不读契约会被硬拦，库的现状与结构校验都是一条命令/工具。

## 特性

| 能力 | 说明 |
|---|---|
| **索引注入** | 每个 agent 实例（新会话 / 恢复 / 清空 / 压缩后重建）的第一次装配时注入一次 `<kb-context>`：设备档案、知识域篇数与子目录分布、经验/模块计数、待整理草稿、最近提交与未提交数。**立场是开局快照，会话内不刷新**——要当前状态用 `kb_status`，要内容用 `kb search` |
| **写库守卫** | `ctx.tools.guard()` 同步硬拦截：本会话没读过库根契约时，`write` / `edit` / shell 写正式目录一律拒绝，错误里给出可照抄的 `read` 指令 |
| **已读标记** | 成功 `read` 契约后本会话放行；标记落 `$DSH_HOME/kb-contract/`，7 天 TTL（**读取时强制校验过期**），DSH 重启仍有效；`/kb forget` 可手动清除 |
| **草稿豁免** | `笔记/` 等草稿区免读契约（随手记不该先付一遍规则成本） |
| **`/kb` 命令** | `status` / `check` / `contract` / `forget`，UI 直出、不进模型消息 |
| **模型工具** | `kb_status`（库现状，省多次 Read/Glob）、`kb_check`（跑知识库自己的 `check.py` 并结构化输出） |
| **MCP 写工具隐藏** | 可选：按 agent 隐藏 `mcp__basic-memory__write_*` 等写工具，落实「只直接写 md」的契约 |

## 它怎么工作

全部通过 DSH 公开插件接缝实现，没有补丁、没有外部脚本、没有后台进程：

```
                 ┌──────────────── DSH 会话 ────────────────┐
 agent/pre-step ─┤ 每个 agent 实例首次装配：扫描 → 渲染 → 注入 <kb-context>
 tools/result   ─┤ 观察到 read 库根契约 → 写本会话标记
 ctx.tools.guard┤ 未读契约时拒绝 write/edit/shell 写正式目录
 commands       ─┤ /kb status | check | contract | forget
 tools          ─┘ kb_status / kb_check
                 └───────────────────┬──────────────────────┘
                                     │ 只读（+ 标记文件）
                                     ▼
                    知识库 vault：设备/ 知识/ 经验/ 模块/ 笔记/ 知识库规则/
```

- **注入**是 user-role 消息，`source.kind = plugin:dsh-kb`、`form: notice`，与 DSH 自己的上下文行同款折叠展示。每个 agent 实例只注入一次；恢复会话、清空、压缩后重建的实例会各自再拿一份开局快照（与 Claude Code 的 SessionStart 钩子语义一致），旧块留在历史里不动前缀。
- **扫描**只读文件头（frontmatter `updated:`）与目录结构，不读笔记正文。
- **守卫**是单调的：登记后任何后续监听器都无法把拒绝改回允许；同时**fail-open**——守卫自身异常或标记目录不可写时放行，避免把正常写入永久锁死。
- **只读原则**：除 `$DSH_HOME/kb-contract/` 下的标记文件外，插件不写任何磁盘位置，不改 git，不动知识库内容。

## 安装

要求 DSH 0.2.x（在 0.2.1-rc.2 上开发），Node.js ≥ 22.19。

### 用户级安装（CLI 可用时）

```bash
dsh plugin --profile <你的 profile> add dsh-kb
```

从源码安装（本包未发布 npm 时）：

```bash
npm pack
dsh plugin --profile <profile> add file:/absolute/path/dsh-kb-0.1.5.tgz
```

### DSH Desktop（应用运行中会拒绝 CLI）

Desktop 的 profile 由 Electron 应用托管，应用运行时 `dsh plugin` 会报
`profile "desktop" is managed exclusively by the Electron application`。两种做法：

1. 关掉应用后从外部终端执行 `dsh plugin ... add`（或在应用内插件管理界面安装）；
2. 或按插件等价的手工步骤安装（真实目录，不能用 junction / `link:`）：
   - 把包解包到 `<DSH_HOME>/profiles/<profile>/node_modules/dsh-kb`
   - `<profile>/package.json` 的 `dependencies` 加 `"dsh-kb": "file:<tgz 绝对路径>"`
   - 同一文件的 `dsh.profile.bundles` 数组加 `"dsh-kb"`
   - 重启应用

> Desktop 构建**不加载** `link:` / junction 形式的插件依赖，必须是真实目录。

## 配置

写在目标 profile 的 `cordis.patch.yml`（bundle 层只登记插件行，库路径是机器相关的，放这里）：

```yaml
- id: dsh-kb
  config:
    vaultRoot: 'D:\knowledge_base\knowledge_base'
    pythonPath: 'D:\Anaconda\python.exe'   # 跑 check.py 的解释器
    hideMcpWriteTools: true
```

`vaultRoot` 为空时插件**保持惰性**（只打一条 warn），不会报错、不会影响 DSH 启动。

| 字段 | 默认 | 说明 |
|---|---|---|
| `vaultRoot` | `""` | 库根绝对路径；空 = 插件不生效 |
| `injectContext` | `true` | 是否注入 `<kb-context>` |
| `guardWrites` | `true` | 写入守卫总开关 |
| `guardShell` | `true` | 是否连 shell 通道一起守 |
| `hideMcpWriteTools` | `false` | 是否按 agent 隐藏 MCP 写工具 |
| `includeSubagents` | `false` | 子 agent 会话是否也注入索引（守卫始终生效） |
| `includeGitInfo` | `true` | 索引是否带最近提交 / 未提交数 |
| `contractFile` | `CLAUDE.md` | 库根契约（库内相对路径） |
| `draftDir` | `笔记` | 免读契约的草稿区 |
| `maintenanceFile` | `知识库规则/维护细则.md` | 拒绝文案里点名的第二份必读 |
| `protocolFile` | `知识库规则/检索协议.md` | 查库协议（索引里的指针） |
| `checkScript` | `知识库规则/check.py` | 结构校验脚本 |
| `pythonPath` | `python` | 跑 `check.py` 的解释器 |
| `mcpServerName` | `basic-memory` | 隐藏写工具时匹配的 MCP server 名 |
| `maxBytes` | `6144` | 单次索引注入的字节上限（超了逐级降级：去子目录 → 去 git 行 → 截断） |
| `checkTimeoutMs` | `60000` | `check.py` 超时 |

所有 `*File` / `draftDir` 都是**库内相对路径**，校验规则：绝对路径、`..`、`.` 段、空段（含结尾斜杠）一律拒绝——`draftDir: "."` 这类写法会让整个库变成豁免区，属于必须挡住的配置陷阱。

## 命令与工具

| 入口 | 用途 |
|---|---|
| `/kb status` | 库现状（设备、域、篇数、草稿、最近提交、本会话是否已读契约、**能力自检**：命令/工具/MCP 隐藏是否生效） |
| `/kb check` | 跑 `check.py`，给 ❌/⚠️/📋 计数与明细 |
| `/kb contract` | 契约路径、草稿区、本会话已读状态 |
| `/kb forget` | 清除本会话的已读标记，下次写库重新要求读契约 |
| 工具 `kb_status` | 同 `/kb status` 的结构化文本，模型可直接调用 |
| 工具 `kb_check` | 同 `/kb check`；`strict: true` 时警告也算失败（与 pre-commit 一致） |

## 设计原则

1. **宁可漏，不误伤**：守卫任何内部异常都放行；标记系统不可用也放行。守卫失效的代价是少一次提醒，错误拦截的代价是正常干活被卡住。
2. **草稿优先**：随手记必须随手就能写，所以草稿区免读契约；规则成本推迟到「归位」时付。
3. **只读知识库**：插件不替用户写库；写库路径、模板、MOC 登记仍由知识库自己的契约与流程约束。
4. **零运行时依赖**：`lib/` 只用 Node 内置模块 + DSH 的 `dsh-llm` / `dsh-home-paths` / `schemastery`，不引入第三方包。
5. **索引只注入一次**：每个 agent 实例开局注入一份快照，之后不再刷新——索引是态势感知与指针，不是运行时状态；要新鲜数据用 `kb_status` / `kb search` 现查。会话内不追加尾部块，前缀从头到尾稳定，KV cache 全程可复用。
6. **相对路径按全部候选会话目录检查**：会话的头字段 `cwd` 在 `working_directory` 切换后不会更新，所以相对路径会分别对「头字段 cwd / `workingDirectory` 投影 / 进程目录」解析，**任一**落入正式目录即拒绝；判不准时偏向拦截（读一次契约即可恢复）。

## 验收记录

### 0.1.5 — 2026-11-04（单测 + 冒烟已过，活体待重装）

| 类别 | 检查 | 结果 |
|---|---|---|
| 单测 | `node --test`（72 例） | ✅ 0 失败 |
| 渲染 | 一次性快照文案、`kb search` 指针、确定性渲染 | ✅ 单测覆盖 |
| 注入位置 | `insertAfterClaimed`：永远排在已认领消息之后 | ✅ 单测覆盖 |
| 扫描 | 真实库冒烟：5 设备 / 7 域 30 篇 / 经验 17 / 模块 8 / 待整理 0 / `a16a265` | ✅ |
| 活体 | 新会话只出现 1 条 `<kb-context>`、第二步起不再出现；恢复/压缩各补 1 次；`/kb refresh` 不存在；守卫与 `/kb status`、`kb_check` 正常 | ⏳ 重装后按 [AGENTS.md](AGENTS.md#验收记录与活体回归) 的清单执行 |

### 0.1.2 — 2026-10-22（历史记录）

在 **DSH Desktop 0.2.1-rc.2**（Windows 11 / Node 26）上对 **0.1.2** 做了单测 + 实机验收：

| 类别 | 检查 | 结果 |
|---|---|---|
| 单测 | `node --test`（58 例） | ✅ 0 失败 |
| 注入 | 会话上下文出现 `<kb-context>`，篇数与库一致 | ✅ |
| 注入 | 库变更（新建/删除草稿）后自动重发，提交号与未提交数同步 | ✅（0.1.5 起改为每实例一次，不再随库变更重发） |
| 守卫 | 未读契约写正式目录（绝对路径）被拒，错误里给出 `read` 指令 | ✅ |
| 守卫 | 读契约后同一写入放行 | ✅ |
| 守卫 | 草稿区写入始终放行（含相对路径） | ✅ |
| 守卫 | shell 写正式目录（`Set-Content`、`robocopy`）被拒 | ✅ |
| 守卫 | 会话切到库根后，相对路径写正式目录被拒 | ✅ |
| 守卫 | `git -C '<库根>' clean -fdn` 被拒；只读的 `git stash list` 放行 | ✅ |
| 标记 | 标记改成 30 天前后写库被拒，过期标记文件被删除 | ✅ |
| 命令 | `/kb status`（能力自检三项正常）、`/kb check` | ✅ |
| 工具 | `kb_status` / `kb_check` 已注册（由 `/kb status` 的能力自检确认） | ✅ |

> **插件 JS 不会热重载**：升级版本后必须重启 DSH 才生效；`cordis.patch.yml` 的配置是热生效的。
> 复现这些检查的安全探针与清理步骤见 [AGENTS.md](AGENTS.md#验收记录与活体回归)。

## 已知限制

- **shell 识别是启发式**：认明确的写盘动词（`Set-Content`、`Copy-Item`、`rm`、`robocopy`、`xcopy` 等）、真正写文件的重定向，以及会改写工作树的 `git` 子命令（`checkout/restore/reset/clean/rm/mv/revert/cherry-pick/am/switch/apply/stash`，`git apply --check` 与 `stash list|show` 除外；`git -C '<路径>'` 这种带引号写法也能识别）。引号内字面量、`2>&1`、`/dev/null`、`NUL` 不算写；先 `cd` 进库再写相对路径这类无法可靠抽取落点的形态会**漏判**。
- **守卫是减速带，不是沙箱**：解释器内写盘（`python -c "open(...).write()"`、`node -e ...`）原理上无法通过命令行识别，必被放行。真正的边界是知识库自己的契约与提交质检。
- **只认 `read` 工具读契约**：`pwsh cat CLAUDE.md` 不触发标记（避免做 shell 语法分析）。
- **索引是概览**：不含笔记正文；且只是**会话开局的快照**，会话内不刷新。要当前状态用 `kb_status`（实时扫描），要内容用 `kb search`（检索本身实时）。
- **子 agent 不注入索引**，但守卫对子 agent 同样生效。

## 开发

```bash
node --test          # 72 个单测：路径 / shell 启发式（含 git、robocopy）/ 守卫决策（相对路径 + 多候选目录）/ 配置校验 / 渲染预算与确定性 / 注入位置 / 扫描 / check.py 解析 / 标记 TTL
```

`lib/` 里除 `index.js` 外都是纯逻辑模块（只依赖 `node:*`），可以不启动 DSH 直接单测。改守卫逻辑后建议按 [AGENTS.md](AGENTS.md#验收记录与活体回归) 的活体回归清单跑一遍。对真实 vault 冒烟：

```bash
node -e "import('./lib/scan.js').then(async m => { const x = await m.scanVault({ vaultRoot: process.argv[1], draftDir: '笔记', includeGitInfo: true }); console.log(x.devices.length, x.domains.length, x.experience, x.modules, x.drafts.count, x.git); })" "D:\\knowledge_base\\knowledge_base"
```

结构与不变量见 [AGENTS.md](AGENTS.md)。

## 许可

[MIT](LICENSE)
