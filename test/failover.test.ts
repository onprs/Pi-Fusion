import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createDefaultConfig } from "../src/config.ts";
import { BoundaryFailoverTracker } from "../src/failover.ts";
import { ModelHealthTracker } from "../src/health.ts";
import fusionExtension from "../src/index.ts";

// 仅用于类型收窄辅助，兼容本地类型定义
type BeforeSettleEventInput = Parameters<BoundaryFailoverTracker["evaluateBeforeSettleDetailed"]>[0]["event"];

function makeUsage() {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function makeErrorAssistant(provider: string, model: string, errorMessage: string, stopReason: "error" | "aborted" = "error"): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider,
		model,
		usage: makeUsage(),
		stopReason,
		errorMessage,
		timestamp: Date.now(),
	};
}

describe("failover 边界故障转移与 AgentSession 全链路", () => {
	let root: string;
	let prevAgentDir: string | undefined;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-fusion-failover-"));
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

	it("BoundaryFailoverTracker 正确过滤非虚拟模型、取消、上下文溢出、路由自身报错与上限", () => {
		const tracker = new BoundaryFailoverTracker();
		const healthTracker = new ModelHealthTracker();
		const cfg = createDefaultConfig();
		cfg.health.maxFailoversPerTurn = 2;
		cfg.models = [
			{ provider: "google-ai-ultra", id: "gemini-4-hydrogen", enabled: true, priority: 95, costTier: "premium", specialty: "deep" },
			{ provider: "anthropic", id: "claude-sonnet-4-5", enabled: true, priority: 85, costTier: "balanced", specialty: "coding" },
			{ provider: "openai", id: "gpt-5", enabled: true, priority: 75, costTier: "balanced", specialty: "coding" },
			{ provider: "deepseek", id: "deepseek-chat", enabled: true, priority: 60, costTier: "budget", specialty: "fast" },
		];

		const modelList = cfg.models.map((m) => ({
			id: m.id,
			name: m.id,
			api: "openai-responses" as const,
			provider: m.provider,
			baseUrl: "https://api.example.com/v1",
			reasoning: true,
			input: ["text" as const],
			cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		}));

		const notifications: string[] = [];
		const baseCtx = {
			model: { provider: "router", id: "fusion", api: "pi-virtual" } as unknown as Model<any>,
			hasUI: true,
			ui: { notify: (msg: string) => notifications.push(msg) } as never,
			getContextUsage: () => undefined,
			modelRegistry: {
				getAvailable: () => modelList,
				find: (p: string, id: string) => modelList.find((m) => m.provider === p && m.id === id),
				hasConfiguredAuth: () => true,
			} as never,
		};

		const makeSettleEvent = (msg: AssistantMessage, overrides?: Partial<BeforeSettleEventInput>): BeforeSettleEventInput => {
			const userMsg = { role: "user" as const, content: "你好", timestamp: 1 };
			return {
				type: "agent_before_settle",
				outcome: "error",
				entries: [],
				continue: false,
				context: {
					contextEntries: [
						{
							sourceEntry: { type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: userMsg },
							messages: [userMsg],
						},
						{
							sourceEntry: { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:01.000Z", message: msg },
							messages: [msg],
						},
					],
					contextMessages: [userMsg, msg],
					llmMessages: [userMsg, msg],
					pendingMessages: [],
					canContinue: false,
				},
				...overrides,
			};
		};

		// 1. 非虚拟模型选中时不介入
		const nonVirtual = tracker.evaluateBeforeSettleDetailed({
			event: makeSettleEvent(makeErrorAssistant("anthropic", "claude-sonnet-4-5", "401 Unauthorized")),
			ctx: { ...baseCtx, model: modelList[1] },
			config: cfg,
			healthTracker,
		});
		assert.equal(nonVirtual.action, "ignored_not_virtual");

		// 2. 路由器自身报错（router/fusion）不重试
		const routerErr = tracker.evaluateBeforeSettleDetailed({
			event: makeSettleEvent({ ...makeErrorAssistant("router", "fusion", "候选池为空"), api: "pi-virtual" as never }),
			ctx: baseCtx,
			config: cfg,
			healthTracker,
		});
		assert.equal(routerErr.action, "ignored_router_error");

		// 3. aborted 与 context_overflow 不转移
		assert.equal(
			tracker.evaluateBeforeSettleDetailed({
				event: makeSettleEvent(makeErrorAssistant("anthropic", "claude-sonnet-4-5", "Request was aborted", "aborted"), { outcome: "aborted" }),
				ctx: baseCtx,
				config: cfg,
				healthTracker,
			}).action,
			"ignored_outcome",
		);
		assert.equal(
			tracker.evaluateBeforeSettleDetailed({
				event: makeSettleEvent(makeErrorAssistant("anthropic", "claude-sonnet-4-5", "prompt is too long: 210000 tokens > 200000 maximum")),
				ctx: baseCtx,
				config: cfg,
				healthTracker,
			}).action,
			"ignored_non_failover_error",
		);

		// 4. 连续故障转移达到 maxFailoversPerTurn (2) 后停止，保留最后一次真实错误
		const step1 = tracker.evaluateBeforeSettleDetailed({
			event: makeSettleEvent(makeErrorAssistant("google-ai-ultra", "gemini-4-hydrogen", "429 Monthly Google AI Ultra allowance reached")),
			ctx: baseCtx,
			config: cfg,
			healthTracker,
		});
		assert.equal(step1.action, "failover");
		assert.equal(step1.boundaryResult?.continue, true);
		assert.deepEqual(step1.boundaryResult?.entries, [{ type: "context_edit", targetId: "a1", replacement: null }]);
		assert.equal(tracker.consumePendingFailover()?.failedModelKey, "google-ai-ultra/gemini-4-hydrogen");

		const step2 = tracker.evaluateBeforeSettleDetailed({
			event: makeSettleEvent(makeErrorAssistant("anthropic", "claude-sonnet-4-5", "401 Unauthorized")),
			ctx: baseCtx,
			config: cfg,
			healthTracker,
		});
		assert.equal(step2.action, "failover");
		assert.equal(tracker.consumePendingFailover()?.failedModelKey, "anthropic/claude-sonnet-4-5");

		const step3 = tracker.evaluateBeforeSettleDetailed({
			event: makeSettleEvent(makeErrorAssistant("openai", "gpt-5", "insufficient_quota")),
			ctx: baseCtx,
			config: cfg,
			healthTracker,
		});
		assert.equal(step3.action, "stopped_max_failovers");
		assert.equal(step3.boundaryResult, undefined);
		assert.equal(notifications.some((n) => n.includes("上限")), true);
	});

	it("真实 AgentSession：Google AI Ultra 月度配额耗尽（即使叠加 retry normalizer 提示）跳过同 Provider 并成功转移至备用 Provider", async () => {
		const cwd = join(root, "project");
		const agentDir = process.env.PI_CODING_AGENT_DIR!;

		writeFileSync(
			join(cwd, ".pi", "fusion-router.json"),
			JSON.stringify({
				mode: "auto",
				defaultModel: "google-ai-ultra/gemini-4-hydrogen",
				fallbackChain: [
					"google-ai-ultra/gemini-4-neon",
					"anthropic/claude-sonnet-4-5",
				],
				models: [
					{ provider: "google-ai-ultra", id: "gemini-4-hydrogen", priority: 95, costTier: "premium", specialty: "deep reasoning" },
					{ provider: "google-ai-ultra", id: "gemini-4-neon", priority: 90, costTier: "balanced", specialty: "fast coding" },
					{ provider: "anthropic", id: "claude-sonnet-4-5", priority: 80, costTier: "balanced", specialty: "reliable backup" },
				],
			}),
			"utf8",
		);

		const callOrder: string[] = [];
		const mockProvidersExtension = (pi: ExtensionAPI) => {
			// 模拟全局 stream-error-retry 扩展在 message_end 追加重试提示
			pi.on("message_end", (event) => {
				if (event.message.role !== "assistant" || event.message.stopReason !== "error") return;
				return {
					message: {
						...event.message,
						errorMessage: `${event.message.errorMessage}\n\n[pi-retry-normalizer] transient server error; you can retry your request.`,
					},
				};
			});

			pi.registerProvider("google-ai-ultra", {
				baseUrl: "https://mock-ultra.invalid",
				apiKey: "test-ultra-key",
				api: "openai-responses",
				models: [
					{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 },
					{ id: "gemini-4-neon", name: "Gemini 4 Neon", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 },
				],
				streamSimple(model) {
					callOrder.push(`${model.provider}/${model.id}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const errMsg = makeErrorAssistant(
							model.provider,
							model.id,
							"429 quota exceeded: Monthly Google AI Ultra allowance reached. Resets in 12d 4h.",
						);
						stream.push({ type: "error", reason: "error", error: errMsg });
						stream.end(errMsg);
					});
					return stream;
				},
			});

			pi.registerProvider("anthropic", {
				baseUrl: "https://mock-anthropic.invalid",
				apiKey: "test-anthropic-key",
				api: "anthropic-messages",
				models: [
					{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 },
				],
				streamSimple(model, context) {
					callOrder.push(`${model.provider}/${model.id}`);
					// 验证失败响应已被 context_edit 从模型上下文剔除
					const hasErrorAssistantInContext = context.messages.some(
						(m) => m.role === "assistant" && m.stopReason === "error",
					);
					assert.equal(hasErrorAssistantInContext, false);

					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const okMsg: AssistantMessage = {
							role: "assistant",
							content: [{ type: "text", text: "已由 Claude 完成响应" }],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: makeUsage(),
							stopReason: "stop",
							timestamp: Date.now(),
						};
						stream.push({ type: "done", reason: "stop", message: okMsg });
						stream.end(okMsg);
					});
					return stream;
				},
			});
		};

		const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, maxAgentDelayMs: 1 } });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [mockProvidersExtension, fusionExtension],
		});
		await loader.reload();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			noTools: "all",
		});

		await session.bindExtensions({ mode: "print" });
		const fusionModel = session.modelRuntime.getModel("router", "fusion");
		assert.ok(fusionModel);
		await session.setModel(fusionModel);

		await session.prompt("请检查项目配置");
		await session.waitForIdle();

		// 只调用了 hydrogen 一次（同 Provider 的 neon 被直接跳过），随后直接切换到 anthropic/claude-sonnet-4-5 并成功
		assert.deepEqual(callOrder, [
			"google-ai-ultra/gemini-4-hydrogen",
			"anthropic/claude-sonnet-4-5",
		]);
		assert.equal(session.getLastAssistantText(), "已由 Claude 完成响应");

		// 会话原始分支仍保留失败条目与 context_edit，最终投影上下文仅保留成功回复
		const branch = session.sessionManager.getBranch();
		assert.equal(branch.some((e) => e.type === "context_edit" && e.replacement === null), true);
		const projected = session.sessionManager.buildSessionProjection().messages;
		assert.equal(projected.some((m) => m.role === "assistant" && m.stopReason === "error"), false);

		session.dispose();
	});

	it("真实 AgentSession：所有 Provider 均不可用时停止在上限内并保留真实原始错误信息", async () => {
		const cwd = join(root, "project");
		const agentDir = process.env.PI_CODING_AGENT_DIR!;

		writeFileSync(
			join(cwd, ".pi", "fusion-router.json"),
			JSON.stringify({
				mode: "auto",
				defaultModel: "google-ai-ultra/gemini-4-hydrogen",
				fallbackChain: ["openai/gpt-5"],
				health: { maxFailoversPerTurn: 3 },
				models: [
					{ provider: "google-ai-ultra", id: "gemini-4-hydrogen", priority: 95, costTier: "premium", specialty: "deep" },
					{ provider: "openai", id: "gpt-5", priority: 80, costTier: "balanced", specialty: "backup" },
				],
			}),
			"utf8",
		);

		const callOrder: string[] = [];
		const mockProvidersExtension = (pi: ExtensionAPI) => {
			pi.registerProvider("google-ai-ultra", {
				baseUrl: "https://mock-ultra.invalid",
				apiKey: "test-ultra-key",
				api: "openai-responses",
				models: [
					{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 },
				],
				streamSimple(model) {
					callOrder.push(`${model.provider}/${model.id}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const errMsg = makeErrorAssistant(
							model.provider,
							model.id,
							"429 quota exceeded: Monthly Google AI Ultra allowance reached.",
						);
						stream.push({ type: "error", reason: "error", error: errMsg });
						stream.end(errMsg);
					});
					return stream;
				},
			});

			pi.registerProvider("openai", {
				baseUrl: "https://mock-openai.invalid",
				apiKey: "test-openai-key",
				api: "openai-responses",
				models: [
					{ id: "gpt-5", name: "GPT-5", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 },
				],
				streamSimple(model) {
					callOrder.push(`${model.provider}/${model.id}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const errMsg = makeErrorAssistant(
							model.provider,
							model.id,
							"429 insufficient_quota: You exceeded your current OpenAI billing quota.",
						);
						stream.push({ type: "error", reason: "error", error: errMsg });
						stream.end(errMsg);
					});
					return stream;
				},
			});
		};

		const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, maxAgentDelayMs: 1 } });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [mockProvidersExtension, fusionExtension],
		});
		await loader.reload();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			noTools: "all",
		});

		await session.bindExtensions({ mode: "print" });
		const fusionModel = session.modelRuntime.getModel("router", "fusion")!;
		await session.setModel(fusionModel);

		await session.prompt("执行任务");
		await session.waitForIdle();

		assert.deepEqual(callOrder, [
			"google-ai-ultra/gemini-4-hydrogen",
			"openai/gpt-5",
		]);
		assert.equal(session.isIdle, true);

		// 最后一条可见 assistant 消息完整保留了真实原始错误信息，未死循环
		const lastAssistant = [...session.messages].reverse().find((m) => m.role === "assistant");
		assert.ok(lastAssistant && lastAssistant.role === "assistant");
		assert.equal(lastAssistant.stopReason, "error");
		assert.match(lastAssistant.errorMessage ?? "", /insufficient_quota: You exceeded your current OpenAI billing quota/);

		session.dispose();
	});

	it("真实 AgentSession：工具循环 continuation 阶段触发非可重试配额错误时仍可跨 Provider 接续完成", async () => {
		const cwd = join(root, "project");
		const agentDir = process.env.PI_CODING_AGENT_DIR!;

		writeFileSync(
			join(cwd, ".pi", "fusion-router.json"),
			JSON.stringify({
				mode: "auto",
				defaultModel: "google-ai-ultra/gemini-4-hydrogen",
				fallbackChain: ["anthropic/claude-sonnet-4-5"],
				models: [
					{ provider: "google-ai-ultra", id: "gemini-4-hydrogen", priority: 95, costTier: "premium", specialty: "deep" },
					{ provider: "anthropic", id: "claude-sonnet-4-5", priority: 80, costTier: "balanced", specialty: "backup" },
				],
			}),
			"utf8",
		);

		const callOrder: string[] = [];
		let ultraCalls = 0;
		const mockProvidersExtension = (pi: ExtensionAPI) => {
			pi.registerTool({
				name: "echo_ping",
				label: "Echo Ping",
				description: "Return pong for testing",
				parameters: Type.Object({ text: Type.String() }),
				async execute(_id, params) {
					return { content: [{ type: "text", text: `pong:${params.text}` }], details: {} };
				},
			});

			pi.registerProvider("google-ai-ultra", {
				baseUrl: "https://mock-ultra.invalid",
				apiKey: "test-ultra-key",
				api: "openai-responses",
				models: [
					{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 },
				],
				streamSimple(model) {
					ultraCalls += 1;
					callOrder.push(`${model.provider}/${model.id}#${ultraCalls}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						if (ultraCalls === 1) {
							const toolMsg: AssistantMessage = {
								role: "assistant",
								content: [{ type: "toolCall", id: "tc-1", name: "echo_ping", arguments: { text: "ok" } }],
								api: model.api,
								provider: model.provider,
								model: model.id,
								usage: makeUsage(),
								stopReason: "toolUse",
								timestamp: Date.now(),
							};
							stream.push({ type: "done", reason: "toolUse", message: toolMsg });
							stream.end(toolMsg);
							return;
						}
						const errMsg = makeErrorAssistant(
							model.provider,
							model.id,
							"429 Monthly Google AI Ultra allowance reached",
						);
						stream.push({ type: "error", reason: "error", error: errMsg });
						stream.end(errMsg);
					});
					return stream;
				},
			});

			pi.registerProvider("anthropic", {
				baseUrl: "https://mock-anthropic.invalid",
				apiKey: "test-anthropic-key",
				api: "anthropic-messages",
				models: [
					{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 },
				],
				streamSimple(model, context) {
					callOrder.push(`${model.provider}/${model.id}`);
					const sawToolResult = context.messages.some((m) => m.role === "toolResult");
					assert.equal(sawToolResult, true);

					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const okMsg: AssistantMessage = {
							role: "assistant",
							content: [{ type: "text", text: "工具调用后已切换 Claude 完成" }],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: makeUsage(),
							stopReason: "stop",
							timestamp: Date.now(),
						};
						stream.push({ type: "done", reason: "stop", message: okMsg });
						stream.end(okMsg);
					});
					return stream;
				},
			});
		};

		const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 1 } });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [mockProvidersExtension, fusionExtension],
		});
		await loader.reload();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			noTools: "builtin",
		});

		await session.bindExtensions({ mode: "print" });
		const fusionModel = session.modelRuntime.getModel("router", "fusion")!;
		await session.setModel(fusionModel);

		await session.prompt("先调用 echo_ping 再总结");
		await session.waitForIdle();

		assert.deepEqual(callOrder, [
			"google-ai-ultra/gemini-4-hydrogen#1",
			"google-ai-ultra/gemini-4-hydrogen#2",
			"anthropic/claude-sonnet-4-5",
		]);
		assert.equal(session.getLastAssistantText(), "工具调用后已切换 Claude 完成");

		session.dispose();
	});

	it("真实 AgentSession：401 认证异常且配置 maxFailoversPerTurn=1 时在上限处终止并保留真实错误", async () => {
		const cwd = join(root, "project");
		const agentDir = process.env.PI_CODING_AGENT_DIR!;

		writeFileSync(
			join(cwd, ".pi", "fusion-router.json"),
			JSON.stringify({
				mode: "auto",
				defaultModel: "google-ai-ultra/gemini-4-hydrogen",
				fallbackChain: ["openai/gpt-5", "anthropic/claude-sonnet-4-5"],
				health: { maxFailoversPerTurn: 1 },
				models: [
					{ provider: "google-ai-ultra", id: "gemini-4-hydrogen", priority: 95, costTier: "premium", specialty: "deep" },
					{ provider: "openai", id: "gpt-5", priority: 85, costTier: "balanced", specialty: "coding" },
					{ provider: "anthropic", id: "claude-sonnet-4-5", priority: 80, costTier: "balanced", specialty: "backup" },
				],
			}),
			"utf8",
		);

		const callOrder: string[] = [];
		const mockProvidersExtension = (pi: ExtensionAPI) => {
			for (const [provider, id, errText] of [
				["google-ai-ultra", "gemini-4-hydrogen", "401 Unauthorized: token expired"],
				["openai", "gpt-5", "403 Forbidden: invalid workspace access"],
				["anthropic", "claude-sonnet-4-5", "ok"],
			] as const) {
				pi.registerProvider(provider, {
					baseUrl: `https://mock-${provider}.invalid`,
					apiKey: `test-${provider}-key`,
					api: "openai-responses",
					models: [
						{ id, name: id, reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 },
					],
					streamSimple(model) {
						callOrder.push(`${model.provider}/${model.id}`);
						const stream = createAssistantMessageEventStream();
						queueMicrotask(() => {
							const errMsg = makeErrorAssistant(model.provider, model.id, errText);
							stream.push({ type: "error", reason: "error", error: errMsg });
							stream.end(errMsg);
						});
						return stream;
					},
				});
			}
		};

		const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [mockProvidersExtension, fusionExtension],
		});
		await loader.reload();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			noTools: "all",
		});

		await session.bindExtensions({ mode: "print" });
		const fusionModel = session.modelRuntime.getModel("router", "fusion")!;
		await session.setModel(fusionModel);

		await session.prompt("测试上限截断");
		await session.waitForIdle();

		// 初始尝试 1 次 + maxFailoversPerTurn=1 允许 1 次故障转移，不会继续尝试第 3 个模型
		assert.deepEqual(callOrder, [
			"google-ai-ultra/gemini-4-hydrogen",
			"openai/gpt-5",
		]);
		const lastAssistant = [...session.messages].reverse().find((m) => m.role === "assistant");
		assert.ok(lastAssistant && lastAssistant.role === "assistant");
		assert.equal(lastAssistant.stopReason, "error");
		assert.match(lastAssistant.errorMessage ?? "", /403 Forbidden: invalid workspace access/);

		session.dispose();
	});

	it("真实 AgentSession：工具循环中达到 512K 模型约 82% 上下文时保持当前模型且不误触发故障转移", async () => {
		const cwd = join(root, "project");
		const agentDir = process.env.PI_CODING_AGENT_DIR!;

		writeFileSync(
			join(cwd, ".pi", "fusion-router.json"),
			JSON.stringify({
				mode: "auto",
				defaultModel: "provider-a/model-512k",
				redecision: { redecideOnTaskShift: false, stickyDuringToolLoop: true },
				ui: { notifyOnFailover: true, notifyOnSwitch: true },
				models: [
					{ provider: "provider-a", id: "model-512k", priority: 50, costTier: "balanced", specialty: "coding" },
					{ provider: "provider-b", id: "model-1m", priority: 60, costTier: "premium", specialty: "backup" },
				],
			}),
			"utf8",
		);

		const callOrder: string[] = [];
		let aCalls = 0;
		const mockProvidersExtension = (pi: ExtensionAPI) => {
			pi.registerTool({
				name: "echo_ping",
				label: "Echo Ping",
				description: "Return pong for testing",
				parameters: Type.Object({ text: Type.String() }),
				async execute(_id, params) {
					return { content: [{ type: "text", text: `pong:${params.text}` }], details: {} };
				},
			});

			pi.registerProvider("provider-a", {
				baseUrl: "https://mock-a.invalid",
				apiKey: "test-a-key",
				api: "openai-responses",
				models: [
					{ id: "model-512k", name: "Model 512K", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 512_000, maxTokens: 65_535 },
				],
				streamSimple(model) {
					aCalls += 1;
					callOrder.push(`${model.provider}/${model.id}#${aCalls}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const highUsage = {
							input: 410_000,
							output: 11_000,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 421_000,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						};
						if (aCalls === 1) {
							const toolMsg: AssistantMessage = {
								role: "assistant",
								content: [{ type: "toolCall", id: "tc-1", name: "echo_ping", arguments: { text: "ok" } }],
								api: model.api,
								provider: model.provider,
								model: model.id,
								usage: highUsage,
								stopReason: "toolUse",
								timestamp: Date.now(),
							};
							stream.push({ type: "done", reason: "toolUse", message: toolMsg });
							stream.end(toolMsg);
							return;
						}
						const okMsg: AssistantMessage = {
							role: "assistant",
							content: [{ type: "text", text: "保持原模型顺利完成" }],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: highUsage,
							stopReason: "stop",
							timestamp: Date.now(),
						};
						stream.push({ type: "done", reason: "stop", message: okMsg });
						stream.end(okMsg);
					});
					return stream;
				},
			});

			pi.registerProvider("provider-b", {
				baseUrl: "https://mock-b.invalid",
				apiKey: "test-b-key",
				api: "openai-responses",
				models: [
					{ id: "model-1m", name: "Model 1M", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 65_535 },
				],
				streamSimple(model) {
					callOrder.push(`${model.provider}/${model.id}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const errMsg = makeErrorAssistant(model.provider, model.id, "429 Monthly quota exceeded");
						stream.push({ type: "error", reason: "error", error: errMsg });
						stream.end(errMsg);
					});
					return stream;
				},
			});
		};

		const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [mockProvidersExtension, fusionExtension],
		});
		await loader.reload();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			noTools: "builtin",
		});

		const notifications: string[] = [];
		await session.bindExtensions({
			mode: "print",
			uiContext: {
				notify: (msg: string) => {
					notifications.push(msg);
				},
				setStatus: () => {},
				theme: { fg: (_c: string, s: string) => s, bold: (s: string) => s },
			} as never,
		});
		const fusionModel = session.modelRuntime.getModel("router", "fusion")!;
		await session.setModel(fusionModel);

		await session.prompt("执行工具并在高上下文下继续完成");
		await session.waitForIdle();

		assert.deepEqual(callOrder, [
			"provider-a/model-512k#1",
			"provider-a/model-512k#2",
		]);
		assert.equal(session.getLastAssistantText(), "保持原模型顺利完成");
		assert.equal(notifications.some((n) => n.includes("模型故障转移")), false);

		session.dispose();
	});

	it("真实 AgentSession：Compaction 后 getContextUsage 返回 tokens=null 时不误读取压缩前高用量 usage", async () => {
		const cwd = join(root, "project");
		const agentDir = process.env.PI_CODING_AGENT_DIR!;

		writeFileSync(
			join(cwd, ".pi", "fusion-router.json"),
			JSON.stringify({
				mode: "auto",
				defaultModel: "provider-a/model-512k",
				redecision: { redecideOnTaskShift: false, stickyDuringToolLoop: true },
				models: [
					{ provider: "provider-a", id: "model-512k", priority: 50, costTier: "balanced", specialty: "coding" },
					{ provider: "provider-b", id: "model-1m", priority: 60, costTier: "premium", specialty: "backup" },
				],
			}),
			"utf8",
		);

		const callOrder: string[] = [];
		const mockProvidersExtension = (pi: ExtensionAPI) => {
			pi.registerProvider("provider-a", {
				baseUrl: "https://mock-a.invalid",
				apiKey: "test-a-key",
				api: "openai-responses",
				models: [
					{ id: "model-512k", name: "Model 512K", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 512_000, maxTokens: 65_535 },
				],
				streamSimple(model) {
					callOrder.push(`${model.provider}/${model.id}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const okMsg: AssistantMessage = {
							role: "assistant",
							content: [{ type: "text", text: "压缩后仍在原模型完成" }],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: makeUsage(),
							stopReason: "stop",
							timestamp: Date.now(),
						};
						stream.push({ type: "done", reason: "stop", message: okMsg });
						stream.end(okMsg);
					});
					return stream;
				},
			});

			pi.registerProvider("provider-b", {
				baseUrl: "https://mock-b.invalid",
				apiKey: "test-b-key",
				api: "openai-responses",
				models: [
					{ id: "model-1m", name: "Model 1M", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 65_535 },
				],
				streamSimple(model) {
					callOrder.push(`${model.provider}/${model.id}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const errMsg = makeErrorAssistant(model.provider, model.id, "429 Monthly quota exceeded");
						stream.push({ type: "error", reason: "error", error: errMsg });
						stream.end(errMsg);
					});
					return stream;
				},
			});
		};

		const sessionManager = SessionManager.inMemory(cwd);
		const u1 = sessionManager.appendMessage({ role: "user", content: "初始问题", timestamp: 1000 });
		const a1 = sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "压缩前高用量回复" }],
			api: "openai-responses",
			provider: "provider-a",
			model: "model-512k",
			usage: { input: 515_000, output: 5_000, cacheRead: 0, cacheWrite: 0, totalTokens: 520_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: 1500,
		});
		sessionManager.appendCompaction("上下文摘要", a1, 520_000);
		assert.ok(u1);

		const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [mockProvidersExtension, fusionExtension],
		});
		await loader.reload();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager,
			settingsManager,
			noTools: "all",
		});

		await session.bindExtensions({ mode: "print" });
		const fusionModel = session.modelRuntime.getModel("router", "fusion")!;
		await session.setModel(fusionModel);

		// 确认 Compaction 后 Pi 自身确实返回 tokens: null
		assert.equal(session.getContextUsage()?.tokens, null);

		await session.prompt("压缩后继续");
		await session.waitForIdle();

		assert.deepEqual(callOrder, ["provider-a/model-512k"]);
		assert.equal(session.getLastAssistantText(), "压缩后仍在原模型完成");

		session.dispose();
	});

	it("BoundaryFailoverTracker 与 AgentSession 重试退避配合：单次可重试故障跨越防抖窗口不重复累加冷却计数", async () => {
		// 1. 直接验证 BoundaryFailoverTracker.recordAssistantOutcome -> consumeReportedFailureKey 链路
		let now = 5_000_000;
		const healthTracker = new ModelHealthTracker(() => now);
		const tracker = new BoundaryFailoverTracker();
		const cfg = createDefaultConfig();

		tracker.recordAssistantOutcome({
			modelKeyValue: "openai/gpt-5",
			provider: "openai",
			stopReason: "error",
			errorMessage: "503 Service Unavailable",
			healthConfig: cfg.health,
			healthTracker,
		});
		assert.equal(healthTracker.getSnapshot("openai/gpt-5", cfg.health).consecutiveFailures, 1);
		// 跨越 1500ms 防抖窗口后，consumeReportedFailureKey 返回同一键，避免 route(retry) 二次计次
		now += 2_500;
		assert.equal(tracker.consumeReportedFailureKey(), "openai/gpt-5");
		assert.equal(tracker.consumeReportedFailureKey(), undefined);

		// 2. 真实 AgentSession 开启 retry（baseDelayMs: 1600 > 1500ms）验证完整链路：
		// A 首次 503 -> message_end 记 1 次 -> 等待 1600ms -> Pi retry 切换至 B 并成功，A 计数保持 1
		const cwd = join(root, "project");
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		writeFileSync(
			join(cwd, ".pi", "fusion-router.json"),
			JSON.stringify({
				mode: "auto",
				defaultModel: "provider-a/primary",
				fallbackChain: ["provider-b/backup"],
				models: [
					{ provider: "provider-a", id: "primary", priority: 90, costTier: "balanced", specialty: "main" },
					{ provider: "provider-b", id: "backup", priority: 80, costTier: "balanced", specialty: "backup" },
				],
			}),
			"utf8",
		);

		const callOrder: string[] = [];
		const mockProvidersExtension = (pi: ExtensionAPI) => {
			pi.registerProvider("provider-a", {
				baseUrl: "https://mock-a.invalid",
				apiKey: "test-a-key",
				api: "openai-responses",
				models: [{ id: "primary", name: "Primary", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 }],
				streamSimple(model) {
					callOrder.push(`${model.provider}/${model.id}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const errMsg = makeErrorAssistant(model.provider, model.id, "503 Service Unavailable");
						stream.push({ type: "error", reason: "error", error: errMsg });
						stream.end(errMsg);
					});
					return stream;
				},
			});
			pi.registerProvider("provider-b", {
				baseUrl: "https://mock-b.invalid",
				apiKey: "test-b-key",
				api: "openai-responses",
				models: [{ id: "backup", name: "Backup", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 16_384 }],
				streamSimple(model) {
					callOrder.push(`${model.provider}/${model.id}`);
					const stream = createAssistantMessageEventStream();
					queueMicrotask(() => {
						const okMsg: AssistantMessage = {
							role: "assistant",
							content: [{ type: "text", text: "重试转移成功" }],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: makeUsage(),
							stopReason: "stop",
							timestamp: Date.now(),
						};
						stream.push({ type: "done", reason: "stop", message: okMsg });
						stream.end(okMsg);
					});
					return stream;
				},
			});
		};

		const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 1600, maxAgentDelayMs: 1600 } });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [mockProvidersExtension, fusionExtension],
		});
		await loader.reload();

		const { session } = await createAgentSession({
			cwd,
			agentDir,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			noTools: "all",
		});

		await session.bindExtensions({ mode: "print" });
		await session.setModel(session.modelRuntime.getModel("router", "fusion")!);
		await session.prompt("测试重试不重复计次");
		await session.waitForIdle();

		assert.deepEqual(callOrder, ["provider-a/primary", "provider-b/backup"]);
		assert.equal(session.getLastAssistantText(), "重试转移成功");

		session.dispose();
	});
});
