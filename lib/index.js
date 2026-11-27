/**
 * dsh-kb: personal knowledge-base integration for DeepSeek Harness.
 *
 * One host-plane Cordis plugin covering four surfaces:
 *
 *  - `agent/pre-step` injects one `<kb-context>` index per agent instance
 *    (fresh session, resume, clear, compaction), replacing `refresh-kb-index.py`
 *    and the KB repository's `post-commit` hook. The block is a session-start
 *    snapshot: it is never refreshed mid-session, because the live state is a
 *    `kb_status` / `kb search` call away;
 *  - `ctx.tools.guard()` refuses vault writes (write/edit, and shell
 *    redirections) until the session has read the vault contract, replacing
 *    the Claude Code `kb-contract-guard.py` hook with a hard, monotonic gate;
 *  - `tools/result` records that contract read per session;
 *  - `ctx.commands.register()` / `ctx.tools.register()` expose `/kb`
 *    (status | check | contract | forget) and the `kb_status` / `kb_check`
 *    tools.
 *
 * @module dsh-kb
 */
import { boundContextSummary, createUserMessage } from "@deepseek-ai/dsh-llm";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import z from "@deepseek-ai/schemastery";
import { join, resolve } from "node:path";

import { formatCheckResult, runCheck } from "./check.js";
import { cleanVaultRelative } from "./config.js";
import { decideGuard } from "./guard.js";
import { insertAfterClaimed } from "./inject.js";
import { ContractMarkers } from "./markers.js";
import { samePath } from "./paths.js";
import { mcpWriteToolDeny } from "./hide.js";
import { renderContext } from "./render.js";
import { scanVault } from "./scan.js";

/** Stable Cordis provider name. */
const name = "dsh-kb";
/** Services this plugin cannot run without. */
const inject = ["tools"];
/** Producer-owned source kind required by Session format V4. */
const SOURCE_KIND = `plugin:${name}`;

const DEFAULT_DRAFT_DIR = "笔记";
const DEFAULT_CONTRACT_FILE = "CLAUDE.md";
const DEFAULT_PROTOCOL_FILE = "知识库规则/检索协议.md";
const DEFAULT_MAINTENANCE_FILE = "知识库规则/维护细则.md";
const DEFAULT_CHECK_SCRIPT = "知识库规则/check.py";
const DEFAULT_MAX_BYTES = 6144;
const DEFAULT_CHECK_TIMEOUT_MS = 60000;
/** Bounded retries for the per-agent MCP write-tool restriction. */
const HIDDEN_TOOL_RESTRICT_ATTEMPTS = 3;

const Config = z.object({
	vaultRoot: z.string().default(""),
	injectContext: z.boolean().default(true),
	guardWrites: z.boolean().default(true),
	guardShell: z.boolean().default(true),
	hideMcpWriteTools: z.boolean().default(false),
	includeSubagents: z.boolean().default(false),
	includeGitInfo: z.boolean().default(true),
	dshHome: z.string(),
	contractFile: z.string().default(DEFAULT_CONTRACT_FILE),
	draftDir: z.string().default(DEFAULT_DRAFT_DIR),
	protocolFile: z.string().default(DEFAULT_PROTOCOL_FILE),
	maintenanceFile: z.string().default(DEFAULT_MAINTENANCE_FILE),
	checkScript: z.string().default(DEFAULT_CHECK_SCRIPT),
	pythonPath: z.string().default("python"),
	mcpServerName: z.string().default("basic-memory"),
	maxBytes: z.number().default(DEFAULT_MAX_BYTES),
	checkTimeoutMs: z.number().default(DEFAULT_CHECK_TIMEOUT_MS)
});

/**
 * Register every surface. The plugin stays inert (one warning) until
 * `vaultRoot` points at a vault.
 * @param {object} ctx - Cordis context (host plane).
 * @param {object} [config] - plugin configuration.
 */
