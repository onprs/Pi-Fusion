import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Api, ClassifierApi, ClassifierContext, ClassifierModel, ClassifierResult, Model } from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
	buildClassifierContext,
	buildClassifierInputSummary,
	listSystemOneModels,
	probeClassifier,
	readPiClassifierEndpointHints,
	registerCustomClassifierEndpoint,
	resolveClassifierApiKeyEnv,
	resolveClassifierApiKeyReference,
	resolveClassifierApiKeyValue,
	resolveClassifierChain,
	resolveCustomClassifierTarget,
	runClassifierDecision,
} from "../src/classifier.ts";
import { resetClassifierEndpointCache } from "../src/classifier-transport.ts";
import { createDefaultConfig } from "../src/config.ts";
import type { ResolvedCandidate } from "../src/types.ts";

function makeClassifier(provider: string, id: string): ClassifierModel<ClassifierApi> {
	return {
		type: "classifier",
		id,
		name: id,
		api: "typesafe-system-one",
		provider,
		baseUrl: "https://api.example.com/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
	};
}

function makeCandidate(provider: string, id: string, priority: number): ResolvedCandidate {
	const model: Model<Api> = {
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
	return {
		key: `${provider}/${id}`,
		profile: {
			provider,
			id,
			enabled: true,
			priority,
			costTier: "balanced",
			specialty: `${id} specialty`,
		},
		model,
		contextWindow: 200_000,
		maxTokens: 16_384,
	};
}

describe("classifier 决策器封装", () => {
	it("构建紧凑摘要与任意数量候选模型的结构化提问", () => {
		const summary = buildClassifierInputSummary({
			messages: [
				{ role: "user", content: "old message", timestamp: 1 },
				{ role: "assistant", content: [{ type: "text", text: "old reply" }], api: "openai-responses", provider: "openai", model: "gpt-5", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 },
				{ role: "toolResult", toolCallId: "1", toolName: "bash", content: [{ type: "text", text: "command failed" }], isError: true, timestamp: 3 },
				{ role: "user", content: "请修复并发竞争问题", timestamp: 4 },
			],
			turnStepCount: 3,
			consecutiveToolErrors: 1,
			currentModelKey: "openai/gpt-5",
			currentThinkingLevel: "medium",
		});

		assert.equal(summary.currentRequest, "请修复并发竞争问题");
		assert.equal(summary.recentContext.length, 3);
		assert.equal(summary.recentContext[2]?.isError, true);

		// 支持 5 个任意候选模型，不局限为 3 档
		const candidates = [
			makeCandidate("a", "m1", 90),
			makeCandidate("a", "m2", 80),
			makeCandidate("b", "m3", 70),
			makeCandidate("b", "m4", 60),
			makeCandidate("c", "m5", 50),
		];
		const ctx = buildClassifierContext({
			summary,
			candidates,
			efforts: { low: "simple", medium: "normal", high: "complex" },
			preferences: "Prefer accuracy",
			includeSwitchBenefit: true,
		});

		const modelQ = ctx.questions.model;
		assert.equal(modelQ?.type, "choice");
		if (modelQ?.type === "choice") {
			assert.equal(Object.keys(modelQ.criteria).length, 5);
			assert.ok("c/m5" in modelQ.criteria);
		}
		assert.ok("switch_benefit" in ctx.questions);
	});

	it("按配置优先级、别名与内置序解析可用分类器链", async () => {
		const jev = makeClassifier("typesafe", "jev-latest");
		const clef = makeClassifier("cloudflare-workers-ai", "@cf/cloudflare/clef");
		const gpt6Luna = makeClassifier("openai", "gpt-6-luna");

		const registry = {
			getAvailableOfType: async () => [clef, jev, gpt6Luna] as const,
			findOfType: (_t: "classifier", p: string, id: string) =>
				[clef, jev, gpt6Luna].find((m) => m.provider === p && m.id === id),
		};

		const cfg = createDefaultConfig();
		// 测试旧版别名自动映射：azure-foundry/decision-1 -> openai/gpt-6-luna
		cfg.classifier.provider = "azure-foundry";
		cfg.classifier.model = "decision-1";
		const chain = await resolveClassifierChain(registry, cfg.classifier);
		assert.equal(chain[0]?.key, "openai/gpt-6-luna");
		assert.equal(chain[1]?.key, "typesafe/jev-latest");
		assert.equal(chain[2]?.key, "cloudflare-workers-ai/@cf/cloudflare/clef");
	});

	it("主分类器超时或异常时自动沿备用链降级且永不抛异常", async () => {
		const primary = makeClassifier("typesafe", "jev-latest");
		const backup = makeClassifier("cloudflare-workers-ai", "@cf/cloudflare/clef");

		const decision = await runClassifierDecision({
			modelRegistry: {
				classify: async (model, _context, options): Promise<ClassifierResult> => {
					if (model.id === "jev-latest") {
						return new Promise((resolve) => {
							options?.signal?.addEventListener("abort", () => {
								resolve({
									api: model.api,
									provider: model.provider,
									model: model.id,
									answers: {},
									stopReason: "aborted",
									timestamp: Date.now(),
								});
							});
						});
					}
					return {
						api: model.api,
						provider: model.provider,
						model: model.id,
						answers: {
							model: { type: "choice", choice: "anthropic/claude-sonnet-4-5", probabilities: { "anthropic/claude-sonnet-4-5": 0.88 }, confidence: 0.88 },
							effort: { type: "choice", choice: "high", probabilities: { high: 0.8 }, confidence: 0.8 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
				},
			},
			classifiers: [
				{ key: "typesafe/jev-latest", model: primary, source: "builtin" },
				{ key: "cloudflare-workers-ai/@cf/cloudflare/clef", model: backup, source: "builtin" },
			],
			context: {
				state: {},
				questions: {
					model: {
						type: "choice",
						instructions: "pick model",
						criteria: {
							"anthropic/claude-sonnet-4-5": "sonnet",
							"anthropic/claude-opus-4-5": "opus",
						},
					},
					effort: {
						type: "choice",
						instructions: "pick effort",
						criteria: { low: "low", medium: "medium", high: "high" },
					},
				},
			} as ClassifierContext,
			timeoutMs: 30,
		});

		assert.ok(decision);
		assert.equal(decision.classifierModelKey, "cloudflare-workers-ai/@cf/cloudflare/clef");
		assert.equal(decision.selectedModelKey, "anthropic/claude-sonnet-4-5");
		assert.equal(decision.effortLabel, "high");
	});

	it("分类器返回未声明的选项或越界置信度时自动拒绝并尝试备用链", async () => {
		const primary = makeClassifier("typesafe", "jev-latest");
		const backup = makeClassifier("cloudflare-workers-ai", "@cf/cloudflare/clef");

		const decision = await runClassifierDecision({
			modelRegistry: {
				classify: async (model): Promise<ClassifierResult> => {
					if (model.id === "jev-latest") {
						return {
							api: model.api,
							provider: model.provider,
							model: model.id,
							answers: {
								model: {
									type: "choice",
									choice: "unknown/hallucinated-model",
									probabilities: { "unknown/hallucinated-model": 0.9 },
									confidence: 0.9,
								},
							},
							stopReason: "stop",
							timestamp: Date.now(),
						};
					}
					return {
						api: model.api,
						provider: model.provider,
						model: model.id,
						answers: {
							model: {
								type: "choice",
								choice: "anthropic/claude-sonnet-4-5",
								probabilities: { "anthropic/claude-sonnet-4-5": 0.91 },
								confidence: 0.91,
							},
							effort: {
								type: "choice",
								choice: "medium",
								probabilities: { medium: 0.85 },
								confidence: 0.85,
							},
						},
						stopReason: "stop",
						timestamp: Date.now(),
					};
				},
			},
			classifiers: [
				{ key: "typesafe/jev-latest", model: primary, source: "builtin" },
				{ key: "cloudflare-workers-ai/@cf/cloudflare/clef", model: backup, source: "builtin" },
			],
			context: {
				state: {},
				questions: {
					model: {
						type: "choice",
						instructions: "pick model",
						criteria: { "anthropic/claude-sonnet-4-5": "sonnet" },
					},
					effort: {
						type: "choice",
						instructions: "pick effort",
						criteria: { medium: "medium" },
					},
				},
			} as ClassifierContext,
			timeoutMs: 100,
		});

		assert.ok(decision);
		assert.equal(decision.classifierModelKey, "cloudflare-workers-ai/@cf/cloudflare/clef");
		assert.equal(decision.selectedModelKey, "anthropic/claude-sonnet-4-5");
	});

	it("只读解析 pi-classifier 配置提示不触碰外部目录", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-fusion-hint-"));
		try {
			mkdirSync(root, { recursive: true });
			writeFileSync(
				join(root, "settings.json"),
				JSON.stringify({
					classifier: {
						baseUrl: "https://classifier.example.com/v1/",
						model: "jev/jev-latest",
					},
				}),
				"utf8",
			);
			const hints = readPiClassifierEndpointHints(root);
			assert.equal(hints.baseUrl, "https://classifier.example.com/v1");
			assert.equal(hints.model, "jev/jev-latest");

			// 导入端点使用 pi-classifier 的模型，并在分类器链中优先于内置分类器
			const cfg = createDefaultConfig();
			cfg.classifier.customEndpoint = { importFromPiClassifier: true };
			const target = resolveCustomClassifierTarget(cfg.classifier, root);
			assert.deepEqual(target, {
				providerId: "fusion-classifier",
				modelId: "jev/jev-latest",
				baseUrl: "https://classifier.example.com/v1",
				api: "typesafe-system-one",
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("自定义端点在分类器链中优先，并按配置与环境变量解析密钥引用", async () => {
		const jev = makeClassifier("typesafe", "jev-latest");
		const custom = makeClassifier("fusion-classifier", "jev-custom");
		const registry = {
			getAvailableOfType: async () => [jev, custom] as const,
			findOfType: (_t: "classifier", p: string, id: string) =>
				[jev, custom].find((m) => m.provider === p && m.id === id),
		};
		const cfg = createDefaultConfig();
		cfg.classifier.model = "jev-custom";
		cfg.classifier.customEndpoint = { baseUrl: "https://classifier.example.com/v1/" };

		const autoChain = await resolveClassifierChain(registry, cfg.classifier);
		assert.equal(autoChain[0]?.key, "fusion-classifier/jev-custom");
		assert.equal(autoChain[0]?.source, "custom");

		cfg.classifier.provider = "custom";
		const customChain = await resolveClassifierChain(registry, cfg.classifier);
		assert.equal(customChain[0]?.key, "fusion-classifier/jev-custom");

		assert.equal(resolveClassifierApiKeyReference({ apiKeyEnv: "$MY_KEY" }, {}), "$MY_KEY");
		assert.equal(resolveClassifierApiKeyReference({}, { TYPESAFE_API_KEY: "x" }), "$TYPESAFE_API_KEY");
		assert.equal(
			resolveClassifierApiKeyReference({}, { CLASSIFIER_API_KEY: "a", TYPESAFE_API_KEY: "b" }),
			"$CLASSIFIER_API_KEY",
		);
		assert.equal(resolveClassifierApiKeyReference({}, {}), "$CLASSIFIER_API_KEY");
	});

	it("解析密钥环境变量名及其设置状态", () => {
		assert.deepEqual(resolveClassifierApiKeyEnv({ apiKeyEnv: "$MY_KEY" }, { MY_KEY: "x" }), { name: "MY_KEY", isSet: true });
		assert.deepEqual(resolveClassifierApiKeyEnv({ apiKeyEnv: "MY_KEY" }, {}), { name: "MY_KEY", isSet: false });
		assert.deepEqual(resolveClassifierApiKeyEnv({}, { TYPESAFE_API_KEY: "x" }), { name: "TYPESAFE_API_KEY", isSet: true });
		assert.deepEqual(resolveClassifierApiKeyEnv({}, {}), { name: "CLASSIFIER_API_KEY", isSet: false });
	});

	it("自定义端点注册提供各协议的分类器实现，Pi 运行时才能调用 classify", async () => {
		const cfg = createDefaultConfig();
		cfg.classifier.model = "subq-snap-latest";
		cfg.classifier.customEndpoint = {
			baseUrl: "https://classifier.example.com/v1",
			api: "typesafe-system-one",
			apiKeyEnv: "MY_KEY",
		};

		let registered: ProviderConfig | undefined;
		const result = registerCustomClassifierEndpoint(
			{
				registerProvider: ((_providerId: string, config: ProviderConfig) => {
					registered = config;
				}) as never,
			},
			cfg,
		);
		assert.deepEqual(result, { providerId: "fusion-classifier", modelId: "subq-snap-latest" });
		assert.ok(registered);

		// Pi 运行时仅在注册配置提供 classifiers 时才为自定义提供商启用 classify
		for (const api of ["typesafe-system-one", "cloudflare-workers-ai-system-one", "openai-decisions"]) {
			assert.equal(typeof registered.classifiers?.[api]?.classify, "function");
		}
		const modelConfig = registered.models?.[0];
		assert.equal(modelConfig?.type, "classifier");
		assert.equal(modelConfig?.api, "typesafe-system-one");
		// Pi 运行时按提供商配置补全 provider 与 baseUrl 后再调用实现
		const model = {
			...modelConfig,
			provider: "fusion-classifier",
			baseUrl: registered.baseUrl,
		} as unknown as ClassifierModel<ClassifierApi>;

		// 用真实 pi-ai 实现与桩 fetch 验证请求地址、鉴权头与响应解析
		const requests: Array<{ url: string; auth?: string; body: Record<string, unknown> }> = [];
		const answer = await registered.classifiers!["typesafe-system-one"]!.classify(
			model,
			{
				state: { probe: "ping" },
				questions: { probe: { type: "bool", instructions: "check", criteria: { true: "yes", false: "no" } } },
			},
			{
				apiKey: "secret",
				fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
					requests.push({
						url: String(input),
						auth: new Headers(init?.headers).get("authorization") ?? undefined,
						body: JSON.parse(String(init?.body)) as Record<string, unknown>,
					});
					return new Response(
						JSON.stringify({ answers: { probe: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 1, output_tokens: 0 } }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}) as typeof fetch,
			},
		);
		assert.equal(answer.errorMessage, undefined);
		assert.equal(answer.stopReason, "stop");
		assert.deepEqual(answer.answers.probe, { type: "bool", probability: 0.9 });
		assert.equal(requests[0]?.url, "https://classifier.example.com/v1/systemone");
		assert.equal(requests[0]?.auth, "Bearer secret");
		assert.equal(requests[0]?.body.model, "subq-snap-latest");
	});

	it("自定义端点注册优先使用直接保存的密钥", () => {
		const cfg = createDefaultConfig();
		cfg.classifier.model = "subq-snap-latest";
		cfg.classifier.customEndpoint = {
			baseUrl: "https://classifier.example.com/v1",
			apiKeyEnv: "MY_KEY",
			apiKey: "sk-test-direct-key",
		};

		let registered: ProviderConfig | undefined;
		registerCustomClassifierEndpoint(
			{
				registerProvider: ((_providerId: string, config: ProviderConfig) => {
					registered = config;
				}) as never,
			},
			cfg,
		);
		assert.equal(registered?.apiKey, "sk-test-direct-key");

		// 未保存密钥时回退到环境变量引用
		cfg.classifier.customEndpoint = { baseUrl: "https://classifier.example.com/v1", apiKeyEnv: "MY_KEY" };
		registerCustomClassifierEndpoint(
			{
				registerProvider: ((_providerId: string, config: ProviderConfig) => {
					registered = config;
				}) as never,
			},
			cfg,
		);
		assert.equal(registered?.apiKey, "$MY_KEY");

		assert.equal(resolveClassifierApiKeyValue({ apiKey: "sk-test-direct-key", apiKeyEnv: "MY_KEY" }, { MY_KEY: "env" }), "sk-test-direct-key");
		assert.equal(resolveClassifierApiKeyValue({ apiKeyEnv: "MY_KEY" }, { MY_KEY: "env" }), "env");
		assert.equal(resolveClassifierApiKeyValue({}, {}), undefined);
	});

	it("从 System One 端点读取模型列表，异常时回退为空列表", async () => {
		resetClassifierEndpointCache();
		const requested: string[] = [];
		const ids = await listSystemOneModels({
			baseUrl: "https://classifier.example.com/v1/",
			apiKey: "secret",
			fetchImpl: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				requested.push(String(input));
				assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer secret");
				return new Response(
					JSON.stringify({ data: [{ id: "jev/jev-latest" }, { id: "jev/jev-1.14" }, { id: "jev/jev-1.14" }, { id: 1 }] }),
					{ status: 200 },
				);
			}) as typeof fetch,
		});
		assert.deepEqual(ids, ["jev/jev-latest", "jev/jev-1.14"]);
		assert.deepEqual(requested, ["https://classifier.example.com/v1/systemone/models"]);

		// 404、网络异常、响应格式不符与空地址均返回空列表，调用方回退到手动输入
		assert.deepEqual(
			await listSystemOneModels({ baseUrl: "https://x.example/v1", fetchImpl: async () => new Response("", { status: 404 }) }),
			[],
		);
		assert.deepEqual(
			await listSystemOneModels({
				baseUrl: "https://x.example/v1",
				fetchImpl: async () => {
					throw new Error("network");
				},
			}),
			[],
		);
		assert.deepEqual(
			await listSystemOneModels({
				baseUrl: "https://x.example/v1",
				fetchImpl: async () => new Response(JSON.stringify({ models: [] }), { status: 200 }),
			}),
			[],
		);
		assert.deepEqual(await listSystemOneModels({ baseUrl: "  " }), []);
	});

	it("填写完整端点地址或非约定路径时自动匹配模型列表地址", async () => {
		resetClassifierEndpointCache();
		const requested: string[] = [];
		const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
			const url = String(input);
			requested.push(url);
			if (url === "https://classifier.example.com/v1/systemone/models" || url === "https://gw.example.com/decision/models") {
				return new Response(JSON.stringify({ data: [{ id: "jev/jev-latest" }] }), { status: 200 });
			}
			return new Response("", { status: 404 });
		}) as typeof fetch;

		assert.deepEqual(
			await listSystemOneModels({ baseUrl: "https://classifier.example.com/v1/systemone", fetchImpl }),
			["jev/jev-latest"],
		);
		assert.deepEqual(requested, [
			"https://classifier.example.com/v1/systemone/systemone/models",
			"https://classifier.example.com/v1/systemone/models",
		]);

		// 根地址缓存按填写地址隔离，另一个端点从自己的候选开始
		requested.length = 0;
		assert.deepEqual(
			await listSystemOneModels({ baseUrl: "https://gw.example.com/decision", fetchImpl }),
			["jev/jev-latest"],
		);
		assert.deepEqual(requested, [
			"https://gw.example.com/decision/systemone/models",
			"https://gw.example.com/systemone/models",
			"https://gw.example.com/decision/models",
		]);
	});

	it("决策模型连通性探测返回可用状态或失败原因且不抛异常", async () => {
		const model = makeClassifier("typesafe", "jev-latest");
		const classifier = { key: "typesafe/jev-latest", model, source: "builtin" as const };
		const baseResult = { api: model.api, provider: model.provider, model: model.id, answers: {}, timestamp: Date.now() };

		const ok = await probeClassifier({
			modelRegistry: { classify: async () => ({ ...baseResult, stopReason: "stop" }) },
			classifier,
			timeoutMs: 100,
		});
		assert.equal(ok.ok, true);

		const failed = await probeClassifier({
			modelRegistry: {
				classify: async () => ({ ...baseResult, stopReason: "error", errorMessage: "401 unauthorized" }),
			},
			classifier,
			timeoutMs: 100,
		});
		assert.equal(failed.ok, false);
		assert.equal(failed.message, "401 unauthorized");

		const aborted = await probeClassifier({
			modelRegistry: { classify: async () => ({ ...baseResult, stopReason: "aborted" }) },
			classifier,
			timeoutMs: 100,
		});
		assert.equal(aborted.ok, false);
		assert.equal(aborted.message, "请求超时");

		const thrown = await probeClassifier({
			modelRegistry: {
				classify: async () => {
					throw new Error("boom");
				},
			},
			classifier,
			timeoutMs: 100,
		});
		assert.equal(thrown.ok, false);
		assert.equal(thrown.message, "boom");
	});
});
