import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { DynamicBorder, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { buildCandidatePool, discoverCandidatesFromRegistry, inferFamilyProfile, isManualPool, isVirtualCatalogModel } from "./catalog.ts";
import {
	buildClassifierContext,
	buildClassifierInputSummary,
	listSystemOneModels,
	probeClassifier,
	readPiClassifierEndpointHints,
	resolveClassifierApiKeyEnv,
	resolveClassifierApiKeyValue,
	resolveClassifierChain,
	resolveCustomClassifierTarget,
	runClassifierDecision,
} from "./classifier.ts";
import { modelKey, parseModelKey } from "./config.ts";
import { MAX_CLASSIFIER_TIMEOUT_MS, MIN_CLASSIFIER_TIMEOUT_MS } from "./constants.ts";
import { resolveThinkingLevel } from "./effort.ts";
import type { ModelHealthTracker } from "./health.ts";
import {
	boolLabel,
	classifierApiLabel,
	compactPath,
	costTierLabel,
	modeLabel,
	scopeLabel,
	stripUrlProtocol,
	thinkingModeLabel,
	triggerLabel,
} from "./labels.ts";
import type {
	CandidateModelPatch,
	CandidateModelProfile,
	CostTier,
	DiscoveredClassifier,
	FusionRouteState,
	FusionRouterConfig,
	LoadedConfigResult,
	PartialFusionRouterConfig,
	SupportedClassifierApi,
} from "./types.ts";
import {
	type DetailTone,
	type MenuPanelItem,
	openTabbedSplitWorkspace,
	selectMenuPanel,
	type SummarySegment,
	updateRouterStatusBar,
	type WorkspaceItem,
} from "./ui.ts";

type SaveScope = "global" | "project";

interface ScopeRef {
	value: SaveScope;
}

export interface FusionCommandRuntime {
	getLoadedConfig: () => LoadedConfigResult;
	reloadConfig: (cwd?: string) => LoadedConfigResult;
	updateAndSaveConfig: (
		patch: PartialFusionRouterConfig,
		scope?: SaveScope,
	) => { config: FusionRouterConfig; savedPath: string };
	/** 从指定层级删除一个候选模型条目并重新加载配置；该层未定义该模型时 removed 为 false */
	removeModelFromConfig: (
		provider: string,
		id: string,
		scope?: SaveScope,
	) => { removed: boolean; config: FusionRouterConfig };
	getHealthTracker: () => ModelHealthTracker;
	getLastState: () => FusionRouteState | undefined;
}

const SUBCOMMANDS = [
	{ value: "status", label: "status", description: "查看路由器当前状态与配置摘要" },
	{ value: "explain", label: "explain", description: "查看最近一次路由决策详情" },
	{ value: "config", label: "config", description: "打开控制中心的策略页" },
	{ value: "models", label: "models", description: "打开控制中心的模型页" },
	{ value: "classifier", label: "classifier", description: "打开控制中心的决策页" },
	{ value: "health", label: "health", description: "查看或管理模型健康冷却状态" },
	{ value: "mode", label: "mode", description: "切换运行模式 (auto / observe / on / off)" },
	{ value: "enable", label: "enable", description: "启用动态路由" },
	{ value: "disable", label: "disable", description: "停用动态路由" },
	{ value: "reload", label: "reload", description: "重新加载配置文件" },
	{ value: "test", label: "test", description: "执行一次干跑路由测试" },
];

const MODELS_SUBCOMMANDS = [
	{ value: "list", description: "列出候选模型池及健康状态" },
	{ value: "import", description: "导入当前已认证物理模型到配置文件" },
	{ value: "enable", description: "启用候选模型" },
	{ value: "disable", description: "停用候选模型" },
	{ value: "default", description: "设置或清除默认回退模型" },
	{ value: "set", description: "修改候选模型画像字段" },
];

const CLASSIFIER_SUBCOMMANDS = [
	{ value: "list", description: "列出可用决策分类器链" },
	{ value: "auto", description: "自动发现可用分类器" },
	{ value: "import", description: "导入全局分类器端点设置" },
	{ value: "endpoint", description: "配置或清除自定义决策端点" },
];

const HEALTH_SUBCOMMANDS = [
	{ value: "manage", description: "打开模型健康与冷却管理面板" },
	{ value: "reset", description: "重置单个或全部模型的冷却记录" },
];

const PROFILE_FIELDS = ["priority", "costTier", "thinking", "specialty", "avoid", "label"] as const;
type ProfileField = (typeof PROFILE_FIELDS)[number];

const COST_TIERS: readonly CostTier[] = ["budget", "balanced", "premium"];
const THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const CLASSIFIER_APIS: readonly SupportedClassifierApi[] = [
	"typesafe-system-one",
	"cloudflare-workers-ai-system-one",
	"openai-decisions",
];

const DEFAULT_TEST_PROMPT = "请帮我重构一个多模块异步任务调度器并补充单元测试";

const MODELS_USAGE = [
	"用法:",
	"/fusion models [list]",
	"/fusion models import",
	"/fusion models enable|disable <provider/model>",
	"/fusion models default <provider/model|clear>",
	"/fusion models set <provider/model> <priority|costTier|thinking|specialty|avoid|label> <值>",
].join("\n");

const CLASSIFIER_USAGE = [
	"用法:",
	"/fusion classifier [list]",
	"/fusion classifier auto",
	"/fusion classifier <provider/model>",
	"/fusion classifier import",
	"/fusion classifier endpoint <baseUrl> [api] [密钥环境变量]",
	"/fusion classifier endpoint clear",
].join("\n");

function formatDurationSeconds(ms: number): string {
	return `${Math.ceil(ms / 1000)}s`;
}

function boolTone(value: boolean): DetailTone {
	return value ? "success" : "dim";
}

function shortModelLabel(key: string): string {
	return parseModelKey(key)?.id ?? key;
}

/** 提取 URL 的主机（含端口），用于在有限列宽内展示端点地址 */
function urlHost(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return stripUrlProtocol(url);
	}
}

/** 决策分类器选择项的展示值 */
function formatClassifierChoice(config: FusionRouterConfig): string {
	return config.classifier.provider === "auto" ? "auto" : `${config.classifier.provider}/${config.classifier.model}`;
}

/** 将决策分类器选择项转换为配置补丁；无法解析时返回 undefined */
function classifierChoiceToPatch(choice: string): PartialFusionRouterConfig | undefined {
	if (choice === "auto") return { classifier: { provider: "auto" } };
	const parsed = parseModelKey(choice);
	if (!parsed) return undefined;
	return { classifier: { provider: parsed.provider, model: parsed.id } };
}

function buildHeaderBadge(config: FusionRouterConfig, scope: SaveScope): { text: string; tone: DetailTone } {
	if (!config.enabled) {
		return { text: `○ 已停用 · ${scopeLabel(scope)}`, tone: "dim" };
	}
	return config.mode === "observe"
		? { text: `● 观察 · ${scopeLabel(scope)}`, tone: "warning" }
		: { text: `● 自动 · ${scopeLabel(scope)}`, tone: "success" };
}

function defaultSaveScope(runtime: FusionCommandRuntime): SaveScope {
	return runtime.getLoadedConfig().projectExists ? "project" : "global";
}

function cycleString<T extends string>(current: T, list: readonly T[]): T {
	const idx = list.indexOf(current);
	return list[(idx + 1) % list.length]!;
}

function sendCommandOutput(ctx: ExtensionCommandContext, text: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(text, level);
	} else {
		console.log(text);
	}
}

/**
 * 保存配置补丁；省略 describe 时静默保存（面板内由界面就地反馈）。
 * 保存失败时输出错误并返回 undefined
 */
function applyConfigPatch(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	patch: PartialFusionRouterConfig,
	describe?: (config: FusionRouterConfig, savedPath: string) => string,
	scope?: SaveScope,
): FusionRouterConfig | undefined {
	try {
		const { config, savedPath } = runtime.updateAndSaveConfig(patch, scope);
		updateRouterStatusBar(ctx, config, runtime.getLastState());
		if (describe) sendCommandOutput(ctx, describe(config, savedPath));
		return config;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		sendCommandOutput(ctx, `保存配置失败：${message}`, "error");
		return undefined;
	}
}

function reloadConfiguration(ctx: ExtensionCommandContext, runtime: FusionCommandRuntime): LoadedConfigResult {
	const loaded = runtime.reloadConfig(ctx.cwd);
	updateRouterStatusBar(ctx, loaded.config, runtime.getLastState());
	const warningNote = loaded.warnings.length > 0
		? `\n警告 (${loaded.warnings.length}): ${loaded.warnings.join("; ")}`
		: "";
	sendCommandOutput(ctx, `已重新加载 Pi-Fusion 配置。${warningNote}`);
	return loaded;
}

// ───────────────────────── 状态与决策详情构建 ─────────────────────────

function buildStatusLinesFromChain(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	classifiers: readonly DiscoveredClassifier[],
): string[] {
	const loaded = runtime.getLoadedConfig();
	const config = loaded.config;
	const state = runtime.getLastState();
	const healthTracker = runtime.getHealthTracker();
	const pool = buildCandidatePool({
		modelRegistry: ctx.modelRegistry,
		config,
		healthTracker,
	});
	const custom = resolveCustomClassifierTarget(config.classifier);
	const cooling = healthTracker
		.listSnapshots(pool.allResolved.map((c) => c.key), config.health)
		.filter((s) => s.status === "cooldown");

	const lines = [
		`Pi-Fusion 路由状态`,
		`开关: ${config.enabled ? "已启用" : "已停用"} | 模式: ${config.mode}`,
		`虚拟模型: ${config.virtualModel.provider}/${config.virtualModel.id}`,
		`决策分类器: ${classifiers.length > 0 ? classifiers[0]!.key : "未检测到可用分类器"} (备选 ${Math.max(0, classifiers.length - 1)} 个)`,
	];
	if (custom) {
		lines.push(`自定义决策端点: ${custom.baseUrl} (${custom.api})`);
	}
	lines.push(
		`候选物理池: 共 ${pool.allResolved.length} 个 (可用 ${pool.allResolved.length - cooling.length} 个${pool.discoveredFromRegistry ? "，自动发现" : ""})`,
	);
	for (const s of cooling) {
		lines.push(`  冷却中: ${s.key} (剩余 ${formatDurationSeconds(s.remainingCooldownMs)}，${s.lastSummary ?? "异常"})`);
	}
	lines.push(
		`全局配置: ${loaded.globalPath}${loaded.globalExists ? " [存在]" : " [未创建]"}`,
		`项目配置: ${loaded.projectPath}${loaded.projectExists ? " [存在]" : " [未创建]"}`,
	);

	if (state) {
		lines.push(
			`当前路由: ${state.selectedModel} (${state.thinkingLevel})`,
			`最近触发: ${state.lastDecision.trigger} — ${state.lastDecision.reason}`,
		);
	}
	return lines;
}

async function buildStatusReport(ctx: ExtensionCommandContext, runtime: FusionCommandRuntime): Promise<string> {
	const classifiers = await resolveClassifierChain(ctx.modelRegistry, runtime.getLoadedConfig().config.classifier);
	return buildStatusLinesFromChain(ctx, runtime, classifiers).join("\n");
}

