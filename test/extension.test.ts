import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Api, ClassifierApi, ClassifierModel, ClassifierResult, Model } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type ExtensionVirtualModel,
	VIRTUAL_MODEL_STATE_ENTRY,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import fusionExtension from "../src/index.ts";
import type { FusionRouteState } from "../src/types.ts";

function makeChatModel(provider: string, id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: "https://api.example.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_384,
	};
}

function makeClassifierModel(): ClassifierModel<ClassifierApi> {
	return {
		type: "classifier",
		id: "jev-latest",
		name: "Jev",
		api: "typesafe-system-one",
		provider: "typesafe",
		baseUrl: "https://api.typesafe.ai/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
	};
}

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;

interface Harness {
	root: string;
	globalPath: string;
	projectPath: string;
	commands: Map<string, { handler: CommandHandler }>;
	handlers: Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>;
	registeredVirtual: () => ExtensionVirtualModel<FusionRouteState> | undefined;
	registeredProviders: string[];
	unregisteredProviders: string[];
	notifications: string[];
	statusUpdates: Array<string | undefined>;
	selectTitles: string[];
	selectAnswers: Array<string | undefined | ((options: string[]) => string | undefined)>;
	inputAnswers: Array<string | undefined>;
	ctx: ExtensionCommandContext;
	run: (args: string) => Promise<void>;
	startSession: () => Promise<void>;
	readJson: (path: string) => Record<string, unknown>;
}

const restoredState: FusionRouteState = {
	version: 1,
	selectedModel: "openai/gpt-4o-mini",
	thinkingLevel: "low",
	decidedAtTurnStep: 0,
	continuationSteps: 0,
	consecutiveToolErrors: 0,
	attemptedModels: ["openai/gpt-4o-mini"],
	lastDecision: {
		model: "openai/gpt-4o-mini",
		thinkingLevel: "low",
		reason: "restored",
		trigger: "user_initial",
		timestamp: 1,
	},
};

