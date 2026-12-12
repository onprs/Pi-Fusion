import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyModelFailure, ModelHealthTracker } from "../src/health.ts";
import type { HealthConfig } from "../src/types.ts";

const POLICY: HealthConfig = {
	enabled: true,
	autoFailover: true,
	cooldownSeconds: 90,
	maxCooldownSeconds: 900,
};

describe("health 模型健康管理", () => {
	it("能够准确分类故障且排除用户取消与上下文溢出", () => {
		assert.equal(classifyModelFailure("error", "429 Too Many Requests").category, "rate_limit");
		assert.equal(classifyModelFailure("error", "503 Service Unavailable").category, "unavailable");
		assert.equal(classifyModelFailure("error", "Request timed out ETIMEDOUT").category, "timeout");
		assert.equal(classifyModelFailure("error", "401 Invalid API Key").category, "auth");

		const aborted = classifyModelFailure("aborted", "Request was aborted");
		assert.equal(aborted.category, "aborted");
		assert.equal(aborted.shouldCooldown, false);

		const overflow = classifyModelFailure("error", "context_length_exceeded: too many tokens");
		assert.equal(overflow.category, "context_overflow");
		assert.equal(overflow.shouldCooldown, false);
	});

	it("未知错误仅在 Pi 判定为可重试的上游故障时冷却", () => {
		const transient = classifyModelFailure("error", "Provider returned error");
		assert.equal(transient.category, "unknown");
		assert.equal(transient.shouldCooldown, true);
		assert.equal(transient.shouldFailover, true);

		const deterministic = classifyModelFailure("error", "Invalid tool schema: missing required property");
		assert.equal(deterministic.category, "unknown");
		assert.equal(deterministic.shouldCooldown, false);
		assert.equal(deterministic.shouldFailover, false);

		const tracker = new ModelHealthTracker();
		const result = tracker.reportFailure("openai/gpt-5", "error", "Invalid tool schema", POLICY);
		assert.equal(result.recorded, false);
		assert.equal(tracker.isAvailable("openai/gpt-5", POLICY), true);
	});

	it("支持 1500ms 防抖去重与指数退避冷却", () => {
		let now = 1_000_000;
		const tracker = new ModelHealthTracker(() => now);
		const key = "openai/gpt-5";

		// 第 1 次 429 触发 90s 冷却
		const r1 = tracker.reportFailure(key, "error", "429 rate limit", POLICY);
		assert.equal(r1.recorded, true);
		assert.equal(tracker.isAvailable(key, POLICY), false);
		assert.equal(tracker.getSnapshot(key, POLICY).remainingCooldownMs, 90_000);

		// 500ms 内重复上报同类型错误应被去重
		now += 500;
		const rDup = tracker.reportFailure(key, "error", "429 rate limit", POLICY);
		assert.equal(rDup.recorded, false);
		assert.equal(tracker.getSnapshot(key, POLICY).consecutiveFailures, 1);

		// 冷却过期后再次失败应指数退避为 180s
		now += 95_000;
		assert.equal(tracker.getSnapshot(key, POLICY).status, "ready_to_retry");
		const r2 = tracker.reportFailure(key, "error", "429 rate limit", POLICY);
		assert.equal(r2.recorded, true);
		assert.equal(tracker.getSnapshot(key, POLICY).consecutiveFailures, 2);
		assert.equal(tracker.getSnapshot(key, POLICY).remainingCooldownMs, 180_000);

		// auth 错误直接采用上限冷却 900s
		now += 200_000;
		const rAuth = tracker.reportFailure("anthropic/claude", "error", "401 unauthorized", POLICY);
		assert.equal(rAuth.recorded, true);
		assert.equal(tracker.getSnapshot("anthropic/claude", POLICY).remainingCooldownMs, 900_000);

		// 成功响应立即解除冷却并清零计数
		tracker.reportSuccess(key);
		assert.equal(tracker.getSnapshot(key, POLICY).status, "healthy");
		assert.equal(tracker.getSnapshot(key, POLICY).consecutiveFailures, 0);
	});

	it("能够区分单模型故障与 Provider 级配额/认证故障并正确归类", () => {
		const monthlyAllowance = classifyModelFailure(
			"error",
			"429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 12d 4h. Learn more: https://ai.dev/connect",
		);
		assert.equal(monthlyAllowance.category, "quota");
		assert.equal(monthlyAllowance.scope, "provider");
		assert.equal(monthlyAllowance.shouldCooldown, true);
		assert.equal(monthlyAllowance.shouldFailover, true);

		const insufficientQuotaWithNormalizer = classifyModelFailure(
			"error",
			"429 insufficient_quota: You exceeded your current quota, please check your plan and billing details.\n\n[pi-retry-normalizer] transient server error; you can retry your request.",
		);
		assert.equal(insufficientQuotaWithNormalizer.category, "quota");
		assert.equal(insufficientQuotaWithNormalizer.scope, "provider");

		const forbidden = classifyModelFailure("error", "403 Forbidden");
		assert.equal(forbidden.category, "auth");
		assert.equal(forbidden.scope, "provider");

		const ineligiblePlan = classifyModelFailure(
			"error",
			"403 Your Google account does not have an eligible Google AI Ultra plan. Upgrade at https://ai.dev/ultra",
		);
		assert.equal(ineligiblePlan.category, "auth");
		assert.equal(ineligiblePlan.scope, "provider");

		const notOnPlan = classifyModelFailure(
			"error",
			"429 gemini-4-hydrogen is not available on the Google AI Ultra plan. Choose another model.",
		);
		assert.equal(notOnPlan.category, "missing");
		assert.equal(notOnPlan.scope, "model");

		const perUserQuotaUnsupported = classifyModelFailure(
			"error",
			"400 not supported for per-user quota",
		);
		assert.equal(perUserQuotaUnsupported.category, "missing");
		assert.equal(perUserQuotaUnsupported.scope, "model");

		const overflow = classifyModelFailure("error", "prompt is too long: 210000 tokens > 200000 maximum");
		assert.equal(overflow.category, "context_overflow");
		assert.equal(overflow.shouldFailover, false);

		const rpmQuota = classifyModelFailure(
			"error",
			"429 Quota exceeded for quota metric 'Generate Content API requests per minute' and limit 'RequestsPerMinute'",
		);
		assert.equal(rpmQuota.category, "rate_limit");
		assert.equal(rpmQuota.scope, "model");
		assert.equal(rpmQuota.shouldFailover, true);

		const exceededCurrentQuota = classifyModelFailure("error", "429 You exceeded your current quota.");
		assert.equal(exceededCurrentQuota.category, "quota");
		assert.equal(exceededCurrentQuota.scope, "provider");
	});

	it("Provider 级故障同时冷却同 Provider 下所有模型且支持按 Provider 或模型重置", () => {
		let now = 2_000_000;
		const tracker = new ModelHealthTracker(() => now);

		// 月度配额耗尽：冷却整个 google-ai-ultra Provider
		const res = tracker.reportFailure(
			"google-ai-ultra/gemini-4-hydrogen",
			"error",
			"429 Monthly Google AI Ultra allowance reached",
			POLICY,
		);
		assert.equal(res.recorded, true);
		assert.equal(tracker.isAvailable("google-ai-ultra/gemini-4-hydrogen", POLICY), false);
		assert.equal(tracker.isAvailable("google-ai-ultra/gemini-4-neon", POLICY), false);
		assert.equal(tracker.isAvailable("google-ai-ultra/gemini-3.5-flash-lite", POLICY), false);
		assert.equal(tracker.isProviderAvailable("google-ai-ultra", POLICY), false);
		assert.equal(tracker.isAvailable("anthropic/claude-sonnet-4-5", POLICY), true);

		const neonSnap = tracker.getSnapshot("google-ai-ultra/gemini-4-neon", POLICY);
		assert.equal(neonSnap.status, "cooldown");
		assert.equal(neonSnap.scope, "provider");
		assert.equal(neonSnap.remainingCooldownMs, 900_000);
		assert.match(neonSnap.lastSummary ?? "", /提供商冷却/);

		// 1500ms 防抖对 Provider 级同样生效
		now += 500;
		const dup = tracker.reportFailure(
			"google-ai-ultra/gemini-4-neon",
			"error",
			"429 Monthly Google AI Ultra allowance reached",
			POLICY,
		);
		assert.equal(dup.recorded, false);

		// 按 Provider 名称重置后同 Provider 全部恢复
		tracker.reset("google-ai-ultra");
		assert.equal(tracker.isAvailable("google-ai-ultra/gemini-4-hydrogen", POLICY), true);
		assert.equal(tracker.isAvailable("google-ai-ultra/gemini-4-neon", POLICY), true);

		// 单模型 429 仅冷却该模型，不影响同 Provider 其他模型
		tracker.reportFailure("openai/gpt-5", "error", "429 Too Many Requests", POLICY);
		assert.equal(tracker.isAvailable("openai/gpt-5", POLICY), false);
		assert.equal(tracker.isAvailable("openai/gpt-4o-mini", POLICY), true);

		// 401 冷却整个 Provider；任意模型成功响应后清除 Provider 级冷却
		tracker.reportFailure("anthropic/claude-opus-4-5", "error", "401 Unauthorized", POLICY);
		assert.equal(tracker.isAvailable("anthropic/claude-sonnet-4-5", POLICY), false);
		tracker.reportSuccess("anthropic/claude-sonnet-4-5");
		assert.equal(tracker.isAvailable("anthropic/claude-opus-4-5", POLICY), true);
	});
});