function buildExplainLines(state: FusionRouteState | undefined): string[] {
	if (!state) return ["当前会话尚无路由决策记录。"];

	const d = state.lastDecision;
	const lines = [
		`最近一次路由决策`,
		`派发模型: ${shortModelLabel(d.model)} (${d.thinkingLevel})`,
		`触发: ${triggerLabel(d.trigger)}`,
		`说明: ${d.reason}`,
	];

	if (d.classifierModel) {
		lines.push(`决策模型: ${shortModelLabel(d.classifierModel)}${d.latencyMs !== undefined ? ` (${d.latencyMs}ms)` : ""}`);
	}
	if (d.recommendedModel) {
		const confText = d.confidence !== undefined ? ` (置信度 ${Math.round(d.confidence * 100)}%)` : "";
		lines.push(`推荐模型: ${shortModelLabel(d.recommendedModel)}${confText}`);
	}
	if (d.switchBenefit) {
		const benefitConf =
			d.switchBenefitConfidence !== undefined ? ` (置信度 ${Math.round(d.switchBenefitConfidence * 100)}%)` : "";
		lines.push(`切换收益: ${d.switchBenefit}${benefitConf}`);
	}

	lines.push(
		`延续步数 ${state.continuationSteps} · 连续工具错误 ${state.consecutiveToolErrors}`,
		`已尝试: ${state.attemptedModels.map(shortModelLabel).join(", ") || "无"}`,
	);

	return lines;
}

async function handleStatus(ctx: ExtensionCommandContext, runtime: FusionCommandRuntime): Promise<void> {
	sendCommandOutput(ctx, await buildStatusReport(ctx, runtime));
}

function handleExplain(ctx: ExtensionCommandContext, runtime: FusionCommandRuntime): void {
	sendCommandOutput(ctx, buildExplainLines(runtime.getLastState()).join("\n"));
}

// ───────────────────────── 决策分类器 ─────────────────────────

function buildClassifierLinesFromChain(config: FusionRouterConfig, chain: readonly DiscoveredClassifier[]): string[] {
	const lines = [
		`决策分类器配置: ${formatClassifierChoice(config)} (超时 ${config.classifier.timeoutMs}ms，最低置信度 ${config.classifier.minConfidence})`,
	];
	const custom = resolveCustomClassifierTarget(config.classifier);
	if (custom) {
		const keyEnv = config.classifier.customEndpoint?.apiKeyEnv;
		const envText = keyEnv ? `，密钥变量 ${keyEnv}` : "";
		lines.push(`自定义端点: ${custom.baseUrl} (${custom.api}，模型 ${custom.modelId}${envText})`);
	}
	if (chain.length === 0) {
		lines.push("当前未检测到已配置凭据的专用决策分类器模型。");
	} else {
		lines.push(`可用分类器链 (${chain.length} 个):`);
		for (let i = 0; i < chain.length; i++) {
			const item = chain[i]!;
			lines.push(`${i + 1}. ${item.key} [${item.source}]`);
		}
	}
	return lines;
}

async function buildClassifierReport(ctx: ExtensionCommandContext, config: FusionRouterConfig) {
	const chain = await resolveClassifierChain(ctx.modelRegistry, config.classifier);
	const lines = buildClassifierLinesFromChain(config, chain);
	return { text: lines.join("\n"), lines, chain, custom: resolveCustomClassifierTarget(config.classifier) };
}

async function listClassifiers(ctx: ExtensionCommandContext, config: FusionRouterConfig): Promise<void> {
	const { text } = await buildClassifierReport(ctx, config);
	sendCommandOutput(ctx, text);
}

function clearCustomClassifierEndpoint(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	config: FusionRouterConfig,
	scope?: SaveScope,
	options?: { silent?: boolean },
): void {
	const custom = resolveCustomClassifierTarget(config.classifier);
	const provider = config.classifier.provider;
	const resetProvider = provider === "custom" || (custom !== undefined && provider === custom.providerId);
	applyConfigPatch(
		ctx,
		runtime,
		{ classifier: { customEndpoint: null, ...(resetProvider ? { provider: "auto" } : {}) } },
		options?.silent ? undefined : (_cfg, savedPath) => `已清除自定义决策端点（已保存至 ${savedPath}）`,
		scope,
	);
}

/** 导入 pi-classifier 的端点设置；返回是否已写入配置 */
function importClassifierEndpoint(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope?: SaveScope,
	options?: { silent?: boolean },
): boolean {
	const hints = readPiClassifierEndpointHints();
	if (!hints.baseUrl) {
		sendCommandOutput(ctx, "未在全局 settings.json 中检测到可导入的分类器端点设置。", "warning");
		return false;
	}
	const saved = applyConfigPatch(
		ctx,
		runtime,
		{
			classifier: {
				provider: "auto",
				...(hints.model ? { model: hints.model } : {}),
				customEndpoint: { baseUrl: hints.baseUrl, importFromPiClassifier: true },
			},
		},
		options?.silent ? undefined : (_cfg, savedPath) => `已导入分类器端点 ${hints.baseUrl}（已保存至 ${savedPath}）`,
		scope,
	);
	return saved !== undefined;
}

function validateEndpointUrl(rawUrl: string): string | undefined {
	try {
		const url = new URL(rawUrl.trim());
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		return rawUrl.trim().replace(/\/+$/, "");
	} catch {
		return undefined;
	}
}

function handleClassifierEndpoint(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	config: FusionRouterConfig,
	tokens: string[],
): void {
	const [first, second, third] = tokens;
	if (!first) {
		sendCommandOutput(ctx, CLASSIFIER_USAGE, "warning");
		return;
	}

	if (first.toLowerCase() === "clear") {
		clearCustomClassifierEndpoint(ctx, runtime, config);
		return;
	}

	const baseUrl = validateEndpointUrl(first);
	if (!baseUrl) {
		sendCommandOutput(ctx, `端点地址无效：${first}`, "warning");
		return;
	}

	let api: SupportedClassifierApi | undefined;
	let apiKeyEnv: string | undefined;
	for (const token of [second, third]) {
		if (!token) continue;
		if ((CLASSIFIER_APIS as readonly string[]).includes(token)) {
			api = token as SupportedClassifierApi;
		} else if (/^\$?[A-Za-z_][A-Za-z0-9_]*$/.test(token)) {
			apiKeyEnv = token.replace(/^\$/, "");
		} else {
			sendCommandOutput(ctx, `无法识别的参数：${token}\n可用接口类型: ${CLASSIFIER_APIS.join(", ")}`, "warning");
			return;
		}
	}

	applyConfigPatch(
		ctx,
		runtime,
		{
			classifier: {
				provider: "auto",
				customEndpoint: {
					baseUrl,
					importFromPiClassifier: false,
					...(api ? { api } : {}),
					...(apiKeyEnv ? { apiKeyEnv } : {}),
				},
			},
		},
		(cfg, savedPath) => {
			const target = resolveCustomClassifierTarget(cfg.classifier);
			const apiText = target?.api ?? api ?? "typesafe-system-one";
			return `已配置自定义决策端点 ${baseUrl} (${apiText})（已保存至 ${savedPath}）`;
		},
	);
}

/** 决策端点协议的行内说明 */
const CLASSIFIER_API_HINTS: Readonly<Record<SupportedClassifierApi, string>> = {
	"typesafe-system-one": "System One 原生协议，POST /systemone",
	"cloudflare-workers-ai-system-one": "Workers AI REST，POST /run",
	"openai-decisions": "OpenAI Decisions，POST /decisions",
};

/**
 * 保存 System One 端点补丁：端点配置变更后统一回退到自动发现，使自定义端点优先生效。
 * 返回是否保存成功
 */
function applySystemOnePatch(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	patch: NonNullable<PartialFusionRouterConfig["classifier"]>,
	scope: SaveScope,
): boolean {
	return applyConfigPatch(ctx, runtime, { classifier: { provider: "auto", ...patch } }, undefined, scope) !== undefined;
}

/** 交互式修改 System One 端点地址 */
async function editSystemOneBaseUrl(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
): Promise<void> {
	const current = resolveCustomClassifierTarget(runtime.getLoadedConfig().config.classifier)?.baseUrl;
	const raw = await ctx.ui.input("System One 端点地址（http:// 或 https://）", current ?? "https://");
	if (raw === undefined || !raw.trim()) return;
	const baseUrl = validateEndpointUrl(raw);
	if (!baseUrl) {
		sendCommandOutput(ctx, `端点地址无效：${raw.trim()}`, "warning");
		return;
	}
	applySystemOnePatch(ctx, runtime, { customEndpoint: { baseUrl, importFromPiClassifier: false } }, scope);
}

/** 交互式修改 System One 模型：端点提供模型列表时先选择，否则手动输入 */
async function editSystemOneModel(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const target = resolveCustomClassifierTarget(config.classifier);
	const current = target?.modelId ?? config.classifier.model;
	const manualOption = "手动输入…";

	if (target?.api === "typesafe-system-one") {
		const apiKey = resolveClassifierApiKeyValue(config.classifier.customEndpoint ?? {});
		const ids = await listSystemOneModels({ baseUrl: target.baseUrl, apiKey });
		if (ids.length > 0) {
			const picked = await selectMenuPanel(ctx, {
				title: "选择 System One 模型",
				items: [
					...ids.map((id) => ({
						value: id,
						label: id,
						valueBadge: id === current ? "当前" : undefined,
						valueTone: id === current ? ("success" as DetailTone) : undefined,
					})),
					{ value: manualOption, label: manualOption, hint: "输入端点支持的其他模型 ID" },
				],
				initialValue: current,
			});
			if (!picked) return;
			if (picked !== manualOption) {
				applySystemOnePatch(ctx, runtime, { model: picked }, scope);
				return;
			}
		}
	}

	const raw = await ctx.ui.input("System One 模型 ID", current);
	if (raw === undefined) return;
	const model = raw.trim();
	if (!model) {
		sendCommandOutput(ctx, "模型 ID 不能为空。", "warning");
		return;
	}
	applySystemOnePatch(ctx, runtime, { model }, scope);
}

/** 交互式修改决策端点协议 */
async function editSystemOneApi(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
): Promise<void> {
	const current = resolveCustomClassifierTarget(runtime.getLoadedConfig().config.classifier)?.api ?? "typesafe-system-one";
	const picked = await selectMenuPanel(ctx, {
		title: "决策端点协议",
		items: CLASSIFIER_APIS.map((api) => ({
			value: api,
			label: classifierApiLabel(api),
			valueBadge: api === current ? "当前" : undefined,
			valueTone: api === current ? ("success" as DetailTone) : undefined,
			hint: CLASSIFIER_API_HINTS[api],
		})),
		initialValue: current,
	});
	if (!picked || picked === current) return;
	applySystemOnePatch(ctx, runtime, { customEndpoint: { api: picked as SupportedClassifierApi } }, scope);
}