function createHarness(root: string, options?: { withBranchState?: boolean }): Harness {
	const globalDir = join(root, "agent");
	const projectDir = join(root, "project");
	const globalPath = join(globalDir, "fusion-router.json");
	const projectPath = join(projectDir, ".pi", "fusion-router.json");

	let registeredVirtual: ExtensionVirtualModel<FusionRouteState> | undefined;
	const handlers: Harness["handlers"] = new Map();
	const commands: Harness["commands"] = new Map();
	const registeredProviders: string[] = [];
	const unregisteredProviders: string[] = [];
	const notifications: string[] = [];
	const statusUpdates: Array<string | undefined> = [];
	const selectTitles: string[] = [];
	const selectAnswers: Harness["selectAnswers"] = [];
	const inputAnswers: Harness["inputAnswers"] = [];

	const mockPi = {
		registerVirtualModel(def: ExtensionVirtualModel<FusionRouteState>) {
			registeredVirtual = def;
		},
		unregisterVirtualModel() {},
		registerProvider(id: string) {
			registeredProviders.push(id);
		},
		unregisterProvider(id: string) {
			unregisteredProviders.push(id);
		},
		on(event: string, fn: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(name: string, opts: { handler: CommandHandler }) {
			commands.set(name, opts);
		},
	} as unknown as ExtensionAPI;

	fusionExtension(mockPi);

	const opus = makeChatModel("anthropic", "claude-opus-4-5");
	const mini = makeChatModel("openai", "gpt-4o-mini");
	const jev = makeClassifierModel();

	const ctx = {
		cwd: projectDir,
		hasUI: true,
		model: { provider: "router", id: "fusion", api: "pi-virtual", reasoning: true },
		ui: {
			notify: (msg: string) => notifications.push(msg),
			setStatus: (_key: string, text: string | undefined) => statusUpdates.push(text),
			theme: { fg: (_color: string, text: string) => text, bold: (text: string) => text },
			select: async (title: string, opts: string[]) => {
				selectTitles.push(title);
				const next = selectAnswers.shift();
				return typeof next === "function" ? next(opts) : next;
			},
			input: async () => inputAnswers.shift(),
			editor: async () => inputAnswers.shift(),
		},
		sessionManager: {
			getBranch: () =>
				options?.withBranchState
					? [
							{
								type: "custom",
								customType: VIRTUAL_MODEL_STATE_ENTRY,
								data: { provider: "router", modelId: "fusion", state: restoredState },
							},
						]
					: [],
		},
		modelRegistry: {
			getAvailable: () => [opus, mini],
			find: (p: string, id: string) => [opus, mini].find((m) => m.provider === p && m.id === id),
			hasConfiguredAuth: () => true,
			// 仅内置 typesafe 分类器在注册表中可见；自定义端点只有在凭据可用时才进入分类器链
			findOfType: (_type: "classifier", provider: string) => (provider === "typesafe" ? jev : undefined),
			getAvailableOfType: async () => [jev],
			classify: async (): Promise<ClassifierResult> => ({
				api: jev.api,
				provider: jev.provider,
				model: jev.id,
				answers: {
					model: { type: "choice", choice: "anthropic/claude-opus-4-5", probabilities: { "anthropic/claude-opus-4-5": 0.9 }, confidence: 0.9 },
					effort: { type: "choice", choice: "high", probabilities: { high: 0.9 }, confidence: 0.9 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			}),
		},
	} as unknown as ExtensionCommandContext;

	return {
		root,
		globalPath,
		projectPath,
		commands,
		handlers,
		registeredVirtual: () => registeredVirtual,
		registeredProviders,
		unregisteredProviders,
		notifications,
		statusUpdates,
		selectTitles,
		selectAnswers,
		inputAnswers,
		ctx,
		run: (args: string) => commands.get("fusion")!.handler(args, ctx),
		startSession: async () => {
			for (const fn of handlers.get("session_start") ?? []) {
				await fn({}, ctx);
			}
		},
		readJson: (path: string) => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>,
	};
}

describe("index 扩展集成与命令冒烟测试", () => {
	let root: string;
	let prevAgentDir: string | undefined;

	it("源码的运行时依赖只使用 Pi 扩展加载器设置别名的入口", () => {
		// Pi 加载扩展时按别名表解析依赖；npm 安装布局下没有自己的 node_modules，未设置别名的子路径无法解析
		const aliased = new Set([
			"@earendil-works/pi-coding-agent",
			"@earendil-works/pi-agent-core",
			"@earendil-works/pi-tui",
			"@earendil-works/pi-ai",
			"@earendil-works/pi-ai/compat",
			"@earendil-works/pi-ai/models",
			"@earendil-works/pi-ai/oauth",
			"@earendil-works/pi-ai/providers/all",
		]);
		const srcDir = join(import.meta.dirname, "..", "src");
		for (const file of readdirSync(srcDir)) {
			if (!file.endsWith(".ts")) continue;
			const content = readFileSync(join(srcDir, file), "utf8");
			const specifiers = [...content.matchAll(/^\s*import\s+(?!type\s)[^;]*?from\s+"(@earendil-works\/[^"]+)"/gm)]
				.map((match) => match[1]!)
				.filter((specifier) => !aliased.has(specifier));
			assert.deepEqual(specifiers, [], `${file} 引用了未设置别名的依赖入口`);
		}
	});

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-fusion-ext-"));
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
		mkdirSync(join(root, "project", ".pi"), { recursive: true });
	});

	afterEach(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	const writeProjectModels = (): void => {
		writeFileSync(
			join(root, "project", ".pi", "fusion-router.json"),
			JSON.stringify({
				mode: "auto",
				models: [
					{ provider: "anthropic", id: "claude-opus-4-5", priority: 95, costTier: "premium", specialty: "hard architecture" },
					{ provider: "openai", id: "gpt-4o-mini", priority: 60, costTier: "budget", specialty: "quick edits" },
				],
			}),
			"utf8",
		);
	};

	it("完整注册虚拟模型、事件钩子与 /fusion 斜杠命令", async () => {
		writeProjectModels();
		const h = createHarness(root, { withBranchState: true });

		const virtual = h.registeredVirtual();
		assert.ok(virtual);
		assert.equal(virtual.provider, "router");
		assert.equal(virtual.id, "fusion");
		assert.deepEqual(virtual.input, ["text", "image"]);
		assert.ok(h.commands.has("fusion"));
		assert.ok(h.commands.has("router"));

		// 触发 session_start，验证项目配置加载与分支状态恢复
		await h.startSession();
		assert.equal(h.statusUpdates.at(-1), "Fusion: gpt-4o-mini • low");

		await h.run("status");
		await h.run("test 设计调度系统");
		assert.equal(h.notifications.some((n) => n.includes("Pi-Fusion 路由状态")), true);
		assert.equal(h.notifications.some((n) => n.includes("推荐模型: anthropic/claude-opus-4-5")), true);

		// 模拟 message_end 失败后 /fusion health 显示冷却，随后 /fusion health reset 清除
		for (const fn of h.handlers.get("message_end") ?? []) {
			await fn(
				{
					message: {
						role: "assistant",
						provider: "openai",
						model: "gpt-4o-mini",
						stopReason: "error",
						errorMessage: "429 rate limit",
					},
				},
				h.ctx,
			);
		}
		await h.run("health");
		assert.equal(h.notifications.some((n) => n.includes("冷却中")), true);
		await h.run("status");
		assert.equal(h.notifications.some((n) => n.includes("冷却中: openai/gpt-4o-mini")), true);

		await h.run("health reset");
		assert.equal(h.notifications.some((n) => n.includes("已重置全部模型健康状态")), true);

		const routerCmd = h.commands.get("router")!;
		await routerCmd.handler("explain", h.ctx);
		assert.equal(h.notifications.some((n) => n.includes("最近一次路由决策")), true);

		await routerCmd.handler("classifier list", h.ctx);
		assert.equal(h.notifications.some((n) => n.includes("可用分类器链")), true);

		await routerCmd.handler("mode off", h.ctx);
		assert.equal(h.statusUpdates.at(-1), "Fusion: 已停用");

		await routerCmd.handler("mode on", h.ctx);
		assert.equal(h.statusUpdates.at(-1), "Fusion: gpt-4o-mini • low");

		for (const fn of h.handlers.get("session_shutdown") ?? []) {
			await fn({}, h.ctx);
		}
		assert.equal(h.statusUpdates.at(-1), undefined);
	});

	it("保存配置时仅写入目标层级，不把全局与项目配置互相复制", async () => {
		writeFileSync(
			join(root, "agent", "fusion-router.json"),
			JSON.stringify({
				preferences: "全局偏好",
				models: [
					{ provider: "anthropic", id: "claude-opus-4-5", priority: 95, costTier: "premium", specialty: "hard architecture" },
					{ provider: "openai", id: "gpt-4o-mini", priority: 60, costTier: "budget", specialty: "quick edits" },
				],
			}),
			"utf8",
		);
		writeFileSync(join(root, "project", ".pi", "fusion-router.json"), JSON.stringify({ mode: "auto" }), "utf8");
		const h = createHarness(root);
		await h.startSession();
		const globalBefore = readFileSync(h.globalPath, "utf8");

		// 默认写入项目层：仅包含变更字段
		await h.run("mode observe");
		const project = h.readJson(h.projectPath);
		assert.equal(project.mode, "observe");
		assert.equal(project.preferences, undefined);
		assert.equal(project.models, undefined);
		assert.equal(readFileSync(h.globalPath, "utf8"), globalBefore);

		// 在项目层停用全局定义的模型：只写入 enabled 字段，合并后保留全局画像
		await h.run("models disable openai/gpt-4o-mini");
		const projectAfter = h.readJson(h.projectPath);
		assert.deepEqual(projectAfter.models, [{ provider: "openai", id: "gpt-4o-mini", enabled: false }]);
		await h.run("models list");
		const listing = h.notifications.at(-1) ?? "";
		assert.match(listing, /openai\/gpt-4o-mini \| 停用 \| budget \| P60/);
		assert.match(listing, /anthropic\/claude-opus-4-5 \| 启用 \| premium \| P95/);
		assert.equal(readFileSync(h.globalPath, "utf8"), globalBefore);
	});

	it("配置文件损坏时保存失败并保留原文件", async () => {
		const h = createHarness(root);
		writeFileSync(h.projectPath, "{ invalid json", "utf8");
		await h.startSession();
		await h.run("mode observe");
		assert.match(h.notifications.at(-1) ?? "", /保存配置失败/);
		assert.equal(readFileSync(h.projectPath, "utf8"), "{ invalid json");
	});

	it("支持通过命令启用、停用、设置默认模型与修改画像字段", async () => {
		writeProjectModels();
		const h = createHarness(root);
		await h.startSession();

		await h.run("models default anthropic/claude-opus-4-5");
		assert.equal(h.readJson(h.projectPath).defaultModel, "anthropic/claude-opus-4-5");

		await h.run("models set openai/gpt-4o-mini priority 80");
		await h.run("models set openai/gpt-4o-mini thinking low");
		await h.run("models set openai/gpt-4o-mini specialty 文档整理与小改动");
		await h.run("models set openai/gpt-4o-mini priority 999");
		assert.match(h.notifications.at(-1) ?? "", /优先级必须是 1~100 的整数/);

		const models = h.readJson(h.projectPath).models as Array<Record<string, unknown>>;
		const mini = models.find((m) => m.id === "gpt-4o-mini");
		assert.equal(mini?.priority, 80);
		assert.equal(mini?.defaultThinking, "low");
		assert.equal(mini?.specialty, "文档整理与小改动");

		await h.run("models set openai/gpt-4o-mini thinking auto");
		const cleared = (h.readJson(h.projectPath).models as Array<Record<string, unknown>>).find((m) => m.id === "gpt-4o-mini");
		assert.equal(cleared?.defaultThinking, null);
		await h.run("models list");
		assert.doesNotMatch(h.notifications.at(-1) ?? "", /gpt-4o-mini[^\n]*思考/);

		// 停用最后一个可用模型时拒绝
		await h.run("models disable anthropic/claude-opus-4-5");
		await h.run("models disable openai/gpt-4o-mini");
		assert.match(h.notifications.at(-1) ?? "", /至少需要保留 1 个/);

		await h.run("models default clear");
		assert.equal(h.readJson(h.projectPath).defaultModel, "");

		await h.run("models enable unknown/model");
		assert.match(h.notifications.at(-1) ?? "", /未找到已认证的模型/);
	});

	it("自动发现状态下修改模型会先保存发现结果，保持候选池不变", async () => {
		const h = createHarness(root);
		await h.startSession();
		await h.run("models disable openai/gpt-4o-mini");
		const saved = h.readJson(h.globalPath).models as Array<Record<string, unknown>>;
		assert.equal(saved.length, 2);
		assert.equal(saved.find((m) => m.id === "gpt-4o-mini")?.enabled, false);
		assert.equal(saved.find((m) => m.id === "claude-opus-4-5")?.enabled, true);
		assert.equal(existsSync(h.projectPath), false);
	});

	it("交互式模型页可切换保存位置并连续修改同一模型", async () => {
		writeProjectModels();
		const h = createHarness(root);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(
			// 概览页：保存位置切到全局
			byPrefix("概览（"),
			byPrefix("保存位置"),
			"返回分区列表",
			// 模型页：进入模型编辑，连续修改成本档位与优先级后退出
			byPrefix("模型（"),
			byPrefix("gpt-4o-mini"),
			byPrefix("成本档位"),
			"旗舰",
			byPrefix("优先级"),
			undefined,
			"返回分区列表",
			undefined,
		);
		h.inputAnswers.push("70");
		await h.run("models");

		// 保存位置切换为全局后，修改只写入全局层，项目层保持原样；项目层字段仍覆盖全局层
		const globalMini = (h.readJson(h.globalPath).models as Array<Record<string, unknown>>)
			.find((m) => m.id === "gpt-4o-mini");
		assert.deepEqual(globalMini, { provider: "openai", id: "gpt-4o-mini", costTier: "premium", priority: 70 });
		const projectMini = (h.readJson(h.projectPath).models as Array<Record<string, unknown>>)
			.find((m) => m.id === "gpt-4o-mini");
		assert.equal(projectMini?.costTier, "budget");
		assert.equal(projectMini?.priority, 60);
	});

	it("模型页可从 Pi 模型列表添加候选模型，候选池其余部分不变", async () => {
		writeProjectModels();
		const h = createHarness(root);
		const withGemini = [
			makeChatModel("anthropic", "claude-opus-4-5"),
			makeChatModel("openai", "gpt-4o-mini"),
			makeChatModel("google", "gemini-2.5-pro"),
		];
		h.ctx.modelRegistry.getAvailable = () => withGemini;
		h.ctx.modelRegistry.find = (p: string, id: string) => withGemini.find((m) => m.provider === p && m.id === id);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(byPrefix("模型（"), byPrefix("添加模型"), "google/gemini-2.5-pro", "返回分区列表", undefined);
		await h.run("models");

		// 已配置候选池只追加新模型，原有条目保持不变；画像取家族启发式
		const models = h.readJson(h.projectPath).models as Array<Record<string, unknown>>;
		assert.equal(models.length, 3);
		const added = models.find((m) => m.id === "gemini-2.5-pro");
		assert.equal(added?.provider, "google");
		assert.equal(added?.enabled, true);
		assert.equal(added?.costTier, "balanced");
		assert.equal(added?.priority, 82);
		assert.equal(typeof added?.specialty, "string");
		assert.equal(models.find((m) => m.id === "gpt-4o-mini")?.priority, 60);
	});

	it("候选池不设上限：超过 32 个模型仍可继续添加并完整加载", async () => {
		const bigPool = Array.from({ length: 40 }, (_, i) => ({
			provider: "openai",
			id: `model-${String(i + 1).padStart(2, "0")}`,
			priority: 50,
			costTier: "balanced",
			specialty: "general",
		}));
		const projectPath = join(root, "project", ".pi", "fusion-router.json");
		writeFileSync(projectPath, JSON.stringify({ models: bigPool }), "utf8");
		const h = createHarness(root);
		const available = [...bigPool.map((m) => makeChatModel(m.provider, m.id)), makeChatModel("google", "gemini-2.5-pro")];
		h.ctx.modelRegistry.getAvailable = () => available;
		h.ctx.modelRegistry.find = (p: string, id: string) => available.find((m) => m.provider === p && m.id === id);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(byPrefix("模型（"), byPrefix("添加模型"), "google/gemini-2.5-pro", "返回分区列表", undefined);
		await h.run("models");

		const models = h.readJson(projectPath).models as Array<Record<string, unknown>>;
		assert.equal(models.length, 41);
		assert.equal(models.some((m) => m.id === "gemini-2.5-pro"), true);
	});

	it("模型页可从候选池移除模型，其余模型与字段保持不变", async () => {
		writeProjectModels();
		const h = createHarness(root);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(
			byPrefix("模型（"),
			byPrefix("gpt-4o-mini"),
			byPrefix("移除"),
			"返回分区列表",
			undefined,
		);
		await h.run("models");

		const models = h.readJson(h.projectPath).models as Array<Record<string, unknown>>;
		assert.deepEqual(models.map((m) => `${m.provider}/${m.id}`), ["anthropic/claude-opus-4-5"]);
		assert.equal(models[0]?.priority, 95);
		assert.equal(models[0]?.specialty, "hard architecture");
	});

	it("模型定义在另一层配置时提示切换保存位置，切换后可移除", async () => {
		writeFileSync(
			join(root, "agent", "fusion-router.json"),
			JSON.stringify({ models: [{ provider: "anthropic", id: "claude-opus-4-5", priority: 95, costTier: "premium", specialty: "hard architecture" }] }),
			"utf8",
		);
		writeFileSync(join(root, "project", ".pi", "fusion-router.json"), JSON.stringify({ mode: "auto" }), "utf8");
		const h = createHarness(root);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(
			// 项目层（默认保存位置）未定义该模型：提示切换，不写入
			byPrefix("模型（"),
			byPrefix("claude-opus-4-5"),
			byPrefix("移除"),
			"返回分区列表",
			// 切到全局层后再次移除
			byPrefix("概览（"),
			byPrefix("保存位置"),
			"返回分区列表",
			byPrefix("模型（"),
			byPrefix("claude-opus-4-5"),
			byPrefix("移除"),
			"返回分区列表",
			undefined,
		);
		await h.run("models");

		assert.equal(h.notifications.some((n) => n.includes("项目配置未定义 anthropic/claude-opus-4-5")), true);
		// 全局层删空后候选池保持为空并关闭自动发现，模型不会被重新拉回
		assert.deepEqual(h.readJson(h.globalPath), { models: [], autoDiscover: false });
		// 项目层未被写入
		assert.deepEqual(h.readJson(h.projectPath), { mode: "auto" });
	});

	it("自动发现状态下移除模型会把候选池固定为其余模型", async () => {
		const h = createHarness(root);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(byPrefix("模型（"), byPrefix("gpt-4o-mini"), byPrefix("移除"), "返回分区列表", undefined);
		await h.run("models");

		const saved = h.readJson(h.globalPath);
		const models = saved.models as Array<Record<string, unknown>>;
		assert.deepEqual(models.map((m) => `${m.provider}/${m.id}`), ["anthropic/claude-opus-4-5"]);
		assert.equal(saved.autoDiscover, false);
	});

	it("删空候选池后模型不会回来；开启自动发现后重新使用全部已认证模型", async () => {
		writeProjectModels();
		const h = createHarness(root);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(
			byPrefix("模型（"),
			byPrefix("gpt-4o-mini"),
			byPrefix("移除"),
			byPrefix("claude-opus-4-5"),
			byPrefix("移除"),
			"返回分区列表",
			undefined,
		);
		await h.run("models");

		// 删空后候选池为空，不会自动拉回任何模型
		const emptied = h.readJson(h.projectPath);
		assert.deepEqual(emptied.models, []);
		assert.equal(emptied.autoDiscover, false);
		await h.run("models list");
		assert.match(h.notifications.at(-1) ?? "", /当前没有可用的已认证物理模型/);
		await h.run("status");
		assert.match(h.notifications.at(-1) ?? "", /候选物理池: 共 0 个/);

		// 开启自动发现后重新使用全部已认证模型
		h.selectAnswers.push(byPrefix("模型（"), byPrefix("自动发现"), "返回分区列表", undefined);
		await h.run("models");
		assert.equal(h.readJson(h.projectPath).autoDiscover, true);
		await h.run("models list");
		const listing = h.notifications.at(-1) ?? "";
		assert.match(listing, /claude-opus-4-5/);
		assert.match(listing, /gpt-4o-mini/);
	});

	it("交互式切换决策分类器并配置、清除自定义决策端点", async () => {
		const h = createHarness(root);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(byPrefix("决策（"), byPrefix("决策模型"), "typesafe/jev-latest", "返回分区列表", undefined);
		await h.run("classifier");
		const classifier = h.readJson(h.globalPath).classifier as Record<string, unknown>;
		assert.equal(classifier.provider, "typesafe");
		assert.equal(classifier.model, "jev-latest");

		await h.run("classifier endpoint https://classifier.example.com/v1/ typesafe-system-one MY_CLASSIFIER_KEY");
		const withEndpoint = h.readJson(h.globalPath).classifier as Record<string, unknown>;
		assert.equal(withEndpoint.provider, "auto");
		assert.deepEqual(withEndpoint.customEndpoint, {
			baseUrl: "https://classifier.example.com/v1",
			importFromPiClassifier: false,
			api: "typesafe-system-one",
			apiKeyEnv: "MY_CLASSIFIER_KEY",
		});
		assert.equal(h.registeredProviders.includes("fusion-classifier"), true);

		await h.run("classifier endpoint ftp://bad");
		assert.match(h.notifications.at(-1) ?? "", /端点地址无效/);

		await h.run("classifier endpoint clear");
		assert.equal((h.readJson(h.globalPath).classifier as Record<string, unknown>).customEndpoint, null);
		assert.equal(h.unregisteredProviders.includes("fusion-classifier"), true);
	});

	it("/fusion 进入控制中心后可查看并配置所有子功能", async () => {
		writeProjectModels();
		const h = createHarness(root, { withBranchState: true });
		await h.startSession();

		// 先让 gpt-4o-mini 进入冷却，便于验证控制中心内的健康查看与重置
		for (const fn of h.handlers.get("message_end") ?? []) {
			await fn(
				{
					message: {
						role: "assistant",
						provider: "openai",
						model: "gpt-4o-mini",
						stopReason: "error",
						errorMessage: "429 rate limit",
					},
				},
				h.ctx,
			);
		}

		// System One 端点的模型列表请求使用桩函数，避免访问真实网络
		const originalFetch = globalThis.fetch;
		const requestedUrls: string[] = [];
		globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
			requestedUrls.push(String(input));
			return new Response(JSON.stringify({ data: [{ id: "jev/jev-latest" }, { id: "jev/jev-1.14" }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		try {
			const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));

			h.selectAnswers.push(
				// 1. 概览：切换运行模式 -> 查看最近决策 -> 干跑测试 -> 重载配置 -> 返回分区列表
				byPrefix("概览（"),
				byPrefix("运行模式"),
				byPrefix("最近决策"),
				"返回",
				byPrefix("干跑测试"),
				byPrefix("重载配置"),
				"返回分区列表",
				// 2. 策略：关闭工具循环保持 -> 报错阈值从 2 循环一次到 3 -> 修改切换置信度 -> 编辑路由偏好 -> 返回
				byPrefix("策略（"),
				byPrefix("工具循环保持"),
				byPrefix("报错重选阈值"),
				byPrefix("切换置信度"),
				byPrefix("路由偏好"),
				"返回分区列表",
				// 3. 模型：编辑备用回退链 -> 返回
				byPrefix("模型（"),
				byPrefix("备用回退链"),
				"返回分区列表",
				// 4. 决策：配置 System One 端点 -> 从端点模型列表中选择 -> 切换协议 -> 密钥变量 -> 超时 -> 最低置信度 -> 返回
				byPrefix("决策（"),
				byPrefix("System One 端点"),
				byPrefix("模型："),
				"jev/jev-1.14",
				byPrefix("协议"),
				"OpenAI Decisions",
				byPrefix("密钥："),
				byPrefix("改用环境变量"),
				byPrefix("超时"),
				byPrefix("最低置信度"),
				"返回分区列表",
				// 5. 健康：单独重置冷却模型 -> 修改基础冷却时长 -> 返回 -> 退出控制中心
				byPrefix("健康（"),
				byPrefix("重置冷却"),
				"openai/gpt-4o-mini",
				byPrefix("冷却时长"),
				byPrefix("基础"),
				"返回分区列表",
				undefined,
			);

			h.inputAnswers.push(
				"编写并发限流器", // 干跑测试输入
				"0.65", // 切换置信度
				"架构任务优先使用高推理模型", // 路由偏好（editor）
				"anthropic/claude-opus-4-5, openai/gpt-4o-mini", // 备用回退链
				"https://classifier.example.com/v1/", // System One 端点地址
				"CUSTOM_DECISION_KEY", // 密钥环境变量
				"4000", // 超时
				"0.5", // 最低置信度
				"120", // 基础冷却时长
			);

			await h.run("");
		} finally {
			globalThis.fetch = originalFetch;
		}

		// 验证各分区展示的状态与诊断信息
		assert.equal(h.selectTitles.some((t) => t.includes("Pi-Fusion")), true);
		assert.equal(h.selectTitles.some((t) => t.includes("最近决策") && t.includes("restored")), true);
		assert.equal(h.notifications.some((n) => n.includes("编写并发限流器") && n.includes("推荐模型: anthropic/claude-opus-4-5")), true);
		assert.equal(h.notifications.some((n) => n.includes("已重置模型健康状态: openai/gpt-4o-mini")), true);
		assert.equal(h.notifications.some((n) => n.includes("已重新加载 Pi-Fusion 配置")), true);
		assert.deepEqual(requestedUrls, ["https://classifier.example.com/v1/systemone/models"]);

		// 验证所有配置均已准确保存至项目配置层
		const saved = h.readJson(h.projectPath);
		assert.equal(saved.mode, "observe");
		assert.equal(saved.preferences, "架构任务优先使用高推理模型");
		assert.deepEqual(saved.fallbackChain, ["anthropic/claude-opus-4-5", "openai/gpt-4o-mini"]);

		const redecision = saved.redecision as Record<string, unknown>;
		assert.equal(redecision.stickyDuringToolLoop, false);
		assert.equal(redecision.redecideOnConsecutiveToolErrors, 3);
		assert.equal(redecision.minSwitchBenefitConfidence, 0.65);

		const classifier = saved.classifier as Record<string, unknown>;
		assert.equal(classifier.provider, "auto");
		assert.equal(classifier.model, "jev/jev-1.14");
		assert.equal(classifier.timeoutMs, 4000);
		assert.equal(classifier.minConfidence, 0.5);
		assert.deepEqual(classifier.customEndpoint, {
			baseUrl: "https://classifier.example.com/v1",
			api: "openai-decisions",
			apiKeyEnv: "CUSTOM_DECISION_KEY",
			importFromPiClassifier: false,
		});
		assert.equal(h.registeredProviders.includes("fusion-classifier"), true);

		const health = saved.health as Record<string, unknown>;
		assert.equal(health.cooldownSeconds, 120);
	});

	it("TUI 模式下控制中心切页、改值时列对齐与面板高度均恒定", async () => {
		writeProjectModels();
		const h = createHarness(root, { withBranchState: true });
		await h.startSession();

		const snapshots: Array<{ wide: string[]; narrow: string[] }> = [];

		(h.ctx as unknown as { mode: string }).mode = "tui";
		(h.ctx.ui as unknown as { custom: unknown }).custom = async (
			factory: (
				tui: { requestRender: () => void },
				theme: { fg: (_c: string, s: string) => string; bold: (s: string) => string },
				kb: unknown,
				done: (result: unknown) => void,
			) => { render: (w: number) => string[]; handleInput: (d: string) => void },
		) => {
			let finished = false;
			let resolvedValue: unknown;
			const comp = factory(
				{ requestRender: () => {} },
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
				{},
				(res: unknown) => {
					finished = true;
					resolvedValue = res;
				},
			);

			// 概览页首项
			snapshots.push({ wide: comp.render(100), narrow: comp.render(60) });
			// 移至「运行模式」并用空格从自动切换至观察，验证固定槽位不引起说明列偏移
			comp.handleInput("\x1b[B");
			comp.handleInput(" ");
			snapshots.push({ wide: comp.render(100), narrow: comp.render(60) });
			// 切回自动，再移至「最近决策」
			comp.handleInput(" ");
			comp.handleInput("\x1b[B");
			snapshots.push({ wide: comp.render(100), narrow: comp.render(60) });
			// 依次切换至策略、模型、决策、健康
			for (let i = 0; i < 4; i++) {
				comp.handleInput("\x1b[C");
				snapshots.push({ wide: comp.render(100), narrow: comp.render(60) });
			}
			// 按数字键 1 切回概览，上移两次回到首项「路由开关」，按空格停用后按 Esc 关闭
			comp.handleInput("1");
			comp.handleInput("\x1b[A");
			comp.handleInput("\x1b[A");
			comp.handleInput(" ");
			snapshots.push({ wide: comp.render(100), narrow: comp.render(60) });
			if (!finished) comp.handleInput("\x1b");
			return resolvedValue;
		};

		await h.run("");

		const firstWide = snapshots[0]!.wide;
		const secondWide = snapshots[1]!.wide;
		const explainWide = snapshots[2]!.wide;
		const policyWide = snapshots[3]!.wide;
		const modelsWide = snapshots[4]!.wide;
		const decisionWide = snapshots[5]!.wide;
		const healthWide = snapshots[6]!.wide;
		const firstNarrow = snapshots[0]!.narrow;

		// 切页、移动光标、切换开关后，宽屏与窄屏的总行数均严格恒定
		assert.equal(new Set(snapshots.map((s) => s.wide.length)).size, 1);
		assert.equal(new Set(snapshots.map((s) => s.narrow.length)).size, 1);
		assert.equal(firstWide.length, 16);

		// 标签栏固定一行展示 5 个分区，每行不超宽
		assert.equal(
			firstWide.some(
				(l) => l.includes("1 概览") && l.includes("2 策略") && l.includes("3 模型") && l.includes("4 决策") && l.includes("5 健康"),
			),
			true,
		);
		const modeRowAuto = firstWide.find((l) => l.includes("运行模式"))!;
		const modeRowObserve = secondWide.find((l) => l.includes("运行模式"))!;
		assert.equal(modeRowAuto.indexOf("自动"), modeRowObserve.indexOf("观察"));
		assert.equal(firstWide.every((l) => visibleWidth(l) <= 100), true);

		// 状态值使用中文短词，行内说明精简
		assert.equal(firstWide.some((l) => l.includes("路由开关") && l.includes("开启")), true);
		assert.equal(modeRowAuto.includes("按决策切换模型与思考强度"), true);

		// 行内直接展示最近决策说明（含 restored）与思考强度可选项（含透传）
		assert.equal(explainWide.some((l) => l.includes("最近决策") && l.includes("restored")), true);
		assert.equal(policyWide.some((l) => l.includes("思考强度") && l.includes("透传")), true);

		// 模型页直接列出候选模型并提供添加入口，决策页提供 System One 端点入口，健康页提供重置入口
		assert.equal(modelsWide.some((l) => l.includes("claude-opus-4-5") && l.includes("anthropic · P95 · 旗舰")), true);
		assert.equal(modelsWide.some((l) => l.includes("添加模型") && l.includes("0 个可添加")), true);
		assert.equal(decisionWide.some((l) => l.includes("System One 端点") && l.includes("未配置")), true);
		assert.equal(healthWide.some((l) => l.includes("重置冷却") && l.includes("全部健康")), true);

		// 窄屏每行不超过 60 列，并在底部固定 1 行展示当前选中项说明
		assert.equal(firstNarrow.every((l) => visibleWidth(l) <= 60), true);
		assert.equal(snapshots[2]!.narrow.some((l) => l.includes("restored")), true);

		// 空格切换路由开关已保存生效
		assert.equal(h.readJson(h.projectPath).enabled, false);
		assert.equal(h.statusUpdates.at(-1), "Fusion: 已停用");
	});

	it("长列表 TUI 使用固定视口与锚定滚动，窗口内移动光标列表不跳动", async () => {
		const h = createHarness(root);
		const manyModels = Array.from({ length: 14 }, (_, i) =>
			makeChatModel("openai", `model-${String(i + 1).padStart(2, "0")}`),
		);
		h.ctx.modelRegistry.getAvailable = () => manyModels;
		h.ctx.modelRegistry.find = (p: string, id: string) => manyModels.find((m) => m.provider === p && m.id === id);
		await h.startSession();

		const frames: string[][] = [];
		(h.ctx as unknown as { mode: string }).mode = "tui";
		(h.ctx.ui as unknown as { custom: unknown }).custom = async (
			factory: (
				tui: { requestRender: () => void },
				theme: { fg: (_c: string, s: string) => string; bold: (s: string) => string },
				kb: unknown,
				done: (result: unknown) => void,
			) => { render: (w: number) => string[]; handleInput: (d: string) => void },
		) => {
			const comp = factory(
				{ requestRender: () => {} },
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
				{},
				() => {},
			);
			// 初始选中第 1 项（索引 0）
			frames.push(comp.render(100));
			// 在 10 行固定视口内向下移动 5 次至第 6 项（索引 5）：顶部第 1 行必须锚定在原位
			for (let i = 0; i < 5; i++) comp.handleInput("\x1b[B");
			frames.push(comp.render(100));
			// 再向下移动 5 次至第 11 项（索引 10，超出 10 行视口）：视口向下推进 1 行，总高度不变
			for (let i = 0; i < 5; i++) comp.handleInput("\x1b[B");
			frames.push(comp.render(100));
			comp.handleInput("\x1b");
		};

		await h.run("models");

		assert.equal(frames.length, 3);
		// 所有帧总行数严格一致
		assert.equal(frames[0]!.length, frames[1]!.length);
		assert.equal(frames[1]!.length, frames[2]!.length);
		// 第 1 帧与第 2 帧的第 1 个列表行都是「默认回退模型」（视口未跳动）
		const firstListRowIndex = frames[0]!.findIndex((l) => l.includes("默认回退模型"));
		assert.ok(firstListRowIndex >= 0);
		assert.equal(frames[1]![firstListRowIndex]!.includes("默认回退模型"), true);
		// 第 3 帧滚动推进后，「默认回退模型」滚出顶部，底栏显示 11/19 ↕（14 个自动发现模型 + 5 个操作）
		assert.equal(frames[2]![firstListRowIndex]!.includes("默认回退模型"), false);
		assert.equal(frames[2]!.some((l) => l.includes("11/19 ↕")), true);
	});

	it("TUI 模型页按 Del 移除候选模型", async () => {
		writeProjectModels();
		const h = createHarness(root);
		await h.startSession();

		let before: string[] = [];
		let after: string[] = [];
		(h.ctx as unknown as { mode: string }).mode = "tui";
		(h.ctx.ui as unknown as { custom: unknown }).custom = async (
			factory: (
				tui: { requestRender: () => void },
				theme: { fg: (_c: string, s: string) => string; bold: (s: string) => string },
				kb: unknown,
				done: (result: unknown) => void,
			) => { render: (w: number) => string[]; handleInput: (d: string) => void },
		) => {
			let resolveDone: (value: unknown) => void = () => {};
			const result = new Promise<unknown>((resolve) => {
				resolveDone = resolve;
			});
			let finished = false;
			const comp = factory(
				{ requestRender: () => {} },
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
				{},
				() => {
					finished = true;
					resolveDone(undefined);
				},
			);

			// 切到模型页，选中第一个模型行（默认回退模型、备用回退链、导入、添加、自动发现之后）并按 Del
			comp.handleInput("3");
			before = comp.render(100);
			for (let i = 0; i < 5; i++) comp.handleInput("\x1b[B");
			comp.handleInput("\x1b[3~");
			await new Promise((resolve) => setTimeout(resolve, 10));
			after = comp.render(100);
			if (!finished) comp.handleInput("\x1b");
			return result;
		};

		await h.run("");

		// 候选池按优先级排序，首个模型行是 claude-opus-4-5；按 Del 后该模型从列表与配置中消失
		assert.equal(before.some((l) => l.includes("claude-opus-4-5")), true);
		assert.equal(after.some((l) => l.includes("claude-opus-4-5")), false);
		assert.equal(after.some((l) => l.includes("gpt-4o-mini")), true);
		const models = h.readJson(h.projectPath).models as Array<Record<string, unknown>>;
		assert.deepEqual(models.map((m) => `${m.provider}/${m.id}`), ["openai/gpt-4o-mini"]);
	});

	it("子命令直接打开控制中心对应分区", async () => {
		const h = createHarness(root);
		await h.startSession();

		(h.ctx as unknown as { mode: string }).mode = "tui";
		const capture = async (args: string): Promise<string[]> => {
			let frame: string[] = [];
			(h.ctx.ui as unknown as { custom: unknown }).custom = async (
				factory: (
					tui: { requestRender: () => void },
					theme: { fg: (_c: string, s: string) => string; bold: (s: string) => string },
					kb: unknown,
					done: (result: unknown) => void,
				) => { render: (w: number) => string[]; handleInput: (d: string) => void },
			) => {
				const comp = factory(
					{ requestRender: () => {} },
					{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
					{},
					() => {},
				);
				frame = comp.render(100);
				comp.handleInput("\x1b");
				return undefined;
			};
			await h.run(args);
			return frame;
		};

		assert.equal((await capture("config")).some((l) => l.includes("▸ 2 策略")), true);
		assert.equal((await capture("models")).some((l) => l.includes("▸ 3 模型")), true);
		assert.equal((await capture("classifier")).some((l) => l.includes("▸ 4 决策")), true);
		assert.equal((await capture("health manage")).some((l) => l.includes("▸ 5 健康")), true);
	});

	it("TUI 决策页可直接配置 System One 端点、模型与密钥变量", async () => {
		const h = createHarness(root);
		await h.startSession();

		// 隔离密钥环境变量并桩掉端点模型列表请求，保证断言稳定且不访问真实网络
		const savedEnv = {
			classifier: process.env.CLASSIFIER_API_KEY,
			typesafe: process.env.TYPESAFE_API_KEY,
		};
		delete process.env.CLASSIFIER_API_KEY;
		delete process.env.TYPESAFE_API_KEY;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ data: [{ id: "jev/jev-latest" }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;

		const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
		let initial: string[] = [];
		let configured: string[] = [];
		let final: string[] = [];
		let stage = 0;

		try {
			h.inputAnswers.push("https://classifier.example.com/v1", "MY_DECISION_KEY");
			(h.ctx as unknown as { mode: string }).mode = "tui";
			(h.ctx.ui as unknown as { custom: unknown }).custom = async (
				factory: (
					tui: { requestRender: () => void },
					theme: { fg: (_c: string, s: string) => string; bold: (s: string) => string },
					kb: unknown,
					done: (result: unknown) => void,
				) => { render: (w: number) => string[]; handleInput: (d: string) => void },
			) => {
				stage++;
				let resolveDone: (value: unknown) => void = () => {};
				const result = new Promise<unknown>((resolve) => {
					resolveDone = resolve;
				});
				let finished = false;
				const comp = factory(
					{ requestRender: () => {} },
					{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
					{},
					() => {
						finished = true;
						resolveDone(undefined);
					},
				);

				if (stage === 2) {
					// 端点模型列表面板：回车选择第一个模型
					comp.handleInput("\r");
					return result;
				}
				if (stage === 3) {
					// 密钥面板：下移选中「改用环境变量」并回车
					comp.handleInput("\x1b[B");
					comp.handleInput("\r");
					return result;
				}

				// 切到决策页
				comp.handleInput("4");
				initial = comp.render(100);
				// 选中「System One 端点」并回车填写地址
				comp.handleInput("\x1b[B");
				comp.handleInput("\r");
				await tick();
				configured = comp.render(100);
				// 选中「模型」并回车，从端点模型列表中选择
				comp.handleInput("\x1b[B");
				comp.handleInput("\r");
				await tick();
				// 选中「密钥」并回车，在密钥面板选择「改用环境变量」
				comp.handleInput("\x1b[B");
				comp.handleInput("\x1b[B");
				comp.handleInput("\r");
				await tick();
				final = comp.render(100);
				if (!finished) comp.handleInput("\x1b");
				return result;
			};

			await h.run("");
		} finally {
			globalThis.fetch = originalFetch;
			if (savedEnv.classifier === undefined) delete process.env.CLASSIFIER_API_KEY;
			else process.env.CLASSIFIER_API_KEY = savedEnv.classifier;
			if (savedEnv.typesafe === undefined) delete process.env.TYPESAFE_API_KEY;
			else process.env.TYPESAFE_API_KEY = savedEnv.typesafe;
		}

		// 未配置时只展示入口行；配置后端点、模型、协议、密钥变量与状态直接显示在同一页
		assert.equal(initial.some((l) => l.includes("System One 端点") && l.includes("未配置")), true);
		assert.equal(initial.some((l) => /^\s*(?:▸\s*)?端点地址/.test(l)), false);
		assert.equal(configured.some((l) => l.includes("端点地址") && l.includes("classifier.example.com")), true);
		assert.equal(configured.some((l) => l.includes("https://classifier.example.com/v1")), true);
		assert.equal(configured.some((l) => l.includes("协议") && l.includes("System One")), true);
		assert.equal(
			configured.some((l) => /^\s*(?:▸\s*)?密钥\s/.test(l) && l.includes("CLASSIFIER_API_KEY") && l.includes("未设置")),
			true,
		);
		assert.equal(final.some((l) => l.includes("jev/jev-latest")), true);
		assert.equal(final.some((l) => l.includes("MY_DECISION_KEY")), true);

		const classifier = h.readJson(h.globalPath).classifier as Record<string, unknown>;
		assert.equal(classifier.provider, "auto");
		assert.equal(classifier.model, "jev/jev-latest");
		assert.deepEqual(classifier.customEndpoint, {
			baseUrl: "https://classifier.example.com/v1",
			importFromPiClassifier: false,
			apiKeyEnv: "MY_DECISION_KEY",
		});
	});

	it("决策页可直接填写密钥，密钥只写入全局配置且不出现在提示中", async () => {
		const h = createHarness(root);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(
			byPrefix("决策（"),
			byPrefix("System One 端点"),
			byPrefix("密钥："),
			byPrefix("直接填写密钥"),
			"返回分区列表",
			undefined,
		);
		h.inputAnswers.push("https://classifier.example.com/v1", "sk-test-direct-key");
		await h.run("classifier");

		const classifier = h.readJson(h.globalPath).classifier as Record<string, unknown>;
		assert.deepEqual(classifier.customEndpoint, {
			baseUrl: "https://classifier.example.com/v1",
			importFromPiClassifier: false,
			apiKey: "sk-test-direct-key",
		});
		assert.equal(h.notifications.some((n) => n.includes("sk-test-direct-key")), false);
	});

	it("保存位置为项目时拒绝直接填写密钥", async () => {
		writeProjectModels();
		const h = createHarness(root);
		await h.startSession();

		const byPrefix = (prefix: string) => (options: string[]) => options.find((o) => o.startsWith(prefix));
		h.selectAnswers.push(
			byPrefix("决策（"),
			byPrefix("System One 端点"),
			byPrefix("密钥："),
			byPrefix("直接填写密钥"),
			"返回分区列表",
			undefined,
		);
		h.inputAnswers.push("https://classifier.example.com/v1");
		await h.run("classifier");

		assert.match(h.notifications.at(-1) ?? "", /密钥只能保存在全局配置/);
		const classifier = h.readJson(h.projectPath).classifier as Record<string, unknown>;
		assert.equal((classifier.customEndpoint as Record<string, unknown>).apiKey, undefined);
	});

	it("TUI 直接填写密钥时输入内容掩码显示，保存后只显示掩码", async () => {
		const h = createHarness(root);
		await h.startSession();

		const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
		const frames: string[] = [];
		let stage = 0;
		h.inputAnswers.push("https://classifier.example.com/v1");
		(h.ctx as unknown as { mode: string }).mode = "tui";
		(h.ctx.ui as unknown as { custom: unknown }).custom = async (
			factory: (
				tui: { requestRender: () => void },
				theme: { fg: (_c: string, s: string) => string; bold: (s: string) => string },
				kb: unknown,
				done: (result: unknown) => void,
			) => { render: (w: number) => string[]; handleInput: (d: string) => void },
		) => {
			stage++;
			let resolveDone: (value: unknown) => void = () => {};
			const result = new Promise<unknown>((resolve) => {
				resolveDone = resolve;
			});
			let finished = false;
			const comp = factory(
				{ requestRender: () => {} },
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
				{},
				() => {
					finished = true;
					resolveDone(undefined);
				},
			);

			if (stage === 1) {
				// 决策页：填写端点地址后选中「密钥」行并回车
				comp.handleInput("4");
				comp.handleInput("\x1b[B");
				comp.handleInput("\r");
				await tick();
				comp.handleInput("\x1b[B");
				comp.handleInput("\x1b[B");
				comp.handleInput("\x1b[B");
				comp.handleInput("\r");
				await tick();
				frames.push(...comp.render(100));
				if (!finished) comp.handleInput("\x1b");
				return result;
			}
			if (stage === 2) {
				// 密钥面板：回车选择「直接填写密钥」
				comp.handleInput("\r");
				return result;
			}

			// 掩码输入：逐字符输入，退格删除末位后重新输入，回车确认
			for (const ch of "sk-test-1234") comp.handleInput(ch);
			frames.push(...comp.render(100));
			comp.handleInput("\x7f");
			comp.handleInput("5");
			frames.push(...comp.render(100));
			comp.handleInput("\r");
			return result;
		};

		await h.run("");

		// 输入过程与保存后的行都只显示掩码，不出现明文
		assert.equal(frames.some((l) => l.includes("sk-test")), false);
		assert.equal(frames.some((l) => l.includes("••")), true);
		assert.equal(frames.some((l) => l.includes("sk-…1235")), true);

		const classifier = h.readJson(h.globalPath).classifier as Record<string, unknown>;
		assert.equal((classifier.customEndpoint as Record<string, unknown>).apiKey, "sk-test-1235");
	});

	it("/fusion health manage 在重置冷却模型前后列表长度与固定管理项行号保持不变", async () => {
		writeProjectModels();
		const h = createHarness(root);
		await h.startSession();

		for (const fn of h.handlers.get("message_end") ?? []) {
			await fn(
				{
					message: {
						role: "assistant",
						provider: "openai",
						model: "gpt-4o-mini",
						stopReason: "error",
						errorMessage: "429 rate limit",
					},
				},
				h.ctx,
			);
		}

		let before: string[] = [];
		let after: string[] = [];
		let call = 0;
		(h.ctx as unknown as { mode: string }).mode = "tui";
		(h.ctx.ui as unknown as { custom: unknown }).custom = async (
			factory: (
				tui: { requestRender: () => void },
				theme: { fg: (_c: string, s: string) => string; bold: (s: string) => string },
				kb: unknown,
				done: (result: unknown) => void,
			) => { render: (w: number) => string[]; handleInput: (d: string) => void },
		) => {
			call++;
			let resolveDone: (value: unknown) => void = () => {};
			const result = new Promise<unknown>((resolve) => {
				resolveDone = resolve;
			});
			let finished = false;
			const comp = factory(
				{ requestRender: () => {} },
				{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
				{},
				() => {
					finished = true;
					resolveDone(undefined);
				},
			);

			if (call > 1) {
				// 重置面板：按 Enter 重置第一个异常模型
				comp.handleInput("\r");
				return result;
			}

			// 健康页首项为「重置冷却」，按 Enter 打开重置面板
			before = comp.render(100);
			comp.handleInput("\r");
			await new Promise((resolve) => setTimeout(resolve, 10));
			after = comp.render(100);
			if (!finished) comp.handleInput("\x1b");
			return result;
		};

		await h.run("health manage");

		assert.equal(call, 2);
		// 重置前后总行数与每一固定项所在行号完全一致
		assert.equal(before.length, after.length);
		assert.equal(
			before.findIndex((l) => l.includes("健康追踪")),
			after.findIndex((l) => l.includes("健康追踪")),
		);
		assert.equal(
			before.findIndex((l) => l.includes("冷却时长")),
			after.findIndex((l) => l.includes("冷却时长")),
		);
		assert.equal(before.some((l) => l.includes("1 个异常")), true);
		assert.equal(after.some((l) => l.includes("全部健康")), true);
		assert.equal(h.notifications.some((n) => n.includes("已重置模型健康状态: openai/gpt-4o-mini")), true);
	});

	it("Provider 级冷却在状态与健康命令中展示并支持按 Provider 名称重置", async () => {
		const h = createHarness(root);
		const ultra1 = makeChatModel("google-ai-ultra", "gemini-4-hydrogen");
		const ultra2 = makeChatModel("google-ai-ultra", "gemini-4-neon");
		const claude = makeChatModel("anthropic", "claude-opus-4-5");
		h.ctx.modelRegistry.getAvailable = () => [ultra1, ultra2, claude];
		h.ctx.modelRegistry.find = (p: string, id: string) =>
			[ultra1, ultra2, claude].find((m) => m.provider === p && m.id === id);
		await h.startSession();

		for (const fn of h.handlers.get("message_end") ?? []) {
			await fn(
				{
					message: {
						role: "assistant",
						provider: "google-ai-ultra",
						model: "gemini-4-hydrogen",
						stopReason: "error",
						errorMessage: "429 Monthly Google AI Ultra allowance reached",
					},
				},
				h.ctx,
			);
		}

		await h.run("health");
		const report = h.notifications.at(-1) ?? "";
		assert.match(report, /google-ai-ultra\/gemini-4-hydrogen: 冷却中/);
		assert.match(report, /google-ai-ultra\/gemini-4-neon: 冷却中/);
		assert.match(report, /提供商冷却/);
		assert.match(report, /anthropic\/claude-opus-4-5: 健康/);

		await h.run("health reset google-ai-ultra");
		await h.run("health");
		const afterReset = h.notifications.at(-1) ?? "";
		assert.match(afterReset, /google-ai-ultra\/gemini-4-hydrogen: 健康/);
		assert.match(afterReset, /google-ai-ultra\/gemini-4-neon: 健康/);

		// 虚拟模型自身报错不进入健康冷却记录
		for (const fn of h.handlers.get("message_end") ?? []) {
			await fn(
				{
					message: {
						role: "assistant",
						api: "pi-virtual",
						provider: "router",
						model: "fusion",
						stopReason: "error",
						errorMessage: "401 虚拟路由异常",
					},
				},
				h.ctx,
			);
		}
		await h.run("health");
		const afterVirtualError = h.notifications.at(-1) ?? "";
		assert.equal(afterVirtualError.includes("router/fusion"), false);
	});
});