function apply(ctx, config = {}) {
	const resolved = resolveConfig(config);
	if (resolved.vaultRoot.length === 0) {
		ctx.logger.warn("dsh-kb: config.vaultRoot is empty — the plugin stays inert until it points at a vault");
		return;
	}
	const state = new KbState(ctx, resolved);
	// Each surface registers independently: one failing registration must not
	// silently take the remaining ones down with it (a half-alive plugin is
	// harder to diagnose than a loud one), so every step is isolated and the
	// capability flags surface the result through `/kb status`.
	const surfaces = [
		["contract-read observer", () => registerResultObserver(ctx, state)],
		["write guard", () => registerGuard(ctx, state)],
		["index injection", () => registerPreStep(ctx, state)],
		["/kb command", () => registerCommands(ctx, state)],
		["kb_status / kb_check tools", () => registerTools(ctx, state)]
	];
	for (const [label, register] of surfaces) {
		try {
			register();
		} catch (error) {
			ctx.logger.error(`dsh-kb: failed to register ${label}: ${errorMessage(error)}`);
		}
	}
}

/** Normalize plugin configuration. */
function resolveConfig(config) {
	const vaultRoot = typeof config.vaultRoot === "string" && config.vaultRoot.trim().length > 0 ? resolve(config.vaultRoot.trim()) : "";
	return {
		vaultRoot,
		dshHome: resolveDshHome(config.dshHome),
		injectContext: config.injectContext ?? true,
		guardWrites: config.guardWrites ?? true,
		guardShell: config.guardShell ?? true,
		hideMcpWriteTools: config.hideMcpWriteTools ?? false,
		includeSubagents: config.includeSubagents ?? false,
		includeGitInfo: config.includeGitInfo ?? true,
		contractFile: cleanVaultRelative(config.contractFile ?? DEFAULT_CONTRACT_FILE, "contractFile"),
		draftDir: cleanVaultRelative(config.draftDir ?? DEFAULT_DRAFT_DIR, "draftDir"),
		protocolFile: cleanVaultRelative(config.protocolFile ?? DEFAULT_PROTOCOL_FILE, "protocolFile"),
		maintenanceFile: cleanVaultRelative(config.maintenanceFile ?? DEFAULT_MAINTENANCE_FILE, "maintenanceFile"),
		checkScript: cleanVaultRelative(config.checkScript ?? DEFAULT_CHECK_SCRIPT, "checkScript"),
		pythonPath: typeof config.pythonPath === "string" && config.pythonPath.trim().length > 0 ? config.pythonPath.trim() : "python",
		mcpServerName: typeof config.mcpServerName === "string" && config.mcpServerName.trim().length > 0 ? config.mcpServerName.trim() : "basic-memory",
		maxBytes: Number.isFinite(config.maxBytes) && config.maxBytes > 0 ? config.maxBytes : DEFAULT_MAX_BYTES,
		checkTimeoutMs: Number.isFinite(config.checkTimeoutMs) && config.checkTimeoutMs > 0 ? config.checkTimeoutMs : DEFAULT_CHECK_TIMEOUT_MS
	};
}

/** Per-process state: one-shot injection bookkeeping, markers, hidden tools. */
class KbState {
	constructor(ctx, config) {
		this.ctx = ctx;
		this.config = config;
		this.markers = new ContractMarkers({ dir: join(config.dshHome, "kb-contract") });
		/**
		 * Agents that already received the index. Keyed by the agent object on
		 * purpose: a fresh session, a resumed session, a clear and a compaction
		 * each build a new agent instance, and that instance gets the index once.
		 * Session-level bookkeeping would skip the re-injection a rebuilt
		 * instance needs (and the deprecated `snapshotEvents()` scan with it).
		 */
		this.injected = new WeakSet();
		/** sessionId -> `true` once the MCP write-tool restriction was applied. */
		this.hiddenApplied = new Set();
		/** sessionId -> failed restriction attempts (bounded retry instead of a warn per step). */
		this.hiddenFailures = new Map();
		/** Which optional surfaces actually registered; reported by `/kb status`. */
		this.capabilities = { commands: false, tools: false };
	}

