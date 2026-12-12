import { type AssistantMessage, isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { parseModelKey } from "./config.ts";
import { FAILURE_PATTERNS, HEALTH_DEBOUNCE_MS } from "./constants.ts";
import type { FailureCategory, FailureScope, HealthConfig, ModelHealthSnapshot } from "./types.ts";

interface ModelHealthRecord {
	consecutiveFailures: number;
	lastFailureAt: number;
	cooldownUntil: number;
	lastCategory?: FailureCategory;
	lastSummary?: string;
}

interface ProviderHealthRecord extends ModelHealthRecord {
	sourceKey: string;
}

export interface FailureClassification {
	category: FailureCategory;
	scope: FailureScope;
	shouldCooldown: boolean;
	shouldFailover: boolean;
	summary: string;
}

const RETRY_NORMALIZER_HINT_PATTERN = /\s*\[pi-retry-normalizer\][^\n]*$/gim;
const PER_MINUTE_OR_SECOND_LIMIT_PATTERN =
	/\b(?:per[-_\s]?(?:minute|second|sec|min)|requests per minute|tokens per minute|rpm|tpm)\b/i;
const PERSISTENT_QUOTA_SIGNAL_PATTERN =
	/\b(?:monthly|weekly|daily|today'?s|allowance|billing|balance|insufficient[_\s-]?quota|out of budget)\b|GoUsageLimitError|FreeUsageLimitError|Google AI Ultra/i;

function stripNormalizerAnnotations(raw: string): string {
	return raw.replace(RETRY_NORMALIZER_HINT_PATTERN, "").trim();
}

/** 对错误消息进行安全脱敏与归类（区分单模型故障与 Provider 级共享配额/认证故障） */
export function classifyModelFailure(
	stopReason?: string,
	errorMessage?: string,
): FailureClassification {
	const raw = (errorMessage ?? "").trim();
	const cleaned = stripNormalizerAnnotations(raw);
	const normalizedReason = (stopReason ?? "").trim().toLowerCase();

	if (normalizedReason === "aborted" || FAILURE_PATTERNS.aborted.test(cleaned)) {
		return {
			category: "aborted",
			scope: "model",
			shouldCooldown: false,
			shouldFailover: false,
			summary: "请求已取消",
		};
	}

	const looksLikeOverflow =
		FAILURE_PATTERNS.contextOverflow.test(cleaned) ||
		(cleaned.length > 0 &&
			(normalizedReason === "error" || normalizedReason === "") &&
			isContextOverflow({ stopReason: "error", errorMessage: cleaned } as AssistantMessage));

	if (looksLikeOverflow) {
		return {
			category: "context_overflow",
			scope: "model",
			shouldCooldown: false,
			shouldFailover: false,
			summary: "上下文长度超限",
		};
	}

	// 模型级不可用（含特定模型不在当前订阅计划内）先于账户配额与参数错误判定
	if (FAILURE_PATTERNS.missing.test(cleaned)) {
		return {
			category: "missing",
			scope: "model",
			shouldCooldown: true,
			shouldFailover: true,
			summary: "模型不可用或不存在 (404)",
		};
	}

	if (FAILURE_PATTERNS.auth.test(cleaned)) {
		return {
			category: "auth",
			scope: "provider",
			shouldCooldown: true,
			shouldFailover: true,
			summary: "认证或权限异常 (401/403)",
		};
	}

	// 账户/订阅/账单/共享月度配额耗尽：先于单模型限流 429 与 400/402 判定，冷却整个 Provider；
	// 若明确为每分钟/每秒速率限制（如 RPM/TPM）且无月度/账单耗尽信号，按单模型限流处理
	const matchesQuotaPattern = FAILURE_PATTERNS.quota.test(cleaned);
	const isShortWindowQuota =
		matchesQuotaPattern &&
		PER_MINUTE_OR_SECOND_LIMIT_PATTERN.test(cleaned) &&
		!PERSISTENT_QUOTA_SIGNAL_PATTERN.test(cleaned);

	if (matchesQuotaPattern && !isShortWindowQuota) {
		return {
			category: "quota",
			scope: "provider",
			shouldCooldown: true,
			shouldFailover: true,
			summary: "账户配额或额度已耗尽",
		};
	}

	if (FAILURE_PATTERNS.rateLimit.test(cleaned) || isShortWindowQuota) {
		return {
			category: "rate_limit",
			scope: "model",
			shouldCooldown: true,
			shouldFailover: true,
			summary: "请求限流或配额不足 (429)",
		};
	}

	if (FAILURE_PATTERNS.parameter.test(cleaned)) {
		return {
			category: "parameter",
			scope: "model",
			shouldCooldown: true,
			shouldFailover: true,
			summary: "请求参数不兼容 (400/422)",
		};
	}

	if (FAILURE_PATTERNS.timeout.test(cleaned)) {
		return {
			category: "timeout",
			scope: "model",
			shouldCooldown: true,
			shouldFailover: true,
			summary: "上游响应超时",
		};
	}

	if (FAILURE_PATTERNS.network.test(cleaned)) {
		return {
			category: "network",
			scope: "model",
			shouldCooldown: true,
			shouldFailover: true,
			summary: "网络连接异常",
		};
	}

	if (FAILURE_PATTERNS.unavailable.test(cleaned)) {
		return {
			category: "unavailable",
			scope: "model",
			shouldCooldown: true,
			shouldFailover: true,
			summary: "上游服务暂不可用 (5xx)",
		};
	}

	if (normalizedReason === "error") {
		// 未匹配已知类别的错误：仅当 Pi 判定为可重试的上游故障时才冷却并转移
		const retryable = isRetryableAssistantError({
			stopReason: "error",
			errorMessage: raw,
		} as AssistantMessage);
		return {
			category: "unknown",
			scope: "model",
			shouldCooldown: retryable,
			shouldFailover: retryable,
			summary: retryable ? "上游临时故障" : "未知模型响应异常",
		};
	}

	return {
		category: "unknown",
		scope: "model",
		shouldCooldown: false,
		shouldFailover: false,
		summary: "正常",
	};
}

function computeCooldownSeconds(category: FailureCategory, consecutiveFailures: number, policy: HealthConfig): number {
	if (category === "auth" || category === "missing" || category === "quota") {
		return policy.maxCooldownSeconds;
	}
	return Math.min(
		policy.maxCooldownSeconds,
		policy.cooldownSeconds * 2 ** Math.min(consecutiveFailures - 1, 8),
	);
}

/**
 * 模型健康管理器：负责单模型与 Provider 级故障冷却、1500ms 防抖、指数退避与成功恢复
 */
export class ModelHealthTracker {
	private readonly records = new Map<string, ModelHealthRecord>();
	private readonly providerRecords = new Map<string, ProviderHealthRecord>();
	private readonly nowFn: () => number;

	constructor(nowFn: () => number = () => Date.now()) {
		this.nowFn = nowFn;
	}

	/** 记录模型失败，返回归类结果及是否新触发冷却 */
	reportFailure(
		key: string,
		stopReason: string | undefined,
		errorMessage: string | undefined,
		policy: HealthConfig,
	): { classification: FailureClassification; recorded: boolean } {
		const classification = classifyModelFailure(stopReason, errorMessage);
		if (!policy.enabled || !classification.shouldCooldown) {
			return { classification, recorded: false };
		}

		const now = this.nowFn();
		const provider = parseModelKey(key)?.provider;

		if (classification.scope === "provider" && provider) {
			const existing = this.providerRecords.get(provider);
			if (
				existing &&
				existing.lastCategory === classification.category &&
				now - existing.lastFailureAt < HEALTH_DEBOUNCE_MS
			) {
				return { classification, recorded: false };
			}

			const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
			const cooldownSeconds = computeCooldownSeconds(classification.category, consecutiveFailures, policy);
			this.providerRecords.set(provider, {
				consecutiveFailures,
				lastFailureAt: now,
				cooldownUntil: now + cooldownSeconds * 1000,
				lastCategory: classification.category,
				lastSummary: classification.summary,
				sourceKey: key,
			});
			return { classification, recorded: true };
		}

		const existing = this.records.get(key);
		// 1500ms 防抖窗口内同类型错误只计数一次
		if (
			existing &&
			existing.lastCategory === classification.category &&
			now - existing.lastFailureAt < HEALTH_DEBOUNCE_MS
		) {
			return { classification, recorded: false };
		}

		const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
		const cooldownSeconds = computeCooldownSeconds(classification.category, consecutiveFailures, policy);

		this.records.set(key, {
			consecutiveFailures,
			lastFailureAt: now,
			cooldownUntil: now + cooldownSeconds * 1000,
			lastCategory: classification.category,
			lastSummary: classification.summary,
		});

		return { classification, recorded: true };
	}

	/** 记录模型成功响应，立即恢复该模型与所属 Provider 的健康并清零连续失败计数 */
	reportSuccess(key: string): void {
		this.records.delete(key);
		const provider = parseModelKey(key)?.provider;
		if (provider) {
			this.providerRecords.delete(provider);
		}
	}

	/** 判断模型当前是否可用（未处于单模型或 Provider 级主动冷却期） */
	isAvailable(key: string, policy?: HealthConfig): boolean {
		if (policy && !policy.enabled) return true;
		const now = this.nowFn();
		const record = this.records.get(key);
		if (record && now < record.cooldownUntil) return false;
		const provider = parseModelKey(key)?.provider;
		if (provider) {
			const providerRecord = this.providerRecords.get(provider);
			if (providerRecord && now < providerRecord.cooldownUntil) return false;
		}
		return true;
	}

	/** 判断指定 Provider 是否处于 Provider 级冷却期 */
	isProviderAvailable(provider: string, policy?: HealthConfig): boolean {
		if (policy && !policy.enabled) return true;
		const providerRecord = this.providerRecords.get(provider);
		if (!providerRecord) return true;
		return this.nowFn() >= providerRecord.cooldownUntil;
	}

	/** 获取单个模型的健康状态快照（综合单模型与所属 Provider 冷却状态） */
	getSnapshot(key: string, policy?: HealthConfig): ModelHealthSnapshot {
		if (policy && !policy.enabled) {
			return {
				key,
				status: "healthy",
				consecutiveFailures: 0,
				remainingCooldownMs: 0,
			};
		}

		const modelRecord = this.records.get(key);
		const provider = parseModelKey(key)?.provider;
		const providerRecord = provider ? this.providerRecords.get(provider) : undefined;
		if (!modelRecord && !providerRecord) {
			return {
				key,
				status: "healthy",
				consecutiveFailures: 0,
				remainingCooldownMs: 0,
			};
		}

		const now = this.nowFn();
		const modelRemaining = modelRecord ? Math.max(0, modelRecord.cooldownUntil - now) : 0;
		const providerRemaining = providerRecord ? Math.max(0, providerRecord.cooldownUntil - now) : 0;

		const useProvider =
			providerRecord !== undefined &&
			(modelRecord === undefined ||
				providerRemaining > modelRemaining ||
				(providerRemaining === modelRemaining && providerRecord.lastFailureAt >= modelRecord.lastFailureAt));

		if (useProvider && providerRecord) {
			const summaryBase = providerRecord.lastSummary ?? "Provider 异常";
			return {
				key,
				status: providerRemaining > 0 ? "cooldown" : "ready_to_retry",
				consecutiveFailures: providerRecord.consecutiveFailures,
				lastFailureAt: providerRecord.lastFailureAt,
				cooldownUntil: providerRecord.cooldownUntil,
				remainingCooldownMs: providerRemaining,
				lastCategory: providerRecord.lastCategory,
				lastSummary: `${summaryBase} (提供商冷却)`,
				scope: "provider",
				provider,
			};
		}

		const active = modelRecord!;
		return {
			key,
			status: modelRemaining > 0 ? "cooldown" : "ready_to_retry",
			consecutiveFailures: active.consecutiveFailures,
			lastFailureAt: active.lastFailureAt,
			cooldownUntil: active.cooldownUntil,
			remainingCooldownMs: modelRemaining,
			lastCategory: active.lastCategory,
			lastSummary: active.lastSummary,
			scope: "model",
			provider,
		};
	}

	/** 获取所有已追踪模型的健康快照 */
	listSnapshots(keys?: string[], policy?: HealthConfig): ModelHealthSnapshot[] {
		const providerSourceKeys = Array.from(this.providerRecords.values()).map((record) => record.sourceKey);
		const targetKeys = keys
			? Array.from(new Set([...keys, ...this.records.keys(), ...providerSourceKeys]))
			: Array.from(new Set([...this.records.keys(), ...providerSourceKeys]));
		return targetKeys.map((k) => this.getSnapshot(k, policy));
	}

	/** 手动重置单个模型、单个 Provider 或全部健康冷却状态 */
	reset(target?: string): void {
		if (!target) {
			this.records.clear();
			this.providerRecords.clear();
			return;
		}
		const parsed = parseModelKey(target);
		if (parsed) {
			this.records.delete(target);
			this.providerRecords.delete(parsed.provider);
			return;
		}
		this.providerRecords.delete(target);
		for (const key of this.records.keys()) {
			if (parseModelKey(key)?.provider === target) {
				this.records.delete(key);
			}
		}
	}
}
