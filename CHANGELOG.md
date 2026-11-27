# Changelog

## 0.1.5 — 2026-11-04

索引注入从「每步扫描、内容变化才重发」改为**每个 agent 实例首次装配时注入一次**；会话内不再刷新，也就不再需要扫描缓存、去重与恢复回填。

### 变更

- **一次性注入**：`agent/pre-step` 只在该 agent 实例第一次装配时注入 `<kb-context>`，之后不再检查、不再重发。新会话、恢复会话、清空、压缩都会新建实例，各自拿到一份新的开局快照；旧块留在历史里（append-only），前缀始终稳定。
- **索引定位改为「开局快照」**：块头写明「每次会话开始注入一次；之后不再刷新」，用法段加一条「要当前状态用 `kb_status`、要内容用 `kb search`」，避免模型把旧计数当现值。
- **删除会话内刷新链路**：`fs/observed` 监听、15s 扫描缓存（`refreshIntervalMs`）、内容 sha1 去重、`/kb refresh` 子命令、`session.snapshotEvents()` 恢复回填全部移除。扫描只在注入、`/kb status`、`kb_status` 时按需进行。
- **恢复去重不再依赖弃用 API**：0.1.4 及以前靠 `session.snapshotEvents()` 判断「恢复的会话已发过索引」，该 API 已被上游标记弃用；现在按 agent 实例记账，该依赖整个删掉（恢复/压缩会各补一次注入，与 Claude Code SessionStart 钩子语义一致）。
- **注入位置抽成纯函数**：`lib/inject.js` 的 `insertAfterClaimed()`，配单测锁定「永远排在已认领消息之后」这一前缀安全不变量。
- **改写 pre-step 决策时 spread 原 decision**：`return { ...decision, messages }`，保住 `startsRequestSeries` 等字段（此前会被丢掉）。
- **注入文案与检索协议对齐**：查库指针不再写死「未挂 basic-memory MCP、字面检索走 Grep / Glob / Read」（该 MCP 已于 2026-11 卸载，且检索协议 2026-11-01 已改为 `kb search` 第一入口）；改为「按 `知识库规则/检索协议.md`，第一入口 `kb search`，无 kb CLI 时退回字面检索」。
- **删除 MCP 可见性探测**：渲染不再依赖 `mcpServerName`（`hideMcpWriteTools` 仍用它隐藏写工具）。`renderContext` 返回值去掉 `digest`。

### 验证

- 单测 72/72 通过（新增 `test/inject.test.mjs` 4 例；渲染测试改为校验一次性快照文案与确定性渲染）。
- 对真实库冒烟：扫描数字与库一致（5 设备 / 7 域 30 篇 / 经验 17 / 模块 8 / 待整理 0 / 提交 a16a265）。
- 活体验收待重装后执行（清单见 README「验收记录」）：新会话只出现 1 条 `<kb-context>`、第二步起不再出现；恢复会话各注入 1 次；`/kb refresh` 已不存在；守卫与 `/kb status`、`kb_check` 不受影响。

## 0.1.4 — 2026-10-23

注入文案改为**随 MCP 可用性渲染**：`<kb-context>` 的「查库」指针不再无条件写「优先 basic-memory MCP」。

### 变更

- **指针按实际可见工具渲染**：`buildContext` / `renderContext` 新增 `mcpName` 选项，`compose()` 用
  `ctx.tools.schemas(agent)` 判断配置的 server 是否真的挂载——可见则写
  `优先 <name> MCP（mcp__<name>__*）`，不可见则改指向 `知识库规则/检索协议.md` 的
  「工具可用性分叉」（字面检索 `Grep` / `Glob` / `Read`）。背景：2026-10-23 起 DSH 侧为精简
  工具 schema 卸掉 basic-memory MCP，旧文案会把 agent 指向不存在的工具。

### 验证

- 新增 2 条渲染单测：有/无 MCP 两种指针文案，且 `renderContext` 在各降级层级保持同一判定。
- 活体待重启后验收：新会话 `<kb-context>` 的「查库」行应指向「工具可用性分叉」。

## 0.1.3 — 2026-10-22

修复 MCP 写工具隐藏的时序缺陷：隐藏时机从「会话首次 step 边界」改为「agent 创建即应用 + 每步按可见性幂等补应用」。

### 修复

- **恢复会话后写工具重新可见**：恢复/重开会话会新建 agent，旧 agent 的 `restrict` 层随其作用域销毁，而 `hiddenApplied` 按 session 记的「已应用」标记让新 agent 跳过隐藏 → 首个请求工具集回到 202（含 6 个写工具），下一步才又变回 196。两次工具集变化让提示词前缀各失效一次（实测 24 万上下文时单次约 24 万 tokens）。现在按「当前可见的写工具」判定，并在 `agent/created` 时立即应用，恢复后的首个请求就是 196。
- **新会话首个请求也带着这 6 个写工具**：`agent/pre-step` 在工具装配之后才执行，隐藏只能从第二步生效；`agent/created` 早于首次装配，因此首个请求即可用受限工具集（省掉一次工具集变化）。

### 验证

- 单测 58 → 65（新增 `test/hide.test.mjs`：写工具匹配 / 只读工具保留 / 其他 server 忽略 / 自定义 server 名 / 非法输入 / deny 顺序与空集）
- 活体（2026-10-23 00:20，0.1.3 装进 profile 后由 HMR 热替换）：新建 agent（子代理）首个 `request/header` 即 190 个工具、写工具 0 个，且后续请求无 header 变更事件（升级前同会话首轮是 202→196，并留下 6 条 `tool-removal`）。主会话既有 agent 的 `restrict` 层在热替换后仍生效，工具集无抖动。
- 未单独活测「恢复会话」：其路径与新建 agent 相同（都走 `agent/created`），按可见性判定，无 per-session 标记。