	contractPath() {
		return join(this.config.vaultRoot, this.config.contractFile);
	}

	maintenancePath() {
		return join(this.config.vaultRoot, this.config.maintenanceFile);
	}

	checkScriptPath() {
		return join(this.config.vaultRoot, this.config.checkScript);
	}

	/** Resolved guard configuration handed to the pure decision function. */
	guardConfig() {
		return {
			enabled: this.config.guardWrites,
			guardShell: this.config.guardShell,
			vaultRoot: this.config.vaultRoot,
			draftDir: this.config.draftDir,
			contractPath: this.contractPath(),
			maintenancePath: this.maintenancePath()
		};
	}

	/**
	 * Candidate working directories for one session, in priority order.
	 *
	 * `session.header.cwd` is fixed when the session is created, so a session
	 * that changed its working directory (the `working_directory` tool) keeps a
	 * stale header; the `workingDirectory` projection is the authoritative
	 * current value. Both are returned and the guard denies when *any* candidate
	 * resolves the relative path into the vault, because guessing wrong here
	 * means a missed write. `process.cwd()` is the last resort.
	 * @param {object} session - live session.
	 * @returns {string[]} non-empty candidate directories.
	 */
	sessionDirectories(session) {
		const directories = [];
		const push = (value) => {
			if (typeof value === "string" && value.length > 0 && !directories.includes(value)) directories.push(value);
		};
		push(session?.header?.cwd);
		const service = this.ctx.get("workingDirectory");
		if (service !== undefined) {
			try {
				push(service.get(session));
			} catch {
				/* optional service; keep the remaining candidates */
			}
		}
		push(process.cwd());
		return directories;
	}

	/**
	 * Scan the vault for one render or status call.
	 *
	 * No cache: the scan runs once per agent instance for the injection and on
	 * demand for `/kb status` / `kb_status`, so a cache would only add staleness
	 * and a refresh mechanism nobody needs.
	 * @param {AbortSignal} [signal] - turn cancellation.
	 * @returns {Promise<object>} scan model.
	 */
	async scan(signal) {
		signal?.throwIfAborted();
		const model = await scanVault({ vaultRoot: this.config.vaultRoot, draftDir: this.config.draftDir, includeGitInfo: this.config.includeGitInfo });
		signal?.throwIfAborted();
		return model;
	}

	/**
	 * Render the one-shot index message for one agent instance.
	 * @param {AbortSignal} [signal] - turn cancellation.
	 * @returns {Promise<object>} user-role message carrying the index.
	 */
	async indexMessage(signal) {
		const model = await this.scan(signal);
		const rendered = renderContext(model, { maxBytes: this.config.maxBytes });
		return kbMessage(rendered.text, summaryOf(model));
	}

	/** Drop per-session hidden-tool state when the agent goes away. */
	disposeSession(session) {
		const sessionId = session?.id;
		if (typeof sessionId !== "string") return;
		this.hiddenApplied.delete(sessionId);
		this.hiddenFailures.delete(sessionId);
	}