/** 掩码显示密钥：只保留前缀与末 4 位 */
function maskSecret(key: string): string {
	const trimmed = key.trim();
	if (trimmed.length <= 8) return "•".repeat(trimmed.length);
	return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`;
}

/** 掩码输入密钥（TUI 模式逐字符显示为圆点；其他交互模式回退到 ctx.ui.input） */
async function promptSecret(ctx: ExtensionCommandContext, title: string): Promise<string | undefined> {
	const canUseCustomTui = ctx.mode === "tui" && typeof ctx.ui.custom === "function";
	if (!canUseCustomTui) return ctx.ui.input(title, "");

	let value = "";
	let resolveInput: (result: string | undefined) => void = () => {};
	const input = new Promise<string | undefined>((resolve) => {
		resolveInput = resolve;
	});

	await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		const finish = (result: string | undefined): void => {
			resolveInput(result);
			done();
		};
		const topBorder = new DynamicBorder((s) => theme.fg("accent", s));
		const bottomBorder = new DynamicBorder((s) => theme.fg("accent", s));
		return {
			invalidate() {},
			render(width: number): string[] {
				const safeWidth = Math.max(24, width);
				const dots = "•".repeat(Math.min(value.length, Math.max(1, safeWidth - 4)));
				return [
					...topBorder.render(safeWidth),
					truncateToWidth(` ${theme.fg("accent", theme.bold(title))}`, safeWidth, "…"),
					truncateToWidth(` ${theme.fg("text", dots)}`, safeWidth, "…"),
					theme.fg("dim", "─".repeat(safeWidth)),
					truncateToWidth(theme.fg("dim", " Enter 确认 · Esc 取消"), safeWidth, "…"),
					...bottomBorder.render(safeWidth),
				];
			},
			handleInput(data: string): void {
				if (matchesKey(data, "escape")) {
					finish(undefined);
					return;
				}
				if (matchesKey(data, "enter")) {
					finish(value);
					return;
				}
				if (matchesKey(data, "backspace")) {
					value = value.slice(0, -1);
					tui.requestRender();
					return;
				}
				// 去掉控制序列与不可打印字符，保留粘贴进来的可打印文本
				const printable = data.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[^\x20-\x7e]/g, "");
				if (printable) {
					value += printable;
					tui.requestRender();
				}
			},
		};
	}, { blocked: { kind: "question", message: title } });

	return input;
}

/** 交互式管理决策端点密钥：直接填写（仅全局配置）或改用环境变量 */
async function manageSystemOneApiKey(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const custom = config.classifier.customEndpoint ?? {};
	const keyEnv = resolveClassifierApiKeyEnv(custom);
	const literal = custom.apiKey?.trim();
	const directChoice = "direct";
	const envChoice = "env";
	const clearChoice = "clear";

	const picked = await selectMenuPanel(ctx, {
		title: "决策端点密钥",
		headerBadge: buildHeaderBadge(config, scope),
		items: [
			{
				value: directChoice,
				label: "直接填写密钥",
				valueBadge: literal ? maskSecret(literal) : "未设置",
				valueTone: literal ? "success" : "dim",
				hint: "保存在全局配置，文件权限 0600",
			},
			{
				value: envChoice,
				label: "改用环境变量",
				valueBadge: keyEnv.isSet ? `${keyEnv.name}（已设置）` : keyEnv.name,
				valueTone: keyEnv.isSet ? "success" : "warning",
				hint: "只保存变量名，不保存密钥本身",
			},
			...(literal
				? [
						{
							value: clearChoice,
							label: "清除已保存的密钥",
							valueBadge: "清除",
							valueTone: "warning" as DetailTone,
							hint: "清除后回退到环境变量",
						},
					]
				: []),
		],
	});
	if (!picked) return;

	if (picked === directChoice) {
		if (scope !== "global") {
			sendCommandOutput(ctx, "密钥只能保存在全局配置，请先把保存位置切换到全局。", "warning");
			return;
		}
		const value = await promptSecret(ctx, "输入决策端点密钥");
		if (value === undefined) return;
		const apiKey = value.trim();
		if (!apiKey) {
			sendCommandOutput(ctx, "密钥不能为空。", "warning");
			return;
		}
		applySystemOnePatch(ctx, runtime, { customEndpoint: { apiKey } }, scope);
		return;
	}

	if (picked === clearChoice) {
		applySystemOnePatch(ctx, runtime, { customEndpoint: { apiKey: "" } }, scope);
		return;
	}

	await editSystemOneApiKeyEnv(ctx, runtime, scope);
}

/** 交互式修改决策端点的密钥环境变量名 */
async function editSystemOneApiKeyEnv(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
): Promise<void> {
	const custom = runtime.getLoadedConfig().config.classifier.customEndpoint ?? {};
	const raw = await ctx.ui.input(
		"密钥环境变量名（留空使用默认 CLASSIFIER_API_KEY / TYPESAFE_API_KEY）",
		custom.apiKeyEnv ?? "",
	);
	if (raw === undefined) return;
	const trimmed = raw.trim();
	if (trimmed && !/^\$?[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
		sendCommandOutput(ctx, `环境变量名格式无效：${trimmed}`, "warning");
		return;
	}
	const apiKeyEnv = trimmed.replace(/^\$/, "");
	if (apiKeyEnv === (custom.apiKeyEnv ?? "")) return;
	applySystemOnePatch(ctx, runtime, { customEndpoint: { apiKeyEnv } }, scope);
}

async function promptClassifierTimeout(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
	options?: { silent?: boolean },
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const raw = await ctx.ui.input(
		`分类器超时时间（${MIN_CLASSIFIER_TIMEOUT_MS}~${MAX_CLASSIFIER_TIMEOUT_MS} 毫秒）`,
		String(config.classifier.timeoutMs),
	);
	if (raw === undefined || !raw.trim()) return;
	const num = Number(raw.trim());
	if (!Number.isInteger(num) || num < MIN_CLASSIFIER_TIMEOUT_MS || num > MAX_CLASSIFIER_TIMEOUT_MS) {
		sendCommandOutput(
			ctx,
			`超时时间必须是 ${MIN_CLASSIFIER_TIMEOUT_MS}~${MAX_CLASSIFIER_TIMEOUT_MS} 的整数。`,
			"warning",
		);
		return;
	}
	applyConfigPatch(
		ctx,
		runtime,
		{ classifier: { timeoutMs: num } },
		options?.silent ? undefined : (_cfg, savedPath) => `已将分类器超时时间设置为 ${num}ms（已保存至 ${savedPath}）`,
		scope,
	);
}

async function promptClassifierMinConfidence(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
	options?: { silent?: boolean },
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const raw = await ctx.ui.input("分类器最低置信度（0~1）", String(config.classifier.minConfidence));
	if (raw === undefined || !raw.trim()) return;
	const num = Number(raw.trim());
	if (!Number.isFinite(num) || num < 0 || num > 1) {
		sendCommandOutput(ctx, "最低置信度必须是 0~1 之间的数值。", "warning");
		return;
	}
	applyConfigPatch(
		ctx,
		runtime,
		{ classifier: { minConfidence: num } },
		options?.silent ? undefined : (_cfg, savedPath) => `已将分类器最低置信度设置为 ${num}（已保存至 ${savedPath}）`,
		scope,
	);
}

/** 交互式选择决策模型：自动发现或已检测到的专用决策模型 */
async function chooseDecisionModel(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	chain: readonly DiscoveredClassifier[],
	scope: SaveScope,
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const current = formatClassifierChoice(config);
	const autoChoice = "auto";

	const items: MenuPanelItem[] = [
		{
			value: autoChoice,
			label: "自动发现",
			valueBadge: current === autoChoice ? "当前" : undefined,
			valueTone: current === autoChoice ? "success" : undefined,
			hint: chain.length > 0 ? `按优先级选用，首选 ${shortModelLabel(chain[0]!.key)}` : "当前未检测到可用决策模型",
		},
		...chain.map((entry): MenuPanelItem => {
			const parsed = parseModelKey(entry.key);
			const isCurrent = entry.key === current;
			return {
				value: entry.key,
				label: parsed?.id ?? entry.key,
				valueBadge: isCurrent ? "当前" : undefined,
				valueTone: isCurrent ? "success" : undefined,
				hint: parsed?.provider ?? entry.key,
				selectLabel: isCurrent ? `${entry.key}（当前）` : entry.key,
			};
		}),
	];

	const picked = await selectMenuPanel(ctx, {
		title: "选择决策模型",
		headerBadge: buildHeaderBadge(config, scope),
		items,
		initialValue: current,
	});
	if (!picked || picked === current) return;
	const patch = classifierChoiceToPatch(picked);
	if (patch) applyConfigPatch(ctx, runtime, patch, undefined, scope);
}

async function handleClassifier(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	restArgs: string,
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const tokens = restArgs.trim().split(/\s+/).filter(Boolean);
	const sub = tokens[0]?.toLowerCase();

	if (!sub) {
		if (ctx.hasUI) {
			await openFusionHub(ctx, runtime, { initialTab: "decision" });
		} else {
			await listClassifiers(ctx, config);
		}
		return;
	}

	switch (sub) {
		case "list":
			await listClassifiers(ctx, config);
			return;
		case "import":
			importClassifierEndpoint(ctx, runtime);
			return;
		case "endpoint":
			handleClassifierEndpoint(ctx, runtime, config, tokens.slice(1));
			return;
		default: {
			const patch = classifierChoiceToPatch(tokens[0]!);
			if (!patch) {
				sendCommandOutput(ctx, CLASSIFIER_USAGE, "warning");
				return;
			}
			applyConfigPatch(ctx, runtime, patch, (cfg, savedPath) =>
				sub === "auto"
					? `已将决策分类器切换为 auto 自动发现（已保存至 ${savedPath}）`
					: `已将决策分类器设置为 ${formatClassifierChoice(cfg)}（已保存至 ${savedPath}）`,
			);
		}
	}
}

// ───────────────────────── 候选模型管理 ─────────────────────────

interface ManagedModelEntry {
	key: string;
	profile: CandidateModelProfile;
	available: boolean;
}

/** 列出可管理的候选模型：存在显式配置时使用配置列表，否则使用自动发现结果 */
function listManagedModels(
	ctx: ExtensionCommandContext,
	config: FusionRouterConfig,
): { entries: ManagedModelEntry[]; discovered: boolean } {
	const available = ctx.modelRegistry.getAvailable();
	const availableKeys = new Set(available.map((m) => modelKey(m.provider, m.id)));
	if (isManualPool(config)) {
		return {
			entries: config.models.map((profile) => {
				const key = modelKey(profile.provider, profile.id);
				return { key, profile, available: availableKeys.has(key) };
			}),
			discovered: false,
		};
	}
	return {
		entries: discoverCandidatesFromRegistry(available).map((profile) => ({
			key: modelKey(profile.provider, profile.id),
			profile,
			available: true,
		})),
		discovered: true,
	};
}

/** 列出可加入候选池的已认证物理模型：不在当前候选池中的部分，按提供商与模型 ID 排序 */
function listAddableModels(
	ctx: ExtensionCommandContext,
	config: FusionRouterConfig,
): Model<Api>[] {
	const inPool = new Set(listManagedModels(ctx, config).entries.map((entry) => entry.key));
	return ctx.modelRegistry
		.getAvailable()
		.filter((model) => !isVirtualCatalogModel(model) && !inPool.has(modelKey(model.provider, model.id)))
		.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
}

/** 解析模型键：必须是候选列表中的模型或当前已认证的物理模型 */
function resolveManagedModelKey(
	ctx: ExtensionCommandContext,
	config: FusionRouterConfig,
	rawKey: string | undefined,
): { provider: string; id: string; key: string } | string {
	const parsed = rawKey ? parseModelKey(rawKey) : undefined;
	if (!parsed) return "请提供 provider/model 格式的模型标识。";
	const key = modelKey(parsed.provider, parsed.id);
	const { entries } = listManagedModels(ctx, config);
	if (entries.some((e) => e.key === key)) return { ...parsed, key };
	const physical = ctx.modelRegistry
		.getAvailable()
		.find((m) => m.provider === parsed.provider && m.id === parsed.id && !isVirtualCatalogModel(m));
	if (physical) return { ...parsed, key };
	return `未找到已认证的模型：${key}`;
}

/** 构造候选模型修改补丁；处于自动发现状态时先将发现结果写入配置，保持候选池不变 */
function buildModelChangePatch(
	ctx: ExtensionCommandContext,
	config: FusionRouterConfig,
	change: CandidateModelPatch,
): PartialFusionRouterConfig {
	const { entries, discovered } = listManagedModels(ctx, config);
	const models: CandidateModelPatch[] = discovered ? entries.map((e) => ({ ...e.profile })) : [];
	models.push(change);
	return { models };
}

/** 判断停用某模型后是否仍保留至少 1 个已启用且可用的候选模型 */
function canDisableModel(ctx: ExtensionCommandContext, config: FusionRouterConfig, key: string): boolean {
	const { entries } = listManagedModels(ctx, config);
	return entries.some((e) => e.key !== key && e.profile.enabled && e.available);
}

/** 解析画像字段取值，返回补丁片段或错误说明 */
function parseProfileFieldValue(
	field: ProfileField,
	value: string,
): { patch: Omit<Partial<CandidateModelPatch>, "provider" | "id"> } | { error: string } {
	const trimmed = value.trim();
	switch (field) {
		case "priority": {
			const num = Number(trimmed);
			if (!Number.isInteger(num) || num < 1 || num > 100) return { error: "优先级必须是 1~100 的整数。" };
			return { patch: { priority: num } };
		}
		case "costTier":
			if (!(COST_TIERS as readonly string[]).includes(trimmed)) {
				return { error: `成本档位可选值：${COST_TIERS.join(", ")}` };
			}
			return { patch: { costTier: trimmed as CostTier } };
		case "thinking":
			if (trimmed === "auto") return { patch: { defaultThinking: null } };
			if (!(THINKING_LEVELS as readonly string[]).includes(trimmed)) {
				return { error: `思考强度可选值：auto, ${THINKING_LEVELS.join(", ")}` };
			}
			return { patch: { defaultThinking: trimmed as ModelThinkingLevel } };
		case "specialty":
			if (!trimmed) return { error: "擅长场景不能为空。" };
			return { patch: { specialty: trimmed } };
		case "avoid":
			return { patch: { avoid: trimmed === "clear" ? "" : trimmed } };
		case "label":
			if (!trimmed) return { error: "显示名称不能为空。" };
			return { patch: { label: trimmed } };
	}
}

function formatModelLine(entry: ManagedModelEntry, config: FusionRouterConfig, healthTracker: ModelHealthTracker): string {
	const p = entry.profile;
	const parts = [entry.key, p.enabled ? "启用" : "停用", p.costTier, `P${p.priority}`];
	if (p.defaultThinking) parts.push(`思考 ${p.defaultThinking}`);
	if (config.defaultModel === entry.key) parts.push("默认");
	if (!entry.available) {
		parts.push("未认证");
	} else {
		const health = healthTracker.getSnapshot(entry.key, config.health);
		if (health.status === "cooldown") parts.push(`冷却 ${formatDurationSeconds(health.remainingCooldownMs)}`);
	}
	return parts.join(" | ");
}

function getModelStatusBadge(
	entry: ManagedModelEntry,
	config: FusionRouterConfig,
	healthTracker: ModelHealthTracker,
): { text: string; tone: DetailTone } {
	const p = entry.profile;
	if (!p.enabled) return { text: "停用", tone: "dim" };
	if (!entry.available) return { text: "未认证", tone: "error" };
	const health = healthTracker.getSnapshot(entry.key, config.health);
	if (health.status === "cooldown") {
		return { text: `冷却 ${formatDurationSeconds(health.remainingCooldownMs)}`, tone: "warning" };
	}
	if (config.defaultModel === entry.key) return { text: "★ 默认", tone: "accent" };
	return { text: "启用", tone: "success" };
}

/** 将多行文本压成单行预览，用于行内说明 */
function previewText(text: string | undefined): string {
	return (text ?? "").replace(/\s+/g, " ").trim();
}

function listModels(ctx: ExtensionCommandContext, runtime: FusionCommandRuntime): void {
	const config = runtime.getLoadedConfig().config;
	const { entries, discovered } = listManagedModels(ctx, config);
	if (entries.length === 0) {
		sendCommandOutput(ctx, "当前没有可用的已认证物理模型。", "warning");
		return;
	}
	const healthTracker = runtime.getHealthTracker();
	const lines = [`候选物理模型池 (${entries.length} 个，${discovered ? "自动发现" : "配置文件"}):`];
	for (const entry of entries) {
		lines.push(`- ${formatModelLine(entry, config, healthTracker)}`);
	}
	sendCommandOutput(ctx, lines.join("\n"));
}

function importModels(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope?: SaveScope,
	options?: { silent?: boolean },
): void {
	const discovered = discoverCandidatesFromRegistry(ctx.modelRegistry.getAvailable());
	if (discovered.length === 0) {
		sendCommandOutput(ctx, "未发现可导入的已认证物理模型。", "warning");
		return;
	}
	applyConfigPatch(
		ctx,
		runtime,
		{ models: discovered },
		options?.silent ? undefined : (_cfg, savedPath) => `已导入 ${discovered.length} 个候选物理模型并保存至 ${savedPath}`,
		scope,
	);
}

/**
 * 从候选池移除模型：
 * - 已配置时删除目标层级中的条目；该层未定义该模型时不写入并提示切换保存位置
 * - 自动发现时把候选池固定为其余模型
 * 返回是否已移除
 */
function removeModelFromPool(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	key: string,
	scope: SaveScope,
): boolean {
	const config = runtime.getLoadedConfig().config;
	const { entries, discovered } = listManagedModels(ctx, config);
	const entry = entries.find((candidate) => candidate.key === key);
	if (!entry) return false;

	if (discovered) {
		// 自动发现状态下移除：把候选池固定为其余模型，并关闭自动发现，删空后不再拉回
		const others = entries.filter((candidate) => candidate.key !== key).map((candidate) => ({ ...candidate.profile }));
		return applyConfigPatch(ctx, runtime, { models: others, autoDiscover: false }, undefined, scope) !== undefined;
	}

	try {
		const { removed, config: reloaded } = runtime.removeModelFromConfig(entry.profile.provider, entry.profile.id, scope);
		updateRouterStatusBar(ctx, reloaded, runtime.getLastState());
		if (!removed) {
			sendCommandOutput(ctx, `${scopeLabel(scope)}配置未定义 ${key}，请切换到定义它的配置层后再移除。`, "warning");
			return false;
		}
		if (reloaded.models.some((model) => modelKey(model.provider, model.id) === key)) {
			sendCommandOutput(ctx, `已从${scopeLabel(scope)}配置移除 ${key}，另一层配置仍定义了该模型。`, "warning");
		}
		return true;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		sendCommandOutput(ctx, `保存配置失败：${message}`, "error");
		return false;
	}
}

function setModelEnabled(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	rawKey: string | undefined,
	enabled: boolean,
	scope?: SaveScope,
	options?: { silent?: boolean },
): void {
	const config = runtime.getLoadedConfig().config;
	const target = resolveManagedModelKey(ctx, config, rawKey);
	if (typeof target === "string") {
		sendCommandOutput(ctx, target, "warning");
		return;
	}
	if (!enabled && !canDisableModel(ctx, config, target.key)) {
		sendCommandOutput(ctx, "至少需要保留 1 个已启用且可用的候选模型。", "warning");
		return;
	}
	applyConfigPatch(
		ctx,
		runtime,
		buildModelChangePatch(ctx, config, { provider: target.provider, id: target.id, enabled }),
		options?.silent
			? undefined
			: (_cfg, savedPath) => `已${enabled ? "启用" : "停用"}候选模型 ${target.key}（已保存至 ${savedPath}）`,
		scope,
	);
}

function setDefaultModel(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	rawKey: string | undefined,
	scope?: SaveScope,
	options?: { silent?: boolean },
): void {
	const config = runtime.getLoadedConfig().config;
	if (rawKey?.toLowerCase() === "clear") {
		applyConfigPatch(
			ctx,
			runtime,
			{ defaultModel: "" },
			options?.silent ? undefined : (_cfg, savedPath) => `已清除默认回退模型（已保存至 ${savedPath}）`,
			scope,
		);
		return;
	}
	const target = resolveManagedModelKey(ctx, config, rawKey);
	if (typeof target === "string") {
		sendCommandOutput(ctx, target, "warning");
		return;
	}
	applyConfigPatch(
		ctx,
		runtime,
		{ defaultModel: target.key },
		options?.silent ? undefined : (_cfg, savedPath) => `已将默认回退模型设置为 ${target.key}（已保存至 ${savedPath}）`,
		scope,
	);
}

function setModelField(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	rawKey: string | undefined,
	field: string | undefined,
	value: string,
	scope?: SaveScope,
	options?: { silent?: boolean },
): void {
	const config = runtime.getLoadedConfig().config;
	const target = resolveManagedModelKey(ctx, config, rawKey);
	if (typeof target === "string") {
		sendCommandOutput(ctx, target, "warning");
		return;
	}
	if (!field || !(PROFILE_FIELDS as readonly string[]).includes(field)) {
		sendCommandOutput(ctx, `可修改字段：${PROFILE_FIELDS.join(", ")}`, "warning");
		return;
	}
	const parsed = parseProfileFieldValue(field as ProfileField, value);
	if ("error" in parsed) {
		sendCommandOutput(ctx, parsed.error, "warning");
		return;
	}
	applyConfigPatch(
		ctx,
		runtime,
		buildModelChangePatch(ctx, config, { provider: target.provider, id: target.id, ...parsed.patch }),
		options?.silent ? undefined : (_cfg, savedPath) => `已更新候选模型 ${target.key} 的 ${field}（已保存至 ${savedPath}）`,
		scope,
	);
}

/** 交互式查看并编辑单个候选模型（单栏固定列表，修改后保持打开直至退出） */
async function editManagedModel(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	key: string,
	scope: SaveScope,
): Promise<void> {
	const silent = { silent: true };
	const autoThinking = "auto";
	let lastPicked: string | undefined;

	for (;;) {
		const config = runtime.getLoadedConfig().config;
		const entry = listManagedModels(ctx, config).entries.find((e) => e.key === key);
		if (!entry) return;
		const p = entry.profile;
		const isDefault = config.defaultModel === key;

		const items: MenuPanelItem[] = [
			{
				value: "toggleEnabled",
				label: "启用",
				valueBadge: p.enabled ? "已启用" : "已停用",
				valueTone: boolTone(p.enabled),
				hint: "Enter 切换",
			},
			{
				value: "toggleDefault",
				label: "默认回退",
				valueBadge: isDefault ? "当前默认" : "否",
				valueTone: isDefault ? "accent" : "dim",
				hint: "决策不可用时使用",
			},
			{
				value: "priority",
				label: "优先级",
				valueBadge: String(p.priority),
				valueTone: "text",
				hint: "1~100，越大越优先",
			},
			{
				value: "costTier",
				label: "成本档位",
				valueBadge: costTierLabel(p.costTier),
				valueTone: "text",
				hint: "经济 · 均衡 · 旗舰",
			},
			{
				value: "thinking",
				label: "思考强度",
				valueBadge: p.defaultThinking ?? autoThinking,
				valueTone: p.defaultThinking ? "text" : "muted",
				hint: "决策未指定时使用",
			},
			{
				value: "specialty",
				label: "擅长场景",
				valueBadge: p.specialty ? "已设置" : "未设置",
				valueTone: p.specialty ? "success" : "dim",
				hint: previewText(p.specialty) || "供决策模型参考",
			},
			{
				value: "avoid",
				label: "不适用场景",
				valueBadge: p.avoid ? "已设置" : "未设置",
				valueTone: p.avoid ? "warning" : "dim",
				hint: previewText(p.avoid) || "留空表示不限制",
			},
			{
				value: "label",
				label: "显示名称",
				valueBadge: p.label || p.id,
				valueTone: "muted",
				hint: entry.key,
			},
			{
				value: "remove",
				label: "移除",
				valueBadge: "移除 ›",
				valueTone: "warning",
				hint: "从候选池中删除该模型",
			},
		];

		const picked = await selectMenuPanel(ctx, {
			title: `模型 · ${p.id}`,
			headerBadge: buildHeaderBadge(config, scope),
			items,
			initialValue: lastPicked,
		});
		if (!picked) return;
		lastPicked = picked;

		switch (picked) {
			case "toggleEnabled":
				setModelEnabled(ctx, runtime, key, !p.enabled, scope, silent);
				break;
			case "toggleDefault":
				setDefaultModel(ctx, runtime, isDefault ? "clear" : key, scope, silent);
				break;
			case "priority": {
				const value = await ctx.ui.input("优先级（1~100）", String(p.priority));
				if (value !== undefined && value.trim()) setModelField(ctx, runtime, key, "priority", value, scope, silent);
				break;
			}
			case "costTier": {
				const value = await selectMenuPanel(ctx, {
					title: "成本档位",
					items: COST_TIERS.map((tier) => ({
						value: tier,
						label: costTierLabel(tier),
						valueBadge: tier === p.costTier ? "当前" : undefined,
						valueTone: tier === p.costTier ? ("success" as DetailTone) : undefined,
					})),
					initialValue: p.costTier,
				});
				if (value) setModelField(ctx, runtime, key, "costTier", value, scope, silent);
				break;
			}
			case "thinking": {
				const current = p.defaultThinking ?? autoThinking;
				const value = await selectMenuPanel(ctx, {
					title: "思考强度",
					items: [autoThinking, ...THINKING_LEVELS].map((level) => ({
						value: level,
						label: level,
						valueBadge: level === current ? "当前" : undefined,
						valueTone: level === current ? ("success" as DetailTone) : undefined,
					})),
					initialValue: current,
				});
				if (value) setModelField(ctx, runtime, key, "thinking", value, scope, silent);
				break;
			}
			case "specialty": {
				const value = await ctx.ui.editor("擅长场景", p.specialty);
				if (value !== undefined) setModelField(ctx, runtime, key, "specialty", value, scope, silent);
				break;
			}
			case "avoid": {
				const value = await ctx.ui.editor("不适用场景（留空表示清除）", p.avoid ?? "");
				if (value !== undefined) setModelField(ctx, runtime, key, "avoid", value.trim() ? value : "clear", scope, silent);
				break;
			}
			case "label": {
				const value = await ctx.ui.input("显示名称", p.label ?? p.id);
				if (value !== undefined && value.trim()) setModelField(ctx, runtime, key, "label", value, scope, silent);
				break;
			}
			case "remove":
				removeModelFromPool(ctx, runtime, key, scope);
				return;
		}
	}
}

/** 交互式从 Pi 模型列表中选择模型加入候选池；自动发现状态下先写入当前发现结果，保持候选池其余部分不变 */
async function promptAddModel(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const addable = listAddableModels(ctx, config);
	if (addable.length === 0) {
		sendCommandOutput(ctx, "没有可添加的已认证物理模型。", "info");
		return;
	}

	const picked = await selectMenuPanel(ctx, {
		title: `添加模型（${addable.length} 个可用）`,
		headerBadge: buildHeaderBadge(config, scope),
		items: addable.map((model) => {
			const inferred = inferFamilyProfile(model);
			return {
				value: modelKey(model.provider, model.id),
				label: model.id,
				hint: `${model.provider} · ${costTierLabel(inferred.costTier)} · P${inferred.priority}`,
				selectLabel: `${model.provider}/${model.id}`,
			};
		}),
	});
	if (!picked) return;

	const target = addable.find((model) => modelKey(model.provider, model.id) === picked);
	if (!target) return;
	const inferred = inferFamilyProfile(target);
	const latest = runtime.getLoadedConfig().config;
	applyConfigPatch(
		ctx,
		runtime,
		buildModelChangePatch(ctx, latest, {
			provider: target.provider,
			id: target.id,
			label: target.name || target.id,
			enabled: true,
			priority: inferred.priority,
			costTier: inferred.costTier,
			specialty: inferred.specialty,
			avoid: inferred.avoid,
		}),
		undefined,
		scope,
	);
}

/** 交互式选择默认回退模型 */
async function promptSelectDefaultModel(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const { entries } = listManagedModels(ctx, config);
	const clearChoice = "clear";

	const picked = await selectMenuPanel(ctx, {
		title: "默认回退模型",
		headerBadge: buildHeaderBadge(config, scope),
		items: [
			{
				value: clearChoice,
				label: "按优先级",
				valueBadge: config.defaultModel ? undefined : "当前",
				valueTone: config.defaultModel ? undefined : "success",
				hint: "使用优先级最高的可用模型",
			},
			...entries.map((entry) => {
				const isCurrent = entry.key === config.defaultModel;
				return {
					value: entry.key,
					label: entry.profile.id,
					valueBadge: isCurrent ? "当前" : undefined,
					valueTone: isCurrent ? ("success" as DetailTone) : undefined,
					hint: entry.profile.provider,
					selectLabel: isCurrent ? `${entry.key}（当前）` : entry.key,
				};
			}),
		],
		initialValue: config.defaultModel ?? clearChoice,
	});
	if (!picked || picked === config.defaultModel) return;
	setDefaultModel(ctx, runtime, picked === clearChoice ? "clear" : picked, scope, { silent: true });
}

async function handleModels(ctx: ExtensionCommandContext, runtime: FusionCommandRuntime, restArgs: string): Promise<void> {
	const tokens = restArgs.trim().split(/\s+/).filter(Boolean);
	const sub = tokens[0]?.toLowerCase();

	if (!sub) {
		if (ctx.hasUI) {
			await openFusionHub(ctx, runtime, { initialTab: "models" });
		} else {
			listModels(ctx, runtime);
		}
		return;
	}

	switch (sub) {
		case "list":
			listModels(ctx, runtime);
			return;
		case "import":
			importModels(ctx, runtime);
			return;
		case "enable":
		case "disable":
			setModelEnabled(ctx, runtime, tokens[1], sub === "enable");
			return;
		case "default":
			setDefaultModel(ctx, runtime, tokens[1]);
			return;
		case "set":
			setModelField(ctx, runtime, tokens[1], tokens[2], tokens.slice(3).join(" "));
			return;
		default:
			sendCommandOutput(ctx, MODELS_USAGE, "warning");
	}
}

// ───────────────────────── 健康管理与干跑测试 ─────────────────────────

function buildHealthReport(ctx: ExtensionCommandContext, runtime: FusionCommandRuntime) {
	const config = runtime.getLoadedConfig().config;
	const tracker = runtime.getHealthTracker();
	const pool = buildCandidatePool({
		modelRegistry: ctx.modelRegistry,
		config,
		healthTracker: tracker,
	});
	const keys = pool.allResolved.map((c) => c.key);
	const snapshots = tracker.listSnapshots(keys, config.health);

	const lines = [
		`冷却追踪：${boolLabel(config.health.enabled)}   故障自动转移：${boolLabel(config.health.autoFailover)}`,
		`冷却时长：${config.health.cooldownSeconds}s ~ ${config.health.maxCooldownSeconds}s`,
		"",
	];
	if (snapshots.length === 0) {
		lines.push("暂无已追踪的模型健康记录。");
	} else {
		for (const s of snapshots) {
			if (s.status === "healthy") {
				lines.push(`- ${s.key}: 健康`);
			} else if (s.status === "cooldown") {
				lines.push(
					`- ${s.key}: 冷却中 (${formatDurationSeconds(s.remainingCooldownMs)}，连续失败 ${s.consecutiveFailures} 次，${s.lastSummary ?? "异常"})`,
				);
			} else {
				lines.push(`- ${s.key}: 待恢复探测 (历史失败 ${s.consecutiveFailures} 次)`);
			}
		}
	}
	return { text: lines.join("\n"), lines, snapshots };
}

async function promptCooldownSeconds(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
	options?: { silent?: boolean },
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const raw = await ctx.ui.input("基础冷却时长（5~3600 秒）", String(config.health.cooldownSeconds));
	if (raw === undefined || !raw.trim()) return;
	const num = Number(raw.trim());
	if (!Number.isInteger(num) || num < 5 || num > 3600) {
		sendCommandOutput(ctx, "基础冷却时长必须是 5~3600 的整数秒。", "warning");
		return;
	}
	applyConfigPatch(
		ctx,
		runtime,
		{ health: { cooldownSeconds: num } },
		options?.silent ? undefined : (_cfg, savedPath) => `已将基础冷却时长设置为 ${num}s（已保存至 ${savedPath}）`,
		scope,
	);
}

async function promptMaxCooldownSeconds(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	scope: SaveScope,
	options?: { silent?: boolean },
): Promise<void> {
	const config = runtime.getLoadedConfig().config;
	const minAllowed = config.health.cooldownSeconds;
	const raw = await ctx.ui.input(
		`最大冷却时长（${minAllowed}~86400 秒）`,
		String(config.health.maxCooldownSeconds),
	);
	if (raw === undefined || !raw.trim()) return;
	const num = Number(raw.trim());
	if (!Number.isInteger(num) || num < minAllowed || num > 86400) {
		sendCommandOutput(ctx, `最大冷却时长必须是 ${minAllowed}~86400 的整数秒。`, "warning");
		return;
	}
	applyConfigPatch(
		ctx,
		runtime,
		{ health: { maxCooldownSeconds: num } },
		options?.silent ? undefined : (_cfg, savedPath) => `已将最大冷却时长设置为 ${num}s（已保存至 ${savedPath}）`,
		scope,
	);
}

async function handleHealth(ctx: ExtensionCommandContext, runtime: FusionCommandRuntime, restArgs: string): Promise<void> {
	const tracker = runtime.getHealthTracker();
	const tokens = restArgs.trim().split(/\s+/).filter(Boolean);
	const sub = tokens[0]?.toLowerCase();

	if (sub === "manage") {
		if (ctx.hasUI) {
			await openFusionHub(ctx, runtime, { initialTab: "health" });
		} else {
			sendCommandOutput(ctx, buildHealthReport(ctx, runtime).text);
		}
		return;
	}

	if (sub === "reset") {
		const target = tokens[1];
		tracker.reset(target);
		sendCommandOutput(ctx, target ? `已重置模型健康状态: ${target}` : "已重置全部模型健康状态。");
		return;
	}

	const { text, snapshots } = buildHealthReport(ctx, runtime);
	if (snapshots.length === 0) {
		sendCommandOutput(ctx, "暂无已追踪的模型健康记录。");
		return;
	}
	sendCommandOutput(ctx, text);
}

interface DryRunTestResult {
	text: string;
	summaryLine: string;
	level: "info" | "warning";
}

async function executeDryRunTest(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	promptText: string,
): Promise<DryRunTestResult> {
	const config = runtime.getLoadedConfig().config;
	const pool = buildCandidatePool({
		modelRegistry: ctx.modelRegistry,
		config,
		healthTracker: runtime.getHealthTracker(),
	});

	if (pool.forDecision.length === 0) {
		const msg = "没有可用于测试的候选模型。";
		return { text: msg, summaryLine: msg, level: "warning" };
	}

	const classifiers = await resolveClassifierChain(ctx.modelRegistry, config.classifier);
	if (classifiers.length === 0) {
		const msg = "未检测到可用的专用分类器模型。";
		return { text: msg, summaryLine: msg, level: "warning" };
	}

	const samplePrompt = promptText.trim() || DEFAULT_TEST_PROMPT;
	const summary = buildClassifierInputSummary({
		messages: [{ role: "user", content: samplePrompt, timestamp: Date.now() }],
		turnStepCount: 0,
		consecutiveToolErrors: 0,
	});
	const classifierContext = buildClassifierContext({
		summary,
		candidates: pool.forDecision,
		efforts: config.efforts,
		preferences: config.preferences,
		includeSwitchBenefit: false,
	});

	const decision = await runClassifierDecision({
		modelRegistry: ctx.modelRegistry,
		classifiers,
		context: classifierContext,
		timeoutMs: config.classifier.timeoutMs,
	});

	if (!decision) {
		const msg = "分类器测试调用失败或超时，请检查网络连接与凭据。";
		return { text: msg, summaryLine: msg, level: "warning" };
	}

	const matched = pool.forDecision.find((c) => c.key === decision.selectedModelKey);
	const resolvedThinking = matched
		? resolveThinkingLevel({
				physicalModel: matched.model,
				profile: matched.profile,
				requestedThinkingLevel: ctx.model?.reasoning ? "medium" : "off",
				classifierEffortLabel: decision.effortLabel,
				thinkingMode: config.thinkingMode,
			})
		: decision.effortLabel;

	const confidencePct = Math.round(decision.selectedModelConfidence * 100);
	const lines = [
		`干跑路由测试结果:`,
		`测试输入: ${samplePrompt}`,
		`分类器: ${decision.classifierModelKey} (${decision.latencyMs}ms)`,
		`推荐模型: ${decision.selectedModelKey} (置信度 ${confidencePct}%)`,
		`思考强度: ${decision.effortLabel} → 适配后 ${resolvedThinking}`,
	];
	const summaryLine = `推荐 ${shortModelLabel(decision.selectedModelKey)} (${confidencePct}%) · ${resolvedThinking} · ${decision.latencyMs}ms`;
	return { text: lines.join("\n"), summaryLine, level: "info" };
}

async function handleTest(ctx: ExtensionCommandContext, runtime: FusionCommandRuntime, promptText: string): Promise<void> {
	const result = await executeDryRunTest(ctx, runtime, promptText);
	sendCommandOutput(ctx, result.text, result.level);
}

// ───────────────────────── /fusion 控制中心（5 分区固定列表） ─────────────────────────

type HubTabId = "overview" | "policy" | "models" | "decision" | "health";

interface ProbeResult {
	/** 探测目标模型键；未检测到模型时为 undefined */
	key: string | undefined;
	ok: boolean;
	text: string;
}

/**
 * 打开 /fusion 控制中心：分为「概览」「策略」「模型」「决策」「健康」5 个标签页，
 * 采用全宽三列固定列表（名称 + 固定槽位状态值 + 精简说明）。
 */
async function openFusionHub(
	ctx: ExtensionCommandContext,
	runtime: FusionCommandRuntime,
	options?: { initialTab?: HubTabId },
): Promise<void> {
	const scopeRef: ScopeRef = { value: defaultSaveScope(runtime) };
	const piClassifierHints = readPiClassifierEndpointHints();
	let cachedClassifiers: DiscoveredClassifier[] = [];
	let lastTestResult: DryRunTestResult | undefined;
	let lastProbe: ProbeResult | undefined;

	const refreshClassifiers = async (): Promise<void> => {
		// 端点注册变更后先刷新模型注册表，避免读到旧的可用状态
		if (typeof ctx.modelRegistry.refresh === "function") {
			try {
				await ctx.modelRegistry.refresh({ allowNetwork: false });
			} catch {
				// 刷新失败时沿用当前注册表
			}
		}
		cachedClassifiers = await resolveClassifierChain(
			ctx.modelRegistry,
			runtime.getLoadedConfig().config.classifier,
		);
	};
	await refreshClassifiers();

	/** 面板内保存配置：成功时静默保存并由界面就地反馈，失败时提示错误。返回是否成功 */
	const savePatch = async (patch: PartialFusionRouterConfig, after?: () => Promise<void> | void): Promise<boolean> => {
		const saved = applyConfigPatch(ctx, runtime, patch, undefined, scopeRef.value);
		if (!saved) return false;
		if (after) await after();
		return true;
	};

	const runPromptDryTest = async (): Promise<void> => {
		const rawPrompt = await ctx.ui.input("干跑测试任务描述", DEFAULT_TEST_PROMPT);
		if (rawPrompt === undefined) return;
		lastTestResult = await executeDryRunTest(ctx, runtime, rawPrompt);
		sendCommandOutput(ctx, lastTestResult.text, lastTestResult.level);
	};

	/** 对指定决策模型发起一次最小请求，结果写入 lastProbe 并提示 */
	const runProbe = async (entry: DiscoveredClassifier | undefined): Promise<void> => {
		if (!entry) {
			lastProbe = { key: undefined, ok: false, text: "未检测到可用的决策模型" };
			sendCommandOutput(ctx, lastProbe.text, "warning");
			return;
		}
		const result = await probeClassifier({
			modelRegistry: ctx.modelRegistry,
			classifier: entry,
			timeoutMs: runtime.getLoadedConfig().config.classifier.timeoutMs,
		});
		lastProbe = result.ok
			? { key: entry.key, ok: true, text: `可用 · ${result.latencyMs}ms · ${shortModelLabel(entry.key)}` }
			: { key: entry.key, ok: false, text: `不可用 · ${result.message ?? "请求失败"}` };
		sendCommandOutput(ctx, `决策模型${lastProbe.text}`, result.ok ? "info" : "warning");
	};

	await openTabbedSplitWorkspace(
		ctx,
		() => {
			const loaded = runtime.getLoadedConfig();
			const config = loaded.config;
			const state = runtime.getLastState();
			const healthTracker = runtime.getHealthTracker();
			const pool = buildCandidatePool({
				modelRegistry: ctx.modelRegistry,
				config,
				healthTracker,
			});

			const rawExplainLines = buildExplainLines(state);
			const explainLines = rawExplainLines.length > 1 ? rawExplainLines.slice(1) : rawExplainLines;
			const degradedSnapshots = healthTracker
				.listSnapshots(pool.allResolved.map((c) => c.key), config.health)
				.filter((s) => s.status !== "healthy");
			const coolingSnapshots = degradedSnapshots.filter((s) => s.status === "cooldown");
			const coolingCount = coolingSnapshots.length;
			const availableCount = pool.allResolved.length - coolingCount;

			const stateSummary = state ? `${shortModelLabel(state.selectedModel)} · ${state.thinkingLevel}` : "待命";
			const primaryClassifier = cachedClassifiers[0]?.key;
			const classifierSummary = primaryClassifier ? shortModelLabel(primaryClassifier) : "未检测到";
			const customTarget = resolveCustomClassifierTarget(config.classifier);

			// 顶栏固定单行关键指标（永不折行）
			const summarySegments: SummarySegment[] = [
				{ label: "当前", value: stateSummary, tone: state ? "accent" : "muted" },
				{ label: "决策", value: classifierSummary, tone: primaryClassifier ? "text" : "warning" },
				{
					label: "候选",
					value: coolingCount > 0
						? `${availableCount}/${pool.allResolved.length} · 冷却 ${coolingCount}`
						: `${availableCount}/${pool.allResolved.length}`,
					tone: coolingCount > 0 ? "warning" : "success",
				},
			];

			const errCount = config.redecision.redecideOnConsecutiveToolErrors;
			const reviewSteps = config.redecision.periodicReviewSteps;
			const errValues = Array.from(new Set(["0", "1", "2", "3", "4", "5", String(errCount)]));
			const stepValues = Array.from(new Set(["0", "4", "8", "12", "16", "24", String(reviewSteps)]));

			// ── 分区 1：概览 ──
			const overviewItems: WorkspaceItem[] = [
				{
					id: "enabled",
					label: "路由开关",
					value: boolLabel(config.enabled),
					valueTone: boolTone(config.enabled),
					hint: config.enabled ? `入口 ${config.virtualModel.provider}/${config.virtualModel.id}` : "停用后固定用默认模型",
					allowSpace: true,
					onActivate: () => {
						void savePatch({ enabled: !config.enabled });
					},
				},
				{
					id: "mode",
					label: "运行模式",
					value: modeLabel(config.mode),
					valueTone: config.mode === "observe" ? "warning" : "success",
					hint: config.mode === "observe" ? "只记录推荐，仍派发默认模型" : "按决策切换模型与思考强度",
					allowSpace: true,
					onActivate: () => {
						void savePatch({ mode: config.mode === "auto" ? "observe" : "auto" });
					},
				},
				{
					id: "explain",
					label: "最近决策",
					value: state ? triggerLabel(state.lastDecision.trigger) : "暂无",
					valueTone: state ? "text" : "dim",
					hint: state ? previewText(state.lastDecision.reason) : "尚无决策记录",
					onActivate: async () => {
						await selectMenuPanel(ctx, {
							title: "最近决策",
							headerBadge: buildHeaderBadge(config, scopeRef.value),
							details: explainLines.join("\n"),
							infoLines: explainLines,
							items: [{ value: "back", label: "返回" }],
						});
					},
				},
				{
					id: "dryRunTest",
					label: "干跑测试",
					value: "运行 ›",
					valueTone: "accent",
					hint: lastTestResult ? lastTestResult.summaryLine : "输入任务试一次选路",
					hintTone: lastTestResult ? (lastTestResult.level === "warning" ? "warning" : "success") : undefined,
					onActivate: async () => {
						await runPromptDryTest();
					},
				},
				{
					id: "reload",
					label: "重载配置",
					value: loaded.projectExists ? "全局+项目" : "全局",
					valueTone: "muted",
					hint: "重新读取配置文件",
					onActivate: async () => {
						reloadConfiguration(ctx, runtime);
						await refreshClassifiers();
					},
				},
				{
					id: "saveScope",
					label: "保存位置",
					value: scopeLabel(scopeRef.value),
					valueTone: "accent",
					hint: compactPath(scopeRef.value === "project" ? loaded.projectPath : loaded.globalPath),
					allowSpace: true,
					onActivate: () => {
						scopeRef.value = scopeRef.value === "project" ? "global" : "project";
					},
				},
			];

			// ── 分区 2：策略 ──
			const makePolicyItem = (params: {
				id: string;
				label: string;
				value: string;
				valueTone?: DetailTone;
				hint: string;
				allowSpace?: boolean;
				run: () => void | Promise<void>;
			}): WorkspaceItem => ({
				id: params.id,
				label: params.label,
				value: params.value,
				valueTone: params.valueTone,
				hint: params.hint,
				allowSpace: params.allowSpace ?? true,
				onActivate: async () => {
					await params.run();
				},
			});

			const policyItems: WorkspaceItem[] = [
				makePolicyItem({
					id: "thinkingMode",
					label: "思考强度",
					value: thinkingModeLabel(config.thinkingMode),
					valueTone: "text",
					hint: "分类器 · 透传 · 画像默认",
					run: () => {
						void savePatch({
							thinkingMode: cycleString(config.thinkingMode, ["auto", "passthrough", "profile-default"] as const),
						});
					},
				}),
				makePolicyItem({
					id: "stickyDuringToolLoop",
					label: "工具循环保持",
					value: boolLabel(config.redecision.stickyDuringToolLoop),
					valueTone: boolTone(config.redecision.stickyDuringToolLoop),
					hint: "工具调用期间不换模型",
					run: () => {
						void savePatch({ redecision: { stickyDuringToolLoop: !config.redecision.stickyDuringToolLoop } });
					},
				}),
				makePolicyItem({
					id: "redecideOnTaskShift",
					label: "新消息重决策",
					value: boolLabel(config.redecision.redecideOnTaskShift),
					valueTone: boolTone(config.redecision.redecideOnTaskShift),
					hint: "每条新消息重新选路",
					run: () => {
						void savePatch({ redecision: { redecideOnTaskShift: !config.redecision.redecideOnTaskShift } });
					},
				}),
				makePolicyItem({
					id: "protectThinkingSignature",
					label: "思考签名保护",
					value: boolLabel(config.redecision.protectThinkingSignature),
					valueTone: boolTone(config.redecision.protectThinkingSignature),
					hint: "有思考块时暂停周期复查",
					run: () => {
						void savePatch({ redecision: { protectThinkingSignature: !config.redecision.protectThinkingSignature } });
					},
				}),
				makePolicyItem({
					id: "redecideOnConsecutiveToolErrors",
					label: "报错重选阈值",
					value: errCount > 0 ? `${errCount} 次` : "关闭",
					valueTone: errCount > 0 ? "text" : "dim",
					hint: "连续报错达到后重新选路",
					run: () => {
						void savePatch({
							redecision: { redecideOnConsecutiveToolErrors: Number(cycleString(String(errCount), errValues)) },
						});
					},
				}),
				makePolicyItem({
					id: "periodicReviewSteps",
					label: "周期复查",
					value: reviewSteps > 0 ? `${reviewSteps} 步` : "关闭",
					valueTone: reviewSteps > 0 ? "text" : "dim",
					hint: "每隔多少步重新评估",
					run: () => {
						void savePatch({
							redecision: { periodicReviewSteps: Number(cycleString(String(reviewSteps), stepValues)) },
						});
					},
				}),
				makePolicyItem({
					id: "minSwitchBenefitConfidence",
					label: "切换置信度",
					value: String(config.redecision.minSwitchBenefitConfidence),
					valueTone: "text",
					allowSpace: false,
					hint: "达到才换模型（0~1）",
					run: async () => {
						const raw = await ctx.ui.input("切换置信度（0~1）", String(config.redecision.minSwitchBenefitConfidence));
						if (raw === undefined || !raw.trim()) return;
						const num = Number(raw.trim());
						if (!Number.isFinite(num) || num < 0 || num > 1) {
							sendCommandOutput(ctx, "切换置信度必须是 0~1 之间的数值。", "warning");
							return;
						}
						await savePatch({ redecision: { minSwitchBenefitConfidence: num } });
					},
				}),
				makePolicyItem({
					id: "preferences",
					label: "路由偏好",
					value: config.preferences ? "已设置" : "未设置",
					valueTone: config.preferences ? "success" : "dim",
					allowSpace: false,
					hint: config.preferences ? previewText(config.preferences) : "告诉决策模型你的偏好",
					run: async () => {
						const edited = await ctx.ui.editor("路由偏好（留空保存表示清空）", config.preferences);
						if (edited === undefined) return;
						await savePatch({ preferences: edited.trim() });
					},
				}),
			];

			// ── 分区 3：模型 ──
			const { entries: managedEntries } = listManagedModels(ctx, config);
			const addableCount = listAddableModels(ctx, config).length;
			const autoDiscoverOn = !isManualPool(config);
			const duplicatedIds = new Set(
				managedEntries.map((e) => e.profile.id).filter((id) => managedEntries.filter((e) => e.profile.id === id).length > 1),
			);

			const modelItems: WorkspaceItem[] = [
				{
					id: "defaultModel",
					label: "默认回退模型",
					value: config.defaultModel ? shortModelLabel(config.defaultModel) : "按优先级",
					valueTone: config.defaultModel ? "accent" : "dim",
					hint: config.defaultModel
						? `${parseModelKey(config.defaultModel)?.provider ?? ""} · 决策不可用时使用`
						: "决策不可用时用优先级最高者",
					onActivate: async () => {
						await promptSelectDefaultModel(ctx, runtime, scopeRef.value);
					},
				},
				{
					id: "fallbackChain",
					label: "备用回退链",
					value: config.fallbackChain.length > 0 ? `${config.fallbackChain.length} 个` : "未设置",
					valueTone: config.fallbackChain.length > 0 ? "success" : "dim",
					hint: config.fallbackChain.length > 0
						? config.fallbackChain.map(shortModelLabel).join(" → ")
						: "决策不可用时的模型顺序",
					onActivate: async () => {
						const raw = await ctx.ui.input(
							"备用回退链（多个 provider/model 用逗号或空格分隔，留空表示清空）",
							config.fallbackChain.join(", "),
						);
						if (raw === undefined) return;
						const items = raw
							.split(/[,\s]+/)
							.map((s) => s.trim())
							.filter(Boolean);
						const invalid = items.find((item) => !parseModelKey(item));
						if (invalid) {
							sendCommandOutput(ctx, `模型标识格式无效（应为 provider/model）：${invalid}`, "warning");
							return;
						}
						await savePatch({ fallbackChain: items });
					},
				},
				{
					id: "importModels",
					label: "导入已认证模型",
					value: "导入 ›",
					valueTone: "muted",
					hint: "把全部已认证物理模型写入配置",
					onActivate: () => {
						importModels(ctx, runtime, scopeRef.value, { silent: true });
					},
				},
				{
					id: "addModel",
					label: "添加模型",
					value: "添加 ›",
					valueTone: "muted",
					hint: `从 Pi 模型列表选择（${addableCount} 个可添加）`,
					onActivate: async () => {
						await promptAddModel(ctx, runtime, scopeRef.value);
					},
				},
				{
					id: "autoDiscover",
					label: "自动发现",
					value: autoDiscoverOn ? "开启" : "关闭",
					valueTone: autoDiscoverOn ? "success" : "dim",
					hint: autoDiscoverOn
						? "候选池为空时使用全部已认证模型"
						: config.models.length > 0
							? "候选池非空时使用配置列表"
							: "候选池为空时不使用任何模型",
					allowSpace: true,
					onActivate: () => {
						if (config.models.length > 0) {
							sendCommandOutput(ctx, "候选池非空时使用配置列表；如需自动发现，请先移除全部模型。", "info");
							return;
						}
						void savePatch({ autoDiscover: !autoDiscoverOn }, () => {
							const next = runtime.getLoadedConfig().config;
							if (!autoDiscoverOn && isManualPool(next)) {
								sendCommandOutput(ctx, "另一层配置仍定义了候选模型，自动发现未生效。", "warning");
							}
						});
					},
				},
				...managedEntries.map((entry): WorkspaceItem => {
					const badge = getModelStatusBadge(entry, config, healthTracker);
					return {
						id: `model:${entry.key}`,
						label: duplicatedIds.has(entry.profile.id) ? entry.key : entry.profile.id,
						value: badge.text,
						valueTone: badge.tone,
						hint: `${entry.profile.provider} · P${entry.profile.priority} · ${costTierLabel(entry.profile.costTier)}`,
						allowSpace: true,
						onActivate: async (spacePressed) => {
							if (!spacePressed) {
								await editManagedModel(ctx, runtime, entry.key, scopeRef.value);
								return;
							}
							setModelEnabled(ctx, runtime, entry.key, !entry.profile.enabled, scopeRef.value, { silent: true });
						},
						onDelete: () => {
							removeModelFromPool(ctx, runtime, entry.key, scopeRef.value);
						},
					};
				}),
			];

			// ── 分区 4：决策 ──
			const customInChain = cachedClassifiers.find((c) => c.source === "custom");
			const customIsPrimary = customInChain !== undefined && cachedClassifiers[0]?.source === "custom";
			// 已显式指定其他决策模型时，自定义端点不进入分类器链
			const customSkipped = customTarget !== undefined
				&& config.classifier.provider !== "auto"
				&& config.classifier.provider !== "custom"
				&& config.classifier.provider !== customTarget.providerId;
			const keyEnv = resolveClassifierApiKeyEnv(config.classifier.customEndpoint ?? {});
			const literalKey = config.classifier.customEndpoint?.apiKey?.trim();
			const endpointLabel = customTarget?.api === "cloudflare-workers-ai-system-one" || customTarget?.api === "openai-decisions"
				? "决策端点"
				: "System One 端点";
			const probeFor = (targetKey: string | undefined): ProbeResult | undefined =>
				lastProbe && lastProbe.key === targetKey ? lastProbe : undefined;

			const decisionModelItem: WorkspaceItem = {
				id: "decisionModel",
				label: "决策模型",
				value: config.classifier.provider === "auto" ? "自动" : shortModelLabel(formatClassifierChoice(config)),
				valueTone: primaryClassifier ? "text" : "warning",
				hint: primaryClassifier
					? `生效 ${shortModelLabel(primaryClassifier)}${cachedClassifiers.length > 1 ? `，备选 ${cachedClassifiers.length - 1} 个` : ""}`
					: "未检测到可用决策模型",
				onActivate: async () => {
					await chooseDecisionModel(ctx, runtime, cachedClassifiers, scopeRef.value);
					await refreshClassifiers();
				},
			};

			const timeoutItem: WorkspaceItem = {
				id: "timeout",
				label: "超时",
				value: `${config.classifier.timeoutMs}ms`,
				valueTone: "text",
				hint: "超时后换下一个决策模型",
				onActivate: async () => {
					await promptClassifierTimeout(ctx, runtime, scopeRef.value, { silent: true });
				},
			};

			const minConfidenceItem: WorkspaceItem = {
				id: "minConfidence",
				label: "最低置信度",
				value: String(config.classifier.minConfidence),
				valueTone: "text",
				hint: "低于该值回退默认模型",
				onActivate: async () => {
					await promptClassifierMinConfidence(ctx, runtime, scopeRef.value, { silent: true });
				},
			};

			const endpointItems: WorkspaceItem[] = customTarget
				? [
						{
							id: "endpointBaseUrl",
							label: "端点地址",
							value: urlHost(customTarget.baseUrl),
							valueTone: "text",
							hint: customTarget.baseUrl,
							onActivate: async () => {
								await editSystemOneBaseUrl(ctx, runtime, scopeRef.value);
								await refreshClassifiers();
							},
						},
						{
							id: "endpointModel",
							label: "模型",
							value: customTarget.modelId,
							valueTone: "text",
							hint: "端点使用的模型 ID",
							onActivate: async () => {
								await editSystemOneModel(ctx, runtime, scopeRef.value);
								await refreshClassifiers();
							},
						},
						{
							id: "endpointApi",
							label: "协议",
							value: classifierApiLabel(customTarget.api),
							valueTone: "text",
							hint: "System One · Workers AI · OpenAI",
							onActivate: async () => {
								await editSystemOneApi(ctx, runtime, scopeRef.value);
								await refreshClassifiers();
							},
						},
						{
							id: "endpointKey",
							label: "密钥",
							value: literalKey ? maskSecret(literalKey) : keyEnv.name,
							valueTone: literalKey || keyEnv.isSet || customInChain ? "success" : "warning",
							hint: literalKey
								? "已直接保存 · Enter 修改"
								: keyEnv.isSet
									? "环境变量已设置"
									: customInChain
										? "未设置环境变量，密钥由 Pi 的 /login 凭据提供"
										: "未设置 · Enter 填写密钥或改用环境变量",
							onActivate: async () => {
								await manageSystemOneApiKey(ctx, runtime, scopeRef.value);
								await refreshClassifiers();
							},
						},
						{
							id: "endpointStatus",
							label: "状态",
							value: customIsPrimary ? "使用中" : customInChain ? "备选" : customSkipped ? "未启用" : "未生效",
							valueTone: customIsPrimary ? "success" : customInChain ? "text" : "warning",
							hint: probeFor(customInChain?.key)?.text
								?? (customIsPrimary
									? "Enter 测试连接"
									: customInChain
										? "排在首选模型之后"
										: customSkipped
											? "已指定其他决策模型"
											: keyEnv.isSet || literalKey
												? "端点未通过可用性检查"
												: "密钥未提供"),
							hintTone: probeFor(customInChain?.key) ? (lastProbe?.ok ? "success" : "warning") : undefined,
							onActivate: async () => {
								await runProbe(customInChain);
							},
						},
						{
							id: "clearEndpoint",
							label: "清除端点",
							value: "清除 ›",
							valueTone: "warning",
							hint: "恢复自动发现",
							onActivate: async () => {
								clearCustomClassifierEndpoint(ctx, runtime, config, scopeRef.value, { silent: true });
								await refreshClassifiers();
							},
						},
					]
				: [
						{
							id: "addEndpoint",
							label: endpointLabel,
							value: "未配置",
							valueTone: "dim",
							hint: "设置端点地址与模型",
							onActivate: async () => {
								await editSystemOneBaseUrl(ctx, runtime, scopeRef.value);
								await refreshClassifiers();
							},
						},
						...(piClassifierHints.baseUrl
							? [
									{
										id: "importEndpoint",
										label: "导入 pi-classifier",
										value: "导入 ›",
										valueTone: "muted",
										hint: stripUrlProtocol(piClassifierHints.baseUrl),
										onActivate: async () => {
											importClassifierEndpoint(ctx, runtime, scopeRef.value, { silent: true });
											await refreshClassifiers();
										},
									} satisfies WorkspaceItem,
								]
							: []),
						{
							id: "probe",
							label: "连接测试",
							value: "测试 ›",
							valueTone: "accent",
							hint: probeFor(cachedClassifiers[0]?.key)?.text ?? "验证当前决策模型可用",
							hintTone: probeFor(cachedClassifiers[0]?.key) ? (lastProbe?.ok ? "success" : "warning") : undefined,
							onActivate: async () => {
								await runProbe(cachedClassifiers[0]);
							},
						},
					];

			const decisionItems: WorkspaceItem[] = [decisionModelItem, ...endpointItems, timeoutItem, minConfidenceItem];

			// ── 分区 5：健康 ──
			const coolingSummary = coolingSnapshots
				.map((s) => `${shortModelLabel(s.key)} ${formatDurationSeconds(s.remainingCooldownMs)}`)
				.join(", ");

			const healthItems: WorkspaceItem[] = [
				{
					id: "resetHealth",
					label: "重置冷却",
					value: degradedSnapshots.length > 0 ? `${degradedSnapshots.length} 个异常` : "全部健康",
					valueTone: degradedSnapshots.length > 0 ? "warning" : "success",
					hint: coolingSummary || "无需处理",
					hintTone: coolingSummary ? "warning" : undefined,
					onActivate: async () => {
						if (degradedSnapshots.length === 0) {
							sendCommandOutput(ctx, "全部模型健康，无需重置。");
							return;
						}
						const allChoice = "all";
						const picked = await selectMenuPanel(ctx, {
							title: "重置冷却",
							headerBadge: buildHeaderBadge(config, scopeRef.value),
							items: [
								...degradedSnapshots.map((s) => ({
									value: s.key,
									label: shortModelLabel(s.key),
									valueBadge: s.status === "cooldown"
										? `冷却 ${formatDurationSeconds(s.remainingCooldownMs)}`
										: `失败 ${s.consecutiveFailures} 次`,
									valueTone: "warning" as DetailTone,
									hint: s.lastSummary ?? "异常",
									selectLabel: s.key,
								})),
								{
									value: allChoice,
									label: "重置全部",
									valueBadge: `${degradedSnapshots.length} 个`,
									valueTone: "warning" as DetailTone,
									hint: "清空所有冷却与失败计数",
								},
							],
						});
						if (!picked) return;
						if (picked === allChoice) {
							healthTracker.reset();
							sendCommandOutput(ctx, "已重置全部模型健康状态。");
							return;
						}
						healthTracker.reset(picked);
						sendCommandOutput(ctx, `已重置模型健康状态: ${picked}`);
					},
				},
				{
					id: "healthEnabled",
					label: "健康追踪",
					value: boolLabel(config.health.enabled),
					valueTone: boolTone(config.health.enabled),
					hint: "故障后冷却并指数退避",
					allowSpace: true,
					onActivate: () => {
						void savePatch({ health: { enabled: !config.health.enabled } });
					},
				},
				{
					id: "autoFailover",
					label: "故障转移",
					value: boolLabel(config.health.autoFailover),
					valueTone: boolTone(config.health.autoFailover),
					hint: "故障时自动换模型",
					allowSpace: true,
					onActivate: () => {
						void savePatch({ health: { autoFailover: !config.health.autoFailover } });
					},
				},
				{
					id: "cooldownRange",
					label: "冷却时长",
					value: `${config.health.cooldownSeconds}s~${config.health.maxCooldownSeconds}s`,
					valueTone: "text",
					hint: "基础到上限",
					onActivate: async () => {
						const baseChoice = "base";
						const maxChoice = "max";
						const picked = await selectMenuPanel(ctx, {
							title: "冷却时长",
							headerBadge: buildHeaderBadge(config, scopeRef.value),
							items: [
								{
									value: baseChoice,
									label: "基础",
									valueBadge: `${config.health.cooldownSeconds}s`,
									hint: "首次故障的冷却时长",
								},
								{
									value: maxChoice,
									label: "上限",
									valueBadge: `${config.health.maxCooldownSeconds}s`,
									hint: "连续故障的冷却上限",
								},
							],
						});
						if (picked === baseChoice) {
							await promptCooldownSeconds(ctx, runtime, scopeRef.value, { silent: true });
						} else if (picked === maxChoice) {
							await promptMaxCooldownSeconds(ctx, runtime, scopeRef.value, { silent: true });
						}
					},
				},
				{
					id: "showStatusBar",
					label: "状态栏",
					value: boolLabel(config.ui.showStatusBar),
					valueTone: boolTone(config.ui.showStatusBar),
					hint: "底部显示当前模型",
					allowSpace: true,
					onActivate: () => {
						void savePatch({ ui: { showStatusBar: !config.ui.showStatusBar } });
					},
				},
				{
					id: "notifyOnSwitch",
					label: "切换通知",
					value: boolLabel(config.ui.notifyOnSwitch),
					valueTone: boolTone(config.ui.notifyOnSwitch),
					hint: "换模型时提示",
					allowSpace: true,
					onActivate: () => {
						void savePatch({ ui: { notifyOnSwitch: !config.ui.notifyOnSwitch } });
					},
				},
				{
					id: "notifyOnFailover",
					label: "转移通知",
					value: boolLabel(config.ui.notifyOnFailover),
					valueTone: boolTone(config.ui.notifyOnFailover),
					hint: "故障转移时告警",
					allowSpace: true,
					onActivate: () => {
						void savePatch({ ui: { notifyOnFailover: !config.ui.notifyOnFailover } });
					},
				},
			];

			return {
				title: "Pi-Fusion",
				headerBadge: buildHeaderBadge(config, scopeRef.value),
				summarySegments,
				valueColWidth: 22,
				sections: [
					{ id: "overview", title: "概览", items: overviewItems },
					{ id: "policy", title: "策略", items: policyItems },
					{
						id: "models",
						title: "模型",
						items: modelItems,
						footerHint: "←→ 切页 · ↑↓ 移动 · Space 启停 · Enter 编辑 · Del 移除 · Esc 退出",
					},
					{ id: "decision", title: "决策", items: decisionItems },
					{ id: "health", title: "健康", items: healthItems },
				],
			};
		},
		{ initialSectionId: options?.initialTab },
	);
}

// ───────────────────────── 命令注册与补全 ─────────────────────────

function completeSubcommand(
	prefix: string,
	command: string,
	items: readonly { value: string; description: string }[],
): { value: string; label: string; description: string }[] {
	const sub = prefix.slice(command.length + 1);
	return items
		.filter((item) => item.value.startsWith(sub))
		.map((item) => ({ value: `${command} ${item.value}`, label: `${command} ${item.value}`, description: item.description }));
}

/** 注册 /fusion 与 /router 斜杠命令 */
export function registerFusionCommands(pi: ExtensionAPI, runtime: FusionCommandRuntime): void {
	const commandDef = {
		description: "查看和配置 Pi-Fusion 多模型动态路由器",
		getArgumentCompletions(prefix: string) {
			const trimmed = prefix.trimStart().toLowerCase();
			if (trimmed.startsWith("mode ")) {
				const sub = trimmed.slice(5);
				return ["auto", "observe", "on", "off"]
					.filter((v) => v.startsWith(sub))
					.map((v) => ({ value: `mode ${v}`, label: `mode ${v}` }));
			}
			if (trimmed.startsWith("models ")) {
				return completeSubcommand(trimmed, "models", MODELS_SUBCOMMANDS);
			}
			if (trimmed.startsWith("classifier ")) {
				return completeSubcommand(trimmed, "classifier", CLASSIFIER_SUBCOMMANDS);
			}
			if (trimmed.startsWith("health ")) {
				return completeSubcommand(trimmed, "health", HEALTH_SUBCOMMANDS);
			}
			return SUBCOMMANDS.filter((item) => item.value.startsWith(trimmed.trim()));
		},
		async handler(args: string, ctx: ExtensionCommandContext) {
			const trimmed = args.trim();
			const firstSpace = trimmed.indexOf(" ");
			const sub = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
			const rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();

			if (!sub) {
				if (ctx.hasUI) {
					await openFusionHub(ctx, runtime);
				} else {
					await handleStatus(ctx, runtime);
				}
				return;
			}

			switch (sub) {
				case "config":
					if (ctx.hasUI) {
						await openFusionHub(ctx, runtime, { initialTab: "policy" });
					} else {
						await handleStatus(ctx, runtime);
					}
					return;
				case "status":
					await handleStatus(ctx, runtime);
					return;
				case "explain":
				case "last":
					handleExplain(ctx, runtime);
					return;
				case "models":
					await handleModels(ctx, runtime, rest);
					return;
				case "classifier":
					await handleClassifier(ctx, runtime, rest);
					return;
				case "health":
					await handleHealth(ctx, runtime, rest);
					return;
				case "mode": {
					const modeArg = rest.toLowerCase();
					if (modeArg === "on" || modeArg === "off") {
						const enabled = modeArg === "on";
						applyConfigPatch(ctx, runtime, { enabled }, (_cfg, savedPath) =>
							`已${enabled ? "启用" : "停用"} Pi-Fusion 动态路由（已保存至 ${savedPath}）`);
						return;
					}
					if (modeArg !== "auto" && modeArg !== "observe") {
						sendCommandOutput(ctx, "用法: /fusion mode <auto|observe|on|off>", "warning");
						return;
					}
					applyConfigPatch(ctx, runtime, { mode: modeArg }, (cfg, savedPath) =>
						`已切换运行模式为 ${cfg.mode}（已保存至 ${savedPath}）`);
					return;
				}
				case "enable":
				case "disable": {
					const enabled = sub === "enable";
					applyConfigPatch(ctx, runtime, { enabled }, (_cfg, savedPath) =>
						`已${enabled ? "启用" : "停用"} Pi-Fusion 动态路由（已保存至 ${savedPath}）`);
					return;
				}
				case "reload":
					reloadConfiguration(ctx, runtime);
					return;
				case "test":
					await handleTest(ctx, runtime, rest);
					return;
				default:
					sendCommandOutput(
						ctx,
						"未知子命令。可用命令: status, explain, config, models, classifier, health, mode, enable, disable, reload, test",
						"warning",
					);
			}
		},
	};

	pi.registerCommand("fusion", commandDef);
	pi.registerCommand("router", commandDef);
}