## 0.1.2 — 2026-10-22

0.1.1 重启后的**活体测试**发现并修复了两个残留缺口（都是"单测没覆盖到的真实运行形态"）。

### 修复

- **相对路径在"切过目录"的会话里仍可绕过**：`session.header.cwd` 只在会话创建时写入，`working_directory` 切换后仍是旧值，守卫按旧值解析相对路径就会判成"库外"。现在取「头字段 cwd + `workingDirectory` 投影 + 进程目录」三个候选，对每个候选解析，**任一**落入正式目录即拒绝（判不准时偏向拦截，读一次契约即可恢复）。
- **`git -C '<路径>'` 写法漏判**：旧解析先 `stripQuoted` 再按空白切词，引号里的路径被抹掉后 `-C` 会把后面的子命令当成路径值吞掉，导致 `git -C 'D:\kb\vault' clean -fdn` 被放行（活体实验实测）。改为**先按引号切词**再去引号，`-C <路径> <子命令>` 正确识别；`git stash list` 等只读变体仍放行。

### 验证

- 单测 55 → 58（新增多候选目录、带引号 `-C` 两组回归）
- 活体：0.1.1 下 `git -C '…' clean -fdn` 放行、库内相对写入放行；修复后探针全部按预期拒绝/放行
- **0.1.2 重启后实机复测全部通过**（2026-10-22，DSH Desktop 0.2.1-rc.2）：TTL 过期标记被删且拒写、库根相对路径拒写、`git -C '<库根>' clean -fdn` 拒写、草稿区相对写入放行、索引随库变更实时重发；`/kb status` 的能力自检确认 `/kb` 命令与 `kb_status`/`kb_check` 均已注册，`/kb check` 正常返回。验收清单与复现方法见 README「验收记录」与 AGENTS.md「验收记录与活体回归」。

## 0.1.1 — 2026-10-22

代码审查后的修复版。修掉三个真实缺陷，并把守卫的覆盖率与可观测性补上。

### 修复

- **相对路径绕过**：守卫对 `write` / `edit` 只用原值做包含判断，而 DSH 会把相对 `file_path` 解析到会话工作目录——会话在库内时写 `知识/a.md` 可绕过拦截。现在先按 `session.header.cwd` 解析再判定（shell 的相对 `workdir` 同理）。
- **`draftDir: "."` 静默失效**：配置校验只拦 `..` 与绝对路径，`.` 会让 `join(vault, ".")` 等于库根，整库变成豁免区。现在 `.` / 空段 / 结尾斜杠 / 绝对路径一律拒绝（新增 `lib/config.js`）。
- **标记 TTL 不生效**：TTL 只在写标记时清扫，读取不校验，30 天前的标记照样放行。现在 `has()` 读取时 stat 判过期并删除，7 天 TTL 名副其实。

### 改进

- **shell 覆盖**：新增会改写工作树的 `git` 子命令（`checkout/restore/reset/clean/rm/mv/revert/cherry-pick/am/switch/apply/stash`，`apply --check` 与 `stash list|show` 除外）与 `robocopy` / `xcopy`；解释器内写盘（`python -c`、`node -e`）确认为不可覆盖边界，写入文档。
- **注册隔离**：五个接缝逐个 try/catch + `logger.error`，一个失败不连坐其余；注册结果通过 `/kb status` 的能力自检可见。
- **MCP 隐藏重试有上限**：失败最多重试 3 次并只记两条日志，不再每步刷屏。
- **截断块闭合**：超字节预算截断时补 `</kb-context>`，注入块始终闭合。
- **扫描告警位置**：从「用法」段内挪到独立段落；扫描器文件读取改为 8 并发上限。
- **`markDirty` 解耦**：不再依赖 `injectContext`，只用工具/守卫模式时索引缓存也能被库内活动刷新。
- **`/kb forget`**：清除本会话已读标记，`markers.forget()` 不再是死代码。
- 测试从 39 个增至 55 个，覆盖上述全部回归。

## 0.1.0 — 2026-10-22

首个版本。

- **索引注入**：`agent/pre-step` 注入 `<kb-context>`（设备档案、知识域篇数与子目录分布、经验/模块计数、待整理草稿名、最近提交与未提交数），实时扫描、sha1 去重、按字节预算逐级降级；恢复会话时按快照去重。
- **写库守卫**：`ctx.tools.guard()` 同步单调拦截——未读库根契约时拒绝 `write` / `edit` / shell 写正式目录；`笔记/` 草稿区与库外路径豁免；异常与标记系统不可用时 fail-open。
- **已读标记**：`tools/result` 观察成功 `read` 契约 → 落 `$DSH_HOME/kb-contract/<session>.read`（7 天 TTL，重启仍有效）。
- **`/kb` 命令**：`status` / `check` / `refresh` / `contract`。
- **模型工具**：`kb_status`（库现状）、`kb_check`（运行知识库自带 `check.py` 并结构化输出）。
- **MCP 写工具隐藏**：可选按 agent `tools.restrict` 隐藏 `mcp__basic-memory__write_*` 等写工具。
- **配套退役**：接管原 `refresh-kb-index.py` + 知识库仓库 `post-commit` + `~/.agents/AGENTS.md` 的静态索引通道（该通道已归档/停用，脚本保留作回滚）。