	/**
	 * Hide MCP write tools from one agent (contract rule: writes go through md
	 * files, never through basic-memory write tools).
	 *
	 * Called for every newly created agent — fresh, resumed, cleared, compacted
	 * — and again at each step boundary. The decision is based on the tools
	 * *currently visible* to that agent rather than a once-per-session flag: a
	 * resumed session builds a new agent whose predecessor's restriction is
	 * gone, and a per-session flag would wrongly report "already applied" and
	 * let the write tools leak into the first request (a full cache reset once
	 * the prompt is large). Re-applying only while write tools are visible also
	 * avoids stacking identical restriction layers on every step.
	 *
	 * Failures are retried a bounded number of times: the usual cause is MCP
	 * tool discovery racing the agent, which fixes itself, but a permanent
	 * failure must not log once per step for the rest of the session.
	 * @param {object} agent - live agent.
	 */
	applyHiddenTools(agent) {
		const sessionId = agent?.session?.id;
		if (typeof sessionId !== "string") return;
		if ((this.hiddenFailures.get(sessionId) ?? 0) >= HIDDEN_TOOL_RESTRICT_ATTEMPTS) return;
		let known;
		try {
			known = this.ctx.tools.schemas(agent).map((schema) => schema.name);
		} catch {
			return;
		}
		const deny = mcpWriteToolDeny(known, this.config.mcpServerName);
		if (deny.length === 0) return;
		try {
			agent.ctx.tools.restrict({ deny });
			this.hiddenApplied.add(sessionId);
			this.ctx.logger.info(`dsh-kb: hid MCP write tools for this agent: ${deny.join(", ")}`);
		} catch (error) {
			const attempts = (this.hiddenFailures.get(sessionId) ?? 0) + 1;
			this.hiddenFailures.set(sessionId, attempts);
			if (attempts === 1 || attempts === HIDDEN_TOOL_RESTRICT_ATTEMPTS) {
				this.ctx.logger.warn(`dsh-kb: could not hide MCP write tools (attempt ${attempts}/${HIDDEN_TOOL_RESTRICT_ATTEMPTS}): ${errorMessage(error)}`);
			}
		}
	}

	/**
	 * Human/model-facing status text.
	 * @param {string} [sessionId] - session for the contract-read flag.
	 * @returns {Promise<string>} status text.
	 */
	async statusText(sessionId) {
		const model = await this.scan();
		const domainTotal = model.domains.reduce((sum, domain) => sum + domain.count, 0);
		const lines = [
			`知识库状态（库根 ${model.vaultRoot}）`,
			`- 设备 ${model.devices.length} 个：${model.devices.map((device) => `${device.name}(${device.updated})`).join("、") || "无"}`,
			`- 知识域 ${model.domains.length} 个 / 共 ${domainTotal} 篇：${model.domains.map((domain) => `${domain.name} ${domain.count}`).join("、") || "无"}`,
			`- 经验 ${model.experience.count} 篇（最近 ${model.experience.latest}）/ 模块 ${model.modules.count} 篇（最近 ${model.modules.latest}）`,
			`- 待整理 ${model.drafts.count} 篇${model.drafts.names.length > 0 ? `：${model.drafts.names.join("、")}` : ""}`
		];
		if (model.git !== null) {
			lines.push(`- 最近提交 ${model.git.hash} · ${model.git.date} · ${model.git.subject}${model.git.dirtyCount > 0 ? `（未提交 ${model.git.dirtyCount} 个文件）` : ""}`);
		}
		lines.push(`- 本会话已读契约：${typeof sessionId === "string" && this.markers.has(sessionId) ? "是" : "否"}`);
		const hiddenState = this.config.hideMcpWriteTools ? (this.hiddenApplied.size > 0 ? "已应用" : "待应用") : "未启用";
		lines.push(
			`- 能力自检：/kb 命令 ${this.capabilities.commands ? "已注册" : "未注册"}｜kb_status/kb_check ${this.capabilities.tools ? "已注册" : "未注册"}｜MCP 写工具隐藏 ${hiddenState}`
		);
		lines.push(`- 扫描时间 ${new Date(model.scannedAt).toLocaleTimeString("zh-CN", { hour12: false })}`);
		if (model.errors.length > 0) lines.push(`- 扫描告警：${model.errors.join("；")}`);
		return lines.join("\n");
	}

