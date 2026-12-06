import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ClassifierApi, ClassifierContext, ClassifierModel, ClassifierResult } from "@earendil-works/pi-ai";
import { CUSTOM_CLASSIFIER_IMPLEMENTATIONS } from "../src/classifier-transport.ts";

function makeModel(api: ClassifierApi, id = "custom-model"): ClassifierModel<ClassifierApi> {
	return {
		type: "classifier",
		id,
		name: id,
		api,
		provider: "fusion-classifier",
		baseUrl: "https://classifier.example.com/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 64_000,
	};
}

const CONTEXT: ClassifierContext = {
	state: { currentRequest: "实现 LRU 缓存" },
	questions: {
		model: {
			type: "choice",
			instructions: "pick model",
			criteria: { "openai/gpt-4o-mini": "fast", "anthropic/claude-opus-4-5": "strong" },
		},
		effort: { type: "score", instructions: "how hard", criteria: ["trivial", "normal", "hard"] },
		urgent: { type: "bool", instructions: "is it urgent?", criteria: { true: "needs reply now", false: "can wait" } },
	},
};

interface CapturedRequest {
	url: string;
	authorization: string | null;
	body: Record<string, unknown>;
}

function stubFetch(responseBody: unknown, status = 200): { fetch: typeof fetch; requests: CapturedRequest[] } {
	const requests: CapturedRequest[] = [];
	const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		requests.push({
			url: String(input),
			authorization: new Headers(init?.headers).get("authorization"),
			body: JSON.parse(String(init?.body)) as Record<string, unknown>,
		});
		return new Response(JSON.stringify(responseBody), {
			status,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
	return { fetch: fetchImpl, requests };
}

function classifyWith(
	api: ClassifierApi,
	responseBody: unknown,
	options?: { status?: number; apiKey?: string; signal?: AbortSignal },
): Promise<ClassifierResult> {
	const implementation = CUSTOM_CLASSIFIER_IMPLEMENTATIONS[api];
	assert.ok(implementation, `缺少 ${api} 的实现`);
	const { fetch } = stubFetch(responseBody, options?.status ?? 200);
	return implementation.classify(makeModel(api), CONTEXT, {
		apiKey: options?.apiKey ?? "secret",
		fetch,
		signal: options?.signal,
	});
}

describe("自定义决策端点协议实现", () => {
	it("System One 原生协议：请求 {baseUrl}/systemone，bool 写作 noul，并解析三类答案", async () => {
		const implementation = CUSTOM_CLASSIFIER_IMPLEMENTATIONS["typesafe-system-one"];
		assert.ok(implementation);
		const { fetch, requests } = stubFetch({
			answers: {
				model: { type: "choice", choice: "openai/gpt-4o-mini", probabilities: { "openai/gpt-4o-mini": 0.8, "anthropic/claude-opus-4-5": 0.2 }, confidence: 0.8 },
				effort: { type: "score", score: 1, confidence: 0.7 },
				urgent: { type: "noul", noul: 0.1 },
			},
			usage: { input_tokens: 120, output_tokens: 0 },
		});

		const result = await implementation.classify(makeModel("typesafe-system-one", "subq-snap-latest"), CONTEXT, {
			apiKey: "secret",
			fetch,
		});

		assert.equal(result.stopReason, "stop");
		assert.deepEqual(result.answers.model, {
			type: "choice",
			choice: "openai/gpt-4o-mini",
			probabilities: { "openai/gpt-4o-mini": 0.8, "anthropic/claude-opus-4-5": 0.2 },
			confidence: 0.8,
		});
		assert.deepEqual(result.answers.effort, { type: "score", score: 1, confidence: 0.7 });
		assert.deepEqual(result.answers.urgent, { type: "bool", probability: 0.1 });
		assert.equal(result.usage?.totalTokens, 120);

		assert.equal(requests[0]?.url, "https://classifier.example.com/v1/systemone");
		assert.equal(requests[0]?.authorization, "Bearer secret");
		assert.equal(requests[0]?.body.model, "subq-snap-latest");
		assert.deepEqual(requests[0]?.body.state, { currentRequest: "实现 LRU 缓存" });
		const questions = requests[0]?.body.questions as Record<string, { type: string }>;
		assert.equal(questions.model?.type, "choice");
		assert.equal(questions.effort?.type, "score");
		assert.equal(questions.urgent?.type, "noul");
	});

	it("Workers AI 协议：请求 {baseUrl}/run，解析运行记录包裹的答案", async () => {
		const implementation = CUSTOM_CLASSIFIER_IMPLEMENTATIONS["cloudflare-workers-ai-system-one"];
		assert.ok(implementation);
		const answers = {
			model: { type: "choice", choice: "anthropic/claude-opus-4-5", probabilities: { "anthropic/claude-opus-4-5": 1 }, confidence: 0.99 },
			effort: { type: "score", score: 2, confidence: 0.9 },
			urgent: { type: "noul", noul: 0.9 },
		};
		const { fetch, requests } = stubFetch({ success: true, result: { state: "Completed", result: { answers } } });

		const result = await implementation.classify(makeModel("cloudflare-workers-ai-system-one"), CONTEXT, {
			apiKey: "secret",
			fetch,
		});

		assert.equal(result.stopReason, "stop");
		assert.deepEqual(result.answers.model, {
			type: "choice",
			choice: "anthropic/claude-opus-4-5",
			probabilities: { "anthropic/claude-opus-4-5": 1 },
			confidence: 0.99,
		});
		assert.deepEqual(result.answers.urgent, { type: "bool", probability: 0.9 });
		assert.equal(requests[0]?.url, "https://classifier.example.com/v1/run");
		assert.equal(requests[0]?.body.model, "custom-model");
		const input = requests[0]?.body.input as { questions: Record<string, { type: string }> };
		assert.equal(input.questions.urgent?.type, "noul");

		// 失败包裹返回错误结果
		const failed = stubFetch({ success: false, errors: [{ message: "quota exceeded" }] });
		const failedResult = await implementation.classify(makeModel("cloudflare-workers-ai-system-one"), CONTEXT, {
			apiKey: "secret",
			fetch: failed.fetch,
		});
		assert.equal(failedResult.stopReason, "error");
		assert.match(failedResult.errorMessage ?? "", /quota exceeded/);
	});

	it("OpenAI Decisions 协议：请求 {baseUrl}/decisions，问题映射为 choices / levels / predicate", async () => {
		const implementation = CUSTOM_CLASSIFIER_IMPLEMENTATIONS["openai-decisions"];
		assert.ok(implementation);
		const { fetch, requests } = stubFetch({
			answers: [
				{ type: "choice", name: "model", choice: "openai/gpt-4o-mini", probabilities: [{ value: "openai/gpt-4o-mini", probability: 0.7 }, { value: "anthropic/claude-opus-4-5", probability: 0.3 }], confidence: 0.7 },
				{ type: "score", name: "effort", score: 0, confidence: 0.6 },
				{ type: "predicate", name: "urgent", probability: 0.2 },
			],
		});

		const result = await implementation.classify(makeModel("openai-decisions"), CONTEXT, { apiKey: "secret", fetch });

		assert.equal(result.stopReason, "stop");
		assert.deepEqual(result.answers.model, {
			type: "choice",
			choice: "openai/gpt-4o-mini",
			probabilities: { "openai/gpt-4o-mini": 0.7, "anthropic/claude-opus-4-5": 0.3 },
			confidence: 0.7,
		});
		assert.deepEqual(result.answers.effort, { type: "score", score: 0, confidence: 0.6 });
		assert.deepEqual(result.answers.urgent, { type: "bool", probability: 0.2 });

		assert.equal(requests[0]?.url, "https://classifier.example.com/v1/decisions");
		assert.equal(requests[0]?.body.input, JSON.stringify({ currentRequest: "实现 LRU 缓存" }));
		const questions = requests[0]?.body.questions as Array<Record<string, unknown>>;
		assert.deepEqual(questions[0], {
			type: "choice",
			name: "model",
			instructions: "pick model",
			choices: [
				{ value: "openai/gpt-4o-mini", description: "fast" },
				{ value: "anthropic/claude-opus-4-5", description: "strong" },
			],
		});
		assert.deepEqual(questions[1], {
			type: "score",
			name: "effort",
			instructions: "how hard",
			levels: [{ label: "trivial" }, { label: "normal" }, { label: "hard" }],
		});
		assert.equal(questions[2]?.type, "predicate");
		assert.match(String(questions[2]?.instructions), /True means: needs reply now/);

		// 拒答按错误处理
		const refused = await classifyWith("openai-decisions", { answers: [{ type: "refusal", name: "model" }] });
		assert.equal(refused.stopReason, "error");
		assert.match(refused.errorMessage ?? "", /refused to answer model/);
	});

	it("失败场景返回错误结果且不抛异常：非 2xx、缺少密钥、请求被取消、答案缺失", async () => {
		const unauthorized = await classifyWith("typesafe-system-one", { error: "nope" }, { status: 401 });
		assert.equal(unauthorized.stopReason, "error");
		assert.match(unauthorized.errorMessage ?? "", /System One API returned 401/);
		assert.deepEqual(unauthorized.answers, {});

		const noKey = CUSTOM_CLASSIFIER_IMPLEMENTATIONS["typesafe-system-one"];
		assert.ok(noKey);
		const missingKey = await noKey.classify(makeModel("typesafe-system-one"), CONTEXT, { fetch: stubFetch({}).fetch });
		assert.equal(missingKey.stopReason, "error");
		assert.match(missingKey.errorMessage ?? "", /No API key for provider: fusion-classifier/);

		const controller = new AbortController();
		controller.abort();
		const aborted = await classifyWith("typesafe-system-one", {}, { signal: controller.signal });
		assert.equal(aborted.stopReason, "aborted");

		const missingAnswer = await classifyWith("typesafe-system-one", { answers: { model: { type: "choice", choice: "openai/gpt-4o-mini", probabilities: {}, confidence: 1 } } });
		assert.equal(missingAnswer.stopReason, "error");
		assert.match(missingAnswer.errorMessage ?? "", /did not return an answer for effort/);
	});
});
