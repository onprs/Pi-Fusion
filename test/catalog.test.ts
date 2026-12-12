import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { buildCandidatePool, estimateUsedTokensFromMessages } from "../src/catalog.ts";
import { createDefaultConfig } from "../src/config.ts";
import { ModelHealthTracker } from "../src/health.ts";

function makeModel(provider: string, id: string, overrides: Partial<Model<Api>> = {}): Model<Api> {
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
		...overrides,
	};
}

describe("catalog 候选模型池与容量守卫", () => {
	it("自动排除虚拟模型与未认证模型，候选池与决策候选均不设上限", () => {
		const models: Model<Api>[] = [
			makeModel("router", "fusion", { api: "pi-virtual" as Api }),
		];
		for (let i = 0; i < 16; i++) {
			const tierTag = i % 3 === 0 ? "opus" : i % 3 === 1 ? "sonnet" : "haiku";
			models.push(makeModel("anthropic", `claude-${tierTag}-${i}`));
		}
		const unauthed = makeModel("openai", "gpt-5-no-auth");

		const registry = {
			getAvailable: () => models,
			find: (p: string, id: string) => [...models, unauthed].find((m) => m.provider === p && m.id === id),
			hasConfiguredAuth: (m: Model<Api>) => m.id !== "gpt-5-no-auth",
		};

		const cfg = createDefaultConfig();
		const tracker = new ModelHealthTracker();
		const pool = buildCandidatePool({
			modelRegistry: registry,
			config: cfg,
			healthTracker: tracker,
		});

		assert.equal(pool.discoveredFromRegistry, true);
		assert.equal(pool.allResolved.some((c) => c.key === "router/fusion"), false);
		assert.equal(pool.allResolved.some((c) => c.key === "openai/gpt-5-no-auth"), false);
		assert.equal(pool.allResolved.length, 16);
		assert.equal(pool.forDecision.length, 16);
	});

	it("候选池为空且关闭自动发现时不使用任何模型，开启时自动发现全部模型", () => {
		const models = [makeModel("anthropic", "claude-opus-4-5"), makeModel("openai", "gpt-5")];
		const registry = {
			getAvailable: () => models,
			find: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id),
			hasConfiguredAuth: () => true,
		};

		const manual = createDefaultConfig();
		manual.models = [];
		manual.autoDiscover = false;
		const emptyPool = buildCandidatePool({ modelRegistry: registry, config: manual, healthTracker: new ModelHealthTracker() });
		assert.equal(emptyPool.discoveredFromRegistry, false);
		assert.equal(emptyPool.allResolved.length, 0);

		const auto = createDefaultConfig();
		const autoPool = buildCandidatePool({ modelRegistry: registry, config: auto, healthTracker: new ModelHealthTracker() });
		assert.equal(autoPool.discoveredFromRegistry, true);
		assert.equal(autoPool.allResolved.length, 2);
	});

	it("已用 Token 超过上限时排除小窗口模型，全部超限时触发防死锁兜底", () => {
		const small = makeModel("provider-a", "small-32k", { contextWindow: 32_000, maxTokens: 4_096 });
		const large = makeModel("provider-b", "large-200k", { contextWindow: 200_000, maxTokens: 16_384 });
		const registry = {
			getAvailable: () => [small, large],
			find: (p: string, id: string) => [small, large].find((m) => m.provider === p && m.id === id),
			hasConfiguredAuth: () => true,
		};

		const cfg = createDefaultConfig();
		cfg.models = [
			{ provider: "provider-a", id: "small-32k", enabled: true, priority: 90, costTier: "budget", specialty: "fast" },
			{ provider: "provider-b", id: "large-200k", enabled: true, priority: 70, costTier: "balanced", specialty: "long" },
		];
		const tracker = new ModelHealthTracker();

		// 30_000 + 4_096 + 2_048 > 32_000 -> small 被排除
		const pool1 = buildCandidatePool({
			modelRegistry: registry,
			config: cfg,
			healthTracker: tracker,
			usedTokens: 30_000,
		});
		assert.deepEqual(pool1.excludedByContext, ["provider-a/small-32k"]);
		assert.deepEqual(pool1.contextSafe.map((c) => c.key), ["provider-b/large-200k"]);

		// 全部超限时保留全量健康列表交给 Compaction
		const pool2 = buildCandidatePool({
			modelRegistry: registry,
			config: cfg,
			healthTracker: tracker,
			usedTokens: 250_000,
		});
		assert.equal(pool2.contextSafe.length, 2);

		// 大输出上限模型（如 512K / maxTokens 65535）在 421K（~82%）时仍保留在安全池中
		const largeGemini = makeModel("provider-c", "gemini-512k", { contextWindow: 512_000, maxTokens: 65_535 });
		const ultraGemini = makeModel("provider-d", "gemini-1m", { contextWindow: 1_000_000, maxTokens: 65_535 });
		const pool3 = buildCandidatePool({
			modelRegistry: {
				getAvailable: () => [largeGemini, ultraGemini],
				find: (p: string, id: string) => [largeGemini, ultraGemini].find((m) => m.provider === p && m.id === id),
				hasConfiguredAuth: () => true,
			},
			config: {
				...createDefaultConfig(),
				models: [
					{ provider: "provider-c", id: "gemini-512k", enabled: true, priority: 80, costTier: "balanced", specialty: "coding" },
					{ provider: "provider-d", id: "gemini-1m", enabled: true, priority: 90, costTier: "premium", specialty: "deep" },
				],
			},
			healthTracker: tracker,
			usedTokens: 421_000,
		});
		assert.deepEqual(pool3.excludedByContext, []);
	});

	it("能够从历史 assistant usage 估算当前上下文 Token", () => {
		const tokens = estimateUsedTokensFromMessages([
			{ role: "user", content: "hello", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5",
				usage: {
					input: 1000,
					output: 200,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 1200,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
		]);
		assert.equal(tokens, 1200);
	});

	it("能够跳过 Compaction 摘要之前的旧 assistant usage 并在无压缩后 usage 时回退字符估算", () => {
		const compactedMessages = [
			{
				role: "user" as const,
				content: [
					{
						type: "text" as const,
						text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\n已完成初步排查\n</summary>",
					},
				],
				timestamp: 2000,
			},
			{
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "最近保留回复" }],
				api: "openai-responses" as const,
				provider: "provider-a",
				model: "model-512k",
				usage: {
					input: 490_000,
					output: 6_000,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 496_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse" as const,
				timestamp: 1500,
			},
		];
		const estimated = estimateUsedTokensFromMessages(compactedMessages);
		assert.ok(estimated < 1000);

		const withPostCompactionUsage = [
			...compactedMessages,
			{
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "压缩后新回复" }],
				api: "openai-responses" as const,
				provider: "provider-a",
				model: "model-512k",
				usage: {
					input: 21_000,
					output: 500,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 21_500,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop" as const,
				timestamp: 2500,
			},
		];
		assert.equal(estimateUsedTokensFromMessages(withPostCompactionUsage), 21_500);

		// 显式开启 ignoreAssistantUsage 且含 toolCall 块时，跳过全部 assistant.usage 并计入 toolCall 字符
		const withToolCall = [
			...withPostCompactionUsage,
			{
				role: "assistant" as const,
				content: [{ type: "toolCall" as const, id: "t1", name: "run_diagnostics", arguments: { payload: "x".repeat(400) } }],
				api: "openai-responses" as const,
				provider: "provider-a",
				model: "model-512k",
				usage: {
					input: 50_000,
					output: 1_000,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 51_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse" as const,
				timestamp: 3000,
			},
		];
		const ignored = estimateUsedTokensFromMessages(withToolCall, { ignoreAssistantUsage: true });
		assert.ok(ignored >= 100 && ignored < 500);
	});
});