	/**
	 * Run the vault's own checker and format the result.
	 * @param {boolean} [strict] - treat warnings as failures.
	 * @returns {Promise<string>} report text.
	 */
	async checkText(strict = false) {
		const result = await runCheck({
			pythonPath: this.config.pythonPath,
			scriptPath: this.checkScriptPath(),
			cwd: this.config.vaultRoot,
			strict,
			timeoutMs: this.config.checkTimeoutMs
		});
		return formatCheckResult(result);
	}
}

/** Whether one session belongs to a subagent (those skip index injection). */
function isSubagent(session) {
	const header = session?.header ?? {};
	return header.origin === "subagent" || (header.delegationDepth ?? 0) > 0;
}

/** Build the user-role message carrying one index snapshot. */
function kbMessage(text, summary) {
	return createUserMessage({
		content: [{ type: "text", text }],
		source: {
			kind: SOURCE_KIND,
			form: "notice",
			summary: boundContextSummary(summary)
		}
	});
}

/** One-line account of the index contents. */
function summaryOf(model) {
	const domainTotal = model.domains.reduce((sum, domain) => sum + domain.count, 0);
	return `KB index: ${model.devices.length} 设备 / ${model.domains.length} 域 ${domainTotal} 篇 / 待整理 ${model.drafts.count}`;
}

/** Record a successful contract read as this session's marker. */
function registerResultObserver(ctx, state) {
	ctx.on("tools/result", (exec, result) => {
		try {
			if (result?.isError === true) return;
			if (exec?.name !== "read") return;
			const filePath = exec.arguments?.file_path;
			if (typeof filePath !== "string" || !samePath(filePath, state.contractPath())) return;
			const sessionId = exec.agent?.session?.id;
			if (typeof sessionId !== "string") return;
			state.markers.mark(sessionId, state.contractPath());
		} catch (error) {
			ctx.logger.warn(`dsh-kb: contract-read marker failed: ${errorMessage(error)}`);
		}
	});
}

/** Install the monotonic write guard. */
function registerGuard(ctx, state) {
	ctx.effect(() =>
		ctx.tools.guard((exec) => {
			try {
				const session = exec.agent?.session;
				const sessionId = session?.id;
				if (typeof sessionId !== "string") return undefined;
				const decision = decideGuard({
					toolName: exec.name,
					args: exec.arguments,
					guard: state.guardConfig(),
					hasMarker: state.markers.has(sessionId),
					markerUsable: state.markers.usable(),
					directories: state.sessionDirectories(session)
				});
				return decision.action === "deny" ? decision.reason : undefined;
			} catch (error) {
				// Fail open: a broken guard must never block ordinary work.
				ctx.logger.warn(`dsh-kb: write guard failed open: ${errorMessage(error)}`);
				return undefined;
			}
		})
	);
}

/**
 * Install the one-shot index injection and per-agent tool restrictions.
 *
 * The index lands exactly once per agent instance. A fresh session, a resume, a
 * clear and a compaction each build a new instance and each gets a new startup
 * snapshot; the model keeps it in history for the rest of that instance's life.
 * There is deliberately no mid-session refresh — the block declares itself a
 * snapshot and `kb_status` / `kb search` answer live questions, so a re-inject
 * would only append tokens nobody asked for.
 */
function registerPreStep(ctx, state) {
	ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
		const decision = await next();
		if (decision.kind !== "enter" || agent === undefined) return decision;
		try {
			if (state.config.hideMcpWriteTools) state.applyHiddenTools(agent);
			if (!state.config.injectContext) return decision;
			if (!state.config.includeSubagents && isSubagent(agent.session)) return decision;
			if (state.injected.has(agent)) return decision;
			// Keep an otherwise empty step a no-request result: the index must
			// never be the reason a model call happens.
			if (decision.messages.length === 0) return decision;
			const desired = await state.indexMessage(signal);
			const entered = insertAfterClaimed(decision.messages, messages, desired);
			state.injected.add(agent);
			// Spread the original decision: fields such as startsRequestSeries
			// must survive a rewrite.
			return { ...decision, messages: entered };
		} catch (error) {
			if (signal?.aborted === true) throw error;
			ctx.logger.warn(`dsh-kb: index injection failed: ${errorMessage(error)}`);
			return decision;
		}
	});
	ctx.on("agent/created", ({ agent }) => {
		if (!state.config.hideMcpWriteTools || agent === undefined) return;
		// Runs before the agent's first assembly, so a fresh or resumed session
		// already requests the restricted tool set instead of flipping the
		// header one step later (each flip invalidates the prompt cache).
		state.applyHiddenTools(agent);
	});
	ctx.on("agent/disposed", ({ agent }) => {
		state.disposeSession(agent?.session);
	});
}

