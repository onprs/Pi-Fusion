import { type AssistantMessage, isContextOverflow } from "@earendil-works/pi-ai";
import type {
	AgentBeforeSettleEvent,
	AgentBeforeSettleEventResult,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { buildCandidatePool, estimateUsedTokensFromMessages } from "./catalog.ts";
import { modelKey } from "./config.ts";
import { DEFAULT_MAX_FAILOVERS_PER_TURN } from "./constants.ts";
import { classifyModelFailure, type ModelHealthTracker } from "./health.ts";
import type { BoundaryFailoverContext, FusionRouterConfig, HealthConfig } from "./types.ts";

export type FailoverEvaluationAction =
	| "failover"
	| "ignored_not_virtual"
	| "ignored_disabled"
	| "ignored_outcome"
	| "ignored_already_continued"
	| "ignored_no_trailing_error"
	| "ignored_router_error"
	| "ignored_unrunnable_context"
	| "ignored_non_failover_error"
	| "stopped_max_failovers"
	| "stopped_no_candidate";

export interface FailoverEvaluationResult {
	action: FailoverEvaluationAction;
	failedModelKey?: string;
	boundaryResult?: AgentBeforeSettleEventResult;
}

/**
 * 边界故障转移协调器：
 * 配合 Pi 原生 `agent_before_settle` 钩子，在 Pi 内置 retry 未触发或已耗尽时，
 * 通过 `context_edit(replacement: null)` 剔除失败响应并驱动自动故障转移，同时防止死循环。
 */
export class BoundaryFailoverTracker {
	private consecutiveFailovers = 0;
	private totalRunFailovers = 0;
	private readonly attemptedInChain = new Set<string>();
	private readonly failedProvidersInChain = new Set<string>();
	private pendingFailover: BoundaryFailoverContext | undefined;
	private reportedFailureKey: string | undefined;

	/** 记录本次请求实际路由到的物理模型 */
	recordRoutedModel(modelKeyValue: string): void {
		this.reportedFailureKey = undefined;
		if (modelKeyValue) {
			this.attemptedInChain.add(modelKeyValue);
		}
	}

	/** 记录物理模型结束结果：成功清零连续故障链，失败记录冷却与尝试集合 */
	recordAssistantOutcome(params: {
		modelKeyValue: string;
		provider: string;
		stopReason?: string;
		errorMessage?: string;
		healthConfig: HealthConfig;
		healthTracker: ModelHealthTracker;
	}): void {
		const { modelKeyValue, provider, stopReason, errorMessage, healthConfig, healthTracker } = params;
		if (stopReason === "error") {
			let scope: "model" | "provider";
			if (this.reportedFailureKey !== modelKeyValue) {
				const reported = healthTracker.reportFailure(modelKeyValue, stopReason, errorMessage, healthConfig);
				this.reportedFailureKey = modelKeyValue;
				scope = reported.classification.scope;
			} else {
				scope = classifyModelFailure(stopReason, errorMessage).scope;
			}
			this.attemptedInChain.add(modelKeyValue);
			if (scope === "provider" && provider) {
				this.failedProvidersInChain.add(provider);
			}
			return;
		}
		if (stopReason === "stop" || stopReason === "toolUse" || stopReason === "length") {
			this.reportedFailureKey = undefined;
			healthTracker.reportSuccess(modelKeyValue);
			this.resetChain();
		}
	}

	/** 新用户消息开始时重置连续故障恢复链 */
	onNewUserMessage(): void {
		this.resetChain();
		this.pendingFailover = undefined;
		this.reportedFailureKey = undefined;
	}

	/** 仅重置当前连续故障链（保留单次运行总故障转移计数直到 agent_settled） */
	resetChain(): void {
		this.consecutiveFailovers = 0;
		this.attemptedInChain.clear();
		this.failedProvidersInChain.clear();
	}

	/** 运行彻底结束或会话切换时清理全部内存态追踪 */
	resetRun(): void {
		this.resetChain();
		this.totalRunFailovers = 0;
		this.pendingFailover = undefined;
		this.reportedFailureKey = undefined;
	}

	/** 消费一次由 `agent_before_settle` 发起的边界故障转移上下文 */
	consumePendingFailover(): BoundaryFailoverContext | undefined {
		const next = this.pendingFailover;
		this.pendingFailover = undefined;
		return next;
	}

	/** 读取并消费最近一次已在 `message_end` / 边界上报冷却的模型键，避免 Pi 重试退避后重复计数 */
	consumeReportedFailureKey(): string | undefined {
		const key = this.reportedFailureKey;
		this.reportedFailureKey = undefined;
		return key;
	}

	/** 返回当前状态快照（供诊断与测试使用） */
	getState(): {
		consecutiveFailovers: number;
		totalRunFailovers: number;
		attemptedModels: string[];
		failedProviders: string[];
		hasPendingFailover: boolean;
	} {
		return {
			consecutiveFailovers: this.consecutiveFailovers,
			totalRunFailovers: this.totalRunFailovers,
			attemptedModels: Array.from(this.attemptedInChain),
			failedProviders: Array.from(this.failedProvidersInChain),
			hasPendingFailover: this.pendingFailover !== undefined,
		};
	}

	/** 在 `agent_before_settle` 边界判断是否剔除失败响应并继续故障转移 */
	evaluateBeforeSettle(params: {
		event: AgentBeforeSettleEvent;
		ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "getContextUsage" | "hasUI" | "ui">;
		config: FusionRouterConfig;
		healthTracker: ModelHealthTracker;
	}): AgentBeforeSettleEventResult | undefined {
		return this.evaluateBeforeSettleDetailed(params).boundaryResult;
	}

	/** 返回含判定动作的完整边界评估结果 */
	evaluateBeforeSettleDetailed(params: {
		event: AgentBeforeSettleEvent;
		ctx: Pick<ExtensionContext, "model" | "modelRegistry" | "getContextUsage" | "hasUI" | "ui">;
		config: FusionRouterConfig;
		healthTracker: ModelHealthTracker;
	}): FailoverEvaluationResult {
		const { event, ctx, config, healthTracker } = params;
		const virtualKey = modelKey(config.virtualModel.provider, config.virtualModel.id);

		const selectedIsFusion =
			ctx.model?.provider === config.virtualModel.provider &&
			ctx.model?.id === config.virtualModel.id;
		if (!selectedIsFusion) {
			return { action: "ignored_not_virtual" };
		}

		if (!config.enabled || !config.health.autoFailover) {
			return { action: "ignored_disabled" };
		}

		if (event.outcome !== "error") {
			return { action: "ignored_outcome" };
		}

		if (event.continue) {
			return { action: "ignored_already_continued" };
		}

		let lastEntry: (typeof event.context.contextEntries)[number] | undefined;
		for (let i = event.context.contextEntries.length - 1; i >= 0; i--) {
			const entry = event.context.contextEntries[i];
			if (entry && entry.messages.length > 0) {
				lastEntry = entry;
				break;
			}
		}

		if (!lastEntry || lastEntry.sourceEntry.type !== "message") {
			return { action: "ignored_no_trailing_error" };
		}

		const lastMsg = lastEntry.messages[lastEntry.messages.length - 1];
		if (!lastMsg || lastMsg.role !== "assistant" || lastMsg.stopReason !== "error") {
			return { action: "ignored_no_trailing_error" };
		}

		const failedKey = modelKey(lastMsg.provider, lastMsg.model);
		// 路由器自身抛错时消息挂在虚拟模型上，不触发物理故障转移
		if (lastMsg.api === "pi-virtual" || failedKey === virtualKey) {
			return { action: "ignored_router_error", failedModelKey: failedKey };
		}

		const llmMessages = event.context.llmMessages;
		const lastLlm = llmMessages[llmMessages.length - 1];
		if (!lastLlm || lastLlm.role !== "assistant") {
			return { action: "ignored_unrunnable_context", failedModelKey: failedKey };
		}
		const llmWithoutLast = llmMessages.slice(0, -1);
		const hasNonSystem = llmWithoutLast.some((message) => message.role !== "system");
		const prevRole = llmWithoutLast[llmWithoutLast.length - 1]?.role;
		if (!hasNonSystem || prevRole === "assistant") {
			return { action: "ignored_unrunnable_context", failedModelKey: failedKey };
		}

		const classification = classifyModelFailure(lastMsg.stopReason, lastMsg.errorMessage);
		const physicalModel = ctx.modelRegistry.find(lastMsg.provider, lastMsg.model);
		const overflowed = isContextOverflow(lastMsg as AssistantMessage, physicalModel?.contextWindow);
		if (!classification.shouldFailover || overflowed) {
			return { action: "ignored_non_failover_error", failedModelKey: failedKey };
		}

		if (this.reportedFailureKey !== failedKey) {
			healthTracker.reportFailure(failedKey, lastMsg.stopReason, lastMsg.errorMessage, config.health);
			this.reportedFailureKey = failedKey;
		}
		this.attemptedInChain.add(failedKey);
		if (classification.scope === "provider" && lastMsg.provider) {
			this.failedProvidersInChain.add(lastMsg.provider);
		}

		const maxFailovers = config.health.maxFailoversPerTurn ?? DEFAULT_MAX_FAILOVERS_PER_TURN;
		const maxTotalRunFailovers = Math.max(maxFailovers * 2, maxFailovers);
		if (this.consecutiveFailovers >= maxFailovers || this.totalRunFailovers >= maxTotalRunFailovers) {
			if (this.consecutiveFailovers > 0 && ctx.hasUI && config.ui.notifyOnFailover) {
				ctx.ui.notify("自动故障转移已达本轮上限，已保留原始错误信息。", "warning");
			}
			return { action: "stopped_max_failovers", failedModelKey: failedKey };
		}

		const contextUsage = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
		const usedTokens =
			typeof contextUsage?.tokens === "number" && contextUsage.tokens > 0
				? contextUsage.tokens
				: estimateUsedTokensFromMessages(event.context.llmMessages, {
						ignoreAssistantUsage: contextUsage?.tokens === null,
					});

		const pool = buildCandidatePool({
			modelRegistry: ctx.modelRegistry,
			config,
			healthTracker,
			usedTokens,
		});

		const eligibleTargets = pool.allResolved.filter(
			(candidate) =>
				!this.attemptedInChain.has(candidate.key) &&
				!this.failedProvidersInChain.has(candidate.profile.provider) &&
				healthTracker.isAvailable(candidate.key, config.health),
		);

		if (eligibleTargets.length === 0) {
			if (this.consecutiveFailovers > 0 && ctx.hasUI && config.ui.notifyOnFailover) {
				ctx.ui.notify("暂无更多可用的健康备用模型，已保留原始错误信息。", "warning");
			}
			return { action: "stopped_no_candidate", failedModelKey: failedKey };
		}

		this.consecutiveFailovers += 1;
		this.totalRunFailovers += 1;
		this.pendingFailover = {
			failedModelKey: failedKey,
			stopReason: lastMsg.stopReason,
			errorMessage: lastMsg.errorMessage,
			attemptedModels: Array.from(this.attemptedInChain),
			failedProviders: Array.from(this.failedProvidersInChain),
		};

		return {
			action: "failover",
			failedModelKey: failedKey,
			boundaryResult: {
				entries: [
					...event.entries,
					{
						type: "context_edit",
						targetId: lastEntry.sourceEntry.id,
						replacement: null,
					},
				],
				continue: true,
			},
		};
	}
}