/** Register the `/kb` command when the host provides a command surface. */
function registerCommands(ctx, state) {
	const commands = ctx.get("commands");
	if (commands === undefined) return;
	ctx.effect(function* () {
		const disposer = commands.register({
			name: "kb",
			description: "知识库：状态 / 结构校验 / 契约状态",
			input: { hint: "status | check | contract | forget" },
			handler: (invocation) => handleKbCommand(ctx, state, invocation)
		});
		state.capabilities.commands = true;
		yield disposer;
	});
}

/** Dispatch one `/kb <sub>` invocation. */
async function handleKbCommand(ctx, state, invocation) {
	const sub = String(invocation?.rawInput ?? "").trim().toLowerCase();
	const sessionId = invocation?.agent?.session?.id;
	try {
		if (sub === "" || sub === "status") return { kind: "success", text: await state.statusText(sessionId) };
		if (sub === "check") return { kind: "success", text: await state.checkText(false) };
		if (sub === "contract") {
			const read = typeof sessionId === "string" && state.markers.has(sessionId);
			return {
				kind: "success",
				text: [`契约路径：${state.contractPath()}`, `本会话已读：${read ? "是" : "否"}`, `草稿区（免读）：${join(state.config.vaultRoot, state.config.draftDir)}`].join("\n")
			};
		}
		if (sub === "forget") {
			if (typeof sessionId === "string") state.markers.forget(sessionId);
			return { kind: "success", text: "已清除本会话的\"已读契约\"标记，下次写库会重新要求先读契约。" };
		}
		return { kind: "error", text: `未知子命令 "${sub}"；可用：status | check | contract | forget` };
	} catch (error) {
		ctx.logger.warn(`dsh-kb: /kb ${sub} failed: ${errorMessage(error)}`);
		return { kind: "error", text: `执行 /kb ${sub} 失败：${errorMessage(error)}` };
	}
}

/** Register the model-facing tools. */
function registerTools(ctx, state) {
	ctx.effect(function* () {
		const statusDisposer = ctx.tools.register({
			name: "kb_status",
			description:
				"读取个人知识库（唯一事实源）的实时状态：设备档案、知识域篇数与最近更新、经验/模块计数、笔记待整理草稿、最近提交。查库或写库前先调它，避免多次 Read/Glob。",
			parameters: { type: "object", properties: {}, additionalProperties: false },
			output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
			async execute(_args, exec) {
				return await state.statusText(exec?.agent?.session?.id);
			}
		});
		const checkDisposer = ctx.tools.register({
			name: "kb_check",
			description: "运行知识库自带的结构校验（知识库规则/check.py），返回扫描数、失败/警告/提示计数与前几条明细。写库提交前用它确认没有阻断项。",
			parameters: {
				type: "object",
				properties: {
					strict: { type: "boolean", description: "true 时警告也视为失败（与 pre-commit 一致）" }
				},
				additionalProperties: false
			},
			output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
			async execute(args) {
				return await state.checkText(args?.strict === true);
			}
		});
		state.capabilities.tools = true;
		yield statusDisposer;
		yield checkDisposer;
	});
}

function errorMessage(error) {
	try {
		return String(error);
	} catch {
		return "[unrenderable thrown value]";
	}
}

export { Config, apply, inject, name };
