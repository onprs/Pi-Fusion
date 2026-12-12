import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import {
	buildCandidatePool,
	estimateUsedTokensFromMessages,
	fitsContextWindow,
	isManualPool,
	pickDefaultOrFallbackCandidate,
	pickDirectCandidate,
} from "./catalog.ts";
import {
	buildClassifierContext,
	buildClassifierInputSummary,
	type ClassifierLookupRegistry,
	type ClassifierRunnerRegistry,
	resolveClassifierChain,
	runClassifierDecision,
} from "./classifier.ts";
import { modelKey, parseModelKey } from "./config.ts";
import { resolveThinkingLevel } from "./effort.ts";
import { classifyModelFailure, type ModelHealthTracker } from "./health.ts";
import {
	countTrailingToolErrors,
	countTurnAssistantSteps,
	evaluateContinuationPolicy,
	evaluateSwitchBenefitGate,
	extractCurrentTaskSummary,
	hasActiveThinkingSignature,
	hasCompletedUserTaskShiftSignal,
} from "./policy.ts";
import type {
	BoundaryFailoverContext,
	CandidatePoolSnapshot,
	ClassifierDecision,
	FusionRouteState,
	FusionRouterConfig,
	ResolvedCandidate,
	RouteTrigger,
} from "./types.ts";

export {
	countTrailingToolErrors,
	countTurnAssistantSteps,
	evaluateContinuationPolicy,
	evaluateSwitchBenefitGate,
	extractCurrentTaskSummary,
	hasActiveThinkingSignature,
	hasCompletedUserTaskShiftSignal,
};

export interface RouterRegistryView extends ClassifierLookupRegistry, ClassifierRunnerRegistry {
	find(provider: string, modelId: string): Model<Api> | undefined;
	getAvailable(): Model<Api>[];
	hasConfiguredAuth(model: Model<Api>): boolean;
}

export interface RouteDependencies {
	modelRegistry: RouterRegistryView;
	config: FusionRouterConfig;
	healthTracker: ModelHealthTracker;
	/** 可选：来自 ctx.getContextUsage()?.tokens 的精确上下文已用 Token 数 */
	usedTokens?: number;
	/** 可选：由 agent_before_settle 边界钩子驱动的故障转移上下文 */
	boundaryFailover?: BoundaryFailoverContext;
	/** 可选：本次尝试已在 message_end 上报健康冷却的模型键，避免重试退避后重复计次 */
	alreadyReportedFailureKey?: string;
	onRouteResolved?: (info: {
		route: ModelRoute<FusionRouteState>;
		state: FusionRouteState;
		stateChanged: boolean;
		switchedFrom?: string;
		trigger: RouteTrigger;
	}) => void;
}

/** 构造状态对象，若关键字段未变化则复用 request.state 引用以避免 Pi 写入冗余条目 */
function finalizeRouteResult(params: {
	request: ModelRouteRequest<FusionRouteState>;
	selectedCandidate: ResolvedCandidate;
	thinkingLevel: ModelThinkingLevel;
	trigger: RouteTrigger;
	reason: string;
	classifierDecision?: ClassifierDecision;
	nextTaskSummary?: string;
	decidedAtTurnStep: number;
	continuationSteps: number;
	consecutiveToolErrors: number;
	attemptedModels: string[];
}): {
	route: ModelRoute<FusionRouteState>;
	state: FusionRouteState;
	stateChanged: boolean;
} {
	const {
		request,
		selectedCandidate,
		thinkingLevel,
		trigger,
		reason,
		classifierDecision,
		nextTaskSummary,
		decidedAtTurnStep,
		continuationSteps,
		consecutiveToolErrors,
		attemptedModels,
	} = params;

	const prevState = request.state;
	const canReusePreviousState =
		prevState !== undefined &&
		classifierDecision === undefined &&
		prevState.selectedModel === selectedCandidate.key &&
		prevState.thinkingLevel === thinkingLevel &&
		prevState.continuationSteps === continuationSteps &&
		prevState.consecutiveToolErrors === consecutiveToolErrors &&
		trigger === "sticky_hold";

	if (canReusePreviousState) {
		return {
			route: {
				model: selectedCandidate.model,
				thinkingLevel,
				state: request.state,
			},
			state: prevState,
			stateChanged: false,
		};
	}

	const nextState: FusionRouteState = {
		version: 1,
		selectedModel: selectedCandidate.key,
		thinkingLevel,
		taskSummary: nextTaskSummary ?? prevState?.taskSummary,
		decidedAtTurnStep,
		continuationSteps,
		consecutiveToolErrors,
		attemptedModels,
		lastDecision: {
			model: selectedCandidate.key,
			thinkingLevel,
			reason,
			trigger,
			classifierModel: classifierDecision?.classifierModelKey,
			recommendedModel: classifierDecision?.selectedModelKey,
			confidence: classifierDecision?.selectedModelConfidence,
			switchBenefit: classifierDecision?.switchBenefit,
			switchBenefitConfidence: classifierDecision?.switchBenefitConfidence,
			latencyMs: classifierDecision?.latencyMs,
			timestamp: Date.now(),
		},
	};

	return {
		route: {
			model: selectedCandidate.model,
			thinkingLevel,
			state: nextState,
		},
		state: nextState,
		stateChanged: true,
	};
}

function findCandidateByKey(
	pool: CandidatePoolSnapshot,
	key: string | undefined,
): ResolvedCandidate | undefined {
	if (!key) return undefined;
	const parsed = parseModelKey(key);
	const normalized = parsed ? modelKey(parsed.provider, parsed.id) : key;
	return pool.contextSafe.find((c) => c.key === normalized)
		?? pool.healthy.find((c) => c.key === normalized);
}

/** 仅在池中存在严格更大且通过上下文安全检查的替代模型时返回容量替代候选 */
function pickLargerSafeReplacement(params: {
	pool: CandidatePoolSnapshot;
	currentCandidate: ResolvedCandidate | undefined;
	config: FusionRouterConfig;
	usedTokens: number | undefined;
}): ResolvedCandidate | undefined {
	const { pool, currentCandidate, config, usedTokens } = params;
	if (!currentCandidate || currentCandidate.contextWindow <= 0) return undefined;
	if (pool.excludedByContext.length >= pool.healthy.length) return undefined;
	const largerCandidates = pool.contextSafe.filter(
		(c) =>
			c.key !== currentCandidate.key &&
			c.contextWindow > currentCandidate.contextWindow &&
			fitsContextWindow(usedTokens, c.contextWindow, c.maxTokens),
	);
	return pickDefaultOrFallbackCandidate(largerCandidates, config);
}

/** 构造容量回退路由结果（非故障转移）并通知观察者 */
function resolveCapacityFallbackRoute(params: {
	request: ModelRouteRequest<FusionRouteState>;
	currentCandidate: ResolvedCandidate;
	replacement: ResolvedCandidate;
	config: FusionRouterConfig;
	decidedAtTurnStep: number;
	continuationSteps: number;
	consecutiveToolErrors: number;
	nextTaskSummary?: string;
	onRouteResolved?: RouteDependencies["onRouteResolved"];
}): ModelRoute<FusionRouteState> {
	const {
		request,
		currentCandidate,
		replacement,
		config,
		decidedAtTurnStep,
		continuationSteps,
		consecutiveToolErrors,
		nextTaskSummary,
		onRouteResolved,
	} = params;
	const thinkingLevel = resolveThinkingLevel({
		physicalModel: replacement.model,
		profile: replacement.profile,
		requestedThinkingLevel: request.thinkingLevel,
		thinkingMode: config.thinkingMode,
	});
	const finalized = finalizeRouteResult({
		request,
		selectedCandidate: replacement,
		thinkingLevel,
		trigger: "fallback",
		reason: `当前模型 ${currentCandidate.key} 上下文超出窗口，切换至 ${replacement.key}`,
		nextTaskSummary,
		decidedAtTurnStep,
		continuationSteps,
		consecutiveToolErrors,
		attemptedModels: [replacement.key],
	});
	onRouteResolved?.({
		...finalized,
		switchedFrom: currentCandidate.key,
		trigger: "fallback",
	});
	return finalized.route;
}

/** 执行一次完整虚拟模型路由决策 */
export async function routeRequest(
	request: ModelRouteRequest<FusionRouteState>,
	deps: RouteDependencies,
): Promise<ModelRoute<FusionRouteState>> {
	const { modelRegistry, config, healthTracker, onRouteResolved } = deps;
	const prevState = request.state;
	const currentModelKey = prevState?.selectedModel
		?? (request.previous ? modelKey(request.previous.model.provider, request.previous.model.id) : undefined);

	const usedTokens =
		typeof deps.usedTokens === "number" && Number.isFinite(deps.usedTokens) && deps.usedTokens >= 0
			? deps.usedTokens
			: estimateUsedTokensFromMessages(request.messages);
	const pool = buildCandidatePool({
		modelRegistry,
		config,
		healthTracker,
		usedTokens,
	});

	if (pool.allResolved.length === 0) {
		throw new Error(
			isManualPool(config) && config.models.length === 0
				? "候选池为空：请在 /fusion 的模型分区添加模型，或开启自动发现"
				: "未找到任何已配置凭据且可用的物理模型，请检查模型与凭据设置",
		);
	}

	// 路由器停用时始终派发默认/回退模型，不写入路由状态，保持会话中已有状态不变
	if (!config.enabled) {
		const fallback = pickDefaultOrFallbackCandidate(pool.contextSafe, config)
			?? pool.allResolved[0]!;
		const thinkingLevel = resolveThinkingLevel({
			physicalModel: fallback.model,
			profile: fallback.profile,
			requestedThinkingLevel: request.thinkingLevel,
			thinkingMode: "passthrough",
		});
		return { model: fallback.model, thinkingLevel };
	}

	// 1. Agent 循环外 direct 请求（如 Compaction 摘要）不读取/不修改会话状态
	if (request.reason === "direct") {
		const directCandidate = pickDirectCandidate(pool.contextSafe, currentModelKey, config)
			?? pool.allResolved[0]!;
		const preferredDirectThinking = request.thinkingLevel === "off" ? "off" : "low";
		const thinkingLevel = resolveThinkingLevel({
			physicalModel: directCandidate.model,
			profile: directCandidate.profile,
			requestedThinkingLevel: preferredDirectThinking,
			thinkingMode: "passthrough",
		});
		return {
			model: directCandidate.model,
			thinkingLevel,
		};
	}

	// 2. 自动重试或边界故障转移分支：上报失败、触发单模型/Provider 级冷却并切换健康备用模型
	const failoverInput = request.reason === "retry"
		? {
				failedKey: request.failed?.model
					? modelKey(request.failed.model.provider, request.failed.model.id)
					: currentModelKey,
				stopReason: request.failed?.message.stopReason,
				errorMessage: request.failed?.message.errorMessage,
				hasMessage: Boolean(request.failed),
				attemptedModels: prevState?.attemptedModels ?? [],
				failedProviders: [] as string[],
			}
		: deps.boundaryFailover
			? {
					failedKey: deps.boundaryFailover.failedModelKey ?? currentModelKey,
					stopReason: deps.boundaryFailover.stopReason,
					errorMessage: deps.boundaryFailover.errorMessage,
					hasMessage: Boolean(deps.boundaryFailover.stopReason || deps.boundaryFailover.errorMessage),
					attemptedModels: [
						...(prevState?.attemptedModels ?? []),
						...deps.boundaryFailover.attemptedModels,
					],
					failedProviders: deps.boundaryFailover.failedProviders,
				}
			: undefined;

	if (failoverInput) {
		const failedKey = failoverInput.failedKey;
		const attempted = new Set<string>(failoverInput.attemptedModels);
		if (failedKey) attempted.add(failedKey);
		const failedProviders = new Set<string>(failoverInput.failedProviders);

		let failureSummary = "上游请求失败";
		let isContextOverflow = false;
		if (failedKey && failoverInput.hasMessage) {
			const classification =
				deps.alreadyReportedFailureKey === failedKey
					? classifyModelFailure(failoverInput.stopReason, failoverInput.errorMessage)
					: healthTracker.reportFailure(
							failedKey,
							failoverInput.stopReason,
							failoverInput.errorMessage,
							config.health,
						).classification;
			failureSummary = classification.summary;
			isContextOverflow = classification.category === "context_overflow";
			if (classification.scope === "provider") {
				const failedProvider = parseModelKey(failedKey)?.provider;
				if (failedProvider) failedProviders.add(failedProvider);
			}
		}

		// 若因上下文超限或截断响应且 Pi 已执行 compaction 后重试，优先保持原模型
		let nextCandidate: ResolvedCandidate | undefined;
		if ((isContextOverflow || failoverInput.stopReason === "length") && failedKey) {
			const same = findCandidateByKey(pool, failedKey);
			if (same) nextCandidate = same;
		}
		if (!nextCandidate && config.health.autoFailover) {
			const excludedKeys = new Set<string>(attempted);
			for (const candidate of pool.allResolved) {
				if (failedProviders.has(candidate.profile.provider)) {
					excludedKeys.add(candidate.key);
				}
			}
			// 先找未尝试过且未触发 Provider 级冷却的健康且上下文安全模型
			nextCandidate = pickDefaultOrFallbackCandidate(pool.contextSafe, config, excludedKeys)
				?? pickDefaultOrFallbackCandidate(pool.healthy, config, excludedKeys);
		}
		if (!nextCandidate) {
			nextCandidate = findCandidateByKey(pool, failedKey)
				?? pickDefaultOrFallbackCandidate(pool.contextSafe, config)
				?? pool.allResolved[0]!;
		}

		const thinkingLevel = resolveThinkingLevel({
			physicalModel: nextCandidate.model,
			profile: nextCandidate.profile,
			requestedThinkingLevel: request.thinkingLevel,
			thinkingMode: config.thinkingMode,
		});

		const trigger: RouteTrigger = nextCandidate.key !== failedKey ? "failover" : "fallback";
		const finalized = finalizeRouteResult({
			request,
			selectedCandidate: nextCandidate,
			thinkingLevel,
			trigger,
			reason: nextCandidate.key !== failedKey
				? `${failedKey ?? "原模型"} ${failureSummary}，故障转移至 ${nextCandidate.key}`
				: `继续重试 ${nextCandidate.key}`,
			nextTaskSummary: prevState?.taskSummary ?? extractCurrentTaskSummary(request),
			decidedAtTurnStep: prevState?.decidedAtTurnStep ?? 0,
			continuationSteps: prevState?.continuationSteps ?? 0,
			consecutiveToolErrors: prevState?.consecutiveToolErrors ?? 0,
			attemptedModels: Array.from(attempted.add(nextCandidate.key)),
		});
		onRouteResolved?.({
			...finalized,
			switchedFrom: failedKey && failedKey !== nextCandidate.key ? failedKey : undefined,
			trigger,
		});
		return finalized.route;
	}

	// 3. continuation 分支（工具结果/扩展消息后继续）：默认 Sticky，仅在特定条件触发重决策
	const trailingErrors = countTrailingToolErrors(request);
	const turnAssistantSteps = countTurnAssistantSteps(request);
	const currentCandidate = findCandidateByKey(pool, currentModelKey);
	const currentIsHealthy = currentCandidate !== undefined
		&& pool.healthy.some((c) => c.key === currentCandidate.key);
	const currentFitsHardWindow = currentCandidate !== undefined
		&& (!usedTokens || usedTokens <= 0 || currentCandidate.contextWindow <= 0 || usedTokens <= currentCandidate.contextWindow);
	const largerSafeReplacement = currentIsHealthy && !currentFitsHardWindow
		? pickLargerSafeReplacement({ pool, currentCandidate, config, usedTokens })
		: undefined;
	const hasLargerSafeReplacement = largerSafeReplacement !== undefined;
	const currentCanHold = currentIsHealthy && (currentFitsHardWindow || !hasLargerSafeReplacement);

	if (request.reason === "continuation") {
		// 当前模型仍健康且（未超硬性窗口或无更大安全窗口模型）时保持 Sticky，临界由 Pi 原生 Compaction 处理
		if (currentCanHold && currentCandidate) {
			const policyEval = evaluateContinuationPolicy({
				request,
				config,
				turnAssistantSteps,
				trailingErrors,
				prevState,
			});

			if (!policyEval.shouldRedecide) {
				const stickyThinking = prevState?.thinkingLevel
					?? request.previous?.thinkingLevel
					?? resolveThinkingLevel({
						physicalModel: currentCandidate.model,
						profile: currentCandidate.profile,
						requestedThinkingLevel: request.thinkingLevel,
						thinkingMode: config.thinkingMode,
					});
				const finalized = finalizeRouteResult({
					request,
					selectedCandidate: currentCandidate,
					thinkingLevel: stickyThinking,
					trigger: "sticky_hold",
					reason: "工具循环中保持当前模型与缓存",
					decidedAtTurnStep: prevState?.decidedAtTurnStep ?? 0,
					continuationSteps: prevState?.continuationSteps ?? 0,
					consecutiveToolErrors: prevState?.consecutiveToolErrors ?? 0,
					attemptedModels: prevState?.attemptedModels ?? [currentCandidate.key],
				});
				onRouteResolved?.({ ...finalized, trigger: "sticky_hold" });
				return finalized.route;
			}

			// 触发重决策（需经过收益置信度门槛验证）
			const triggerReason: RouteTrigger = policyEval.triggerReason;
			const decision = await invokeClassifierForCandidates({
				request,
				pool,
				config,
				modelRegistry,
				turnStepCount: turnAssistantSteps,
				consecutiveToolErrors: trailingErrors,
				currentModelKey: currentCandidate.key,
				currentThinkingLevel: prevState?.thinkingLevel ?? request.previous?.thinkingLevel,
				includeSwitchBenefit: true,
			});

			const gate = decision
				? evaluateSwitchBenefitGate({
						decision,
						currentModelKey: currentCandidate.key,
						isFirstDecision: false,
						currentIsHealthyAndSafe: true,
						minConfidence: config.classifier.minConfidence,
						minSwitchBenefitConfidence: config.redecision.minSwitchBenefitConfidence,
					})
				: undefined;

			const canSwitchByConfidence =
				decision !== undefined
				&& decision.selectedModelKey !== currentCandidate.key
				&& Boolean(gate?.meetsConfidence && gate?.switchAllowed);

			const recommendedCandidate = canSwitchByConfidence
				? findCandidateByKey(pool, decision.selectedModelKey)
				: undefined;

			if (recommendedCandidate && config.mode === "auto") {
				const thinkingLevel = resolveThinkingLevel({
					physicalModel: recommendedCandidate.model,
					profile: recommendedCandidate.profile,
					requestedThinkingLevel: request.thinkingLevel,
					classifierEffortLabel: decision?.effortLabel,
					thinkingMode: config.thinkingMode,
				});
				const finalized = finalizeRouteResult({
					request,
					selectedCandidate: recommendedCandidate,
					thinkingLevel,
					trigger: triggerReason,
					reason: policyEval.errorTriggered
						? `连续 ${trailingErrors} 次工具失败，分类器建议切换至 ${recommendedCandidate.key}`
						: `周期复查切换至 ${recommendedCandidate.key}`,
					classifierDecision: decision,
					decidedAtTurnStep: turnAssistantSteps,
					continuationSteps: turnAssistantSteps,
					consecutiveToolErrors: trailingErrors,
					attemptedModels: [recommendedCandidate.key],
				});
				onRouteResolved?.({
					...finalized,
					switchedFrom: currentCandidate.key,
					trigger: triggerReason,
				});
				return finalized.route;
			}

			// 分类器未建议切换或置信度不足 -> 保持原模型并推进复查基线
			const thinkingLevel = prevState?.thinkingLevel
				?? request.previous?.thinkingLevel
				?? resolveThinkingLevel({
					physicalModel: currentCandidate.model,
					profile: currentCandidate.profile,
					requestedThinkingLevel: request.thinkingLevel,
					thinkingMode: config.thinkingMode,
				});
			const finalized = finalizeRouteResult({
				request,
				selectedCandidate: currentCandidate,
				thinkingLevel,
				trigger: "sticky_hold",
				reason: "重决策评估后保持当前模型",
				classifierDecision: decision,
				decidedAtTurnStep: turnAssistantSteps,
				continuationSteps: turnAssistantSteps,
				consecutiveToolErrors: trailingErrors,
				attemptedModels: prevState?.attemptedModels ?? [currentCandidate.key],
			});
			onRouteResolved?.({ ...finalized, trigger: "sticky_hold" });
			return finalized.route;
		}

		// 若当前模型仍健康但超出硬性上下文窗口且存在更大安全窗口替代模型，按容量回退（非故障转移）
		if (currentIsHealthy && currentCandidate && largerSafeReplacement) {
			return resolveCapacityFallbackRoute({
				request,
				currentCandidate,
				replacement: largerSafeReplacement,
				config,
				decidedAtTurnStep: turnAssistantSteps,
				continuationSteps: turnAssistantSteps,
				consecutiveToolErrors: trailingErrors,
				onRouteResolved,
			});
		}

		// 当前模型已冷却、停用或不可用，触发故障转移至健康候选
		const excludeCurrent = currentModelKey ? new Set([currentModelKey]) : undefined;
		const replacement = pickDefaultOrFallbackCandidate(pool.contextSafe, config, excludeCurrent)
			?? pickDefaultOrFallbackCandidate(pool.healthy, config, excludeCurrent)
			?? pickDefaultOrFallbackCandidate(pool.contextSafe, config)
			?? pool.allResolved[0]!;
		const thinkingLevel = resolveThinkingLevel({
			physicalModel: replacement.model,
			profile: replacement.profile,
			requestedThinkingLevel: request.thinkingLevel,
			thinkingMode: config.thinkingMode,
		});
		const finalized = finalizeRouteResult({
			request,
			selectedCandidate: replacement,
			thinkingLevel,
			trigger: "failover",
			reason: `原模型 ${currentModelKey ?? "未知"} 不可用，故障转移至 ${replacement.key}`,
			decidedAtTurnStep: turnAssistantSteps,
			continuationSteps: turnAssistantSteps,
			consecutiveToolErrors: trailingErrors,
			attemptedModels: [replacement.key],
		});
		onRouteResolved?.({
			...finalized,
			switchedFrom: currentModelKey,
			trigger: "failover",
		});
		return finalized.route;
	}

	// 4. user 分支（新用户提示 / steering / followUp）
	const taskSummary = extractCurrentTaskSummary(request);
	const isFirstDecision = prevState === undefined && request.previous === undefined;

	// 当配置关闭了新消息重决策、且当前模型仍健康时，保持现有模型或仅在存在更大安全窗口模型时按容量回退
	if (!isFirstDecision && !config.redecision.redecideOnTaskShift && currentIsHealthy && currentCandidate) {
		if (!currentCanHold && largerSafeReplacement) {
			return resolveCapacityFallbackRoute({
				request,
				currentCandidate,
				replacement: largerSafeReplacement,
				config,
				decidedAtTurnStep: 0,
				continuationSteps: 0,
				consecutiveToolErrors: 0,
				nextTaskSummary: taskSummary,
				onRouteResolved,
			});
		}
		const stickyThinking = prevState?.thinkingLevel
			?? request.previous?.thinkingLevel
			?? resolveThinkingLevel({
				physicalModel: currentCandidate.model,
				profile: currentCandidate.profile,
				requestedThinkingLevel: request.thinkingLevel,
				thinkingMode: config.thinkingMode,
			});
		const finalized = finalizeRouteResult({
			request,
			selectedCandidate: currentCandidate,
			thinkingLevel: stickyThinking,
			trigger: "sticky_hold",
			reason: "保持当前会话模型",
			decidedAtTurnStep: 0,
			continuationSteps: 0,
			consecutiveToolErrors: 0,
			attemptedModels: [currentCandidate.key],
		});
		onRouteResolved?.({ ...finalized, trigger: "sticky_hold" });
		return finalized.route;
	}

	// 调用 Classifier 做全局最优模型决策
	const decision = await invokeClassifierForCandidates({
		request,
		pool,
		config,
		modelRegistry,
		turnStepCount: 0,
		consecutiveToolErrors: 0,
		currentModelKey,
		currentThinkingLevel: prevState?.thinkingLevel ?? request.previous?.thinkingLevel,
		includeSwitchBenefit: !isFirstDecision && currentCanHold,
	});

	let chosenCandidate: ResolvedCandidate | undefined;
	let chosenTrigger: RouteTrigger = isFirstDecision ? "user_initial" : "user_redecide";
	let reason = "";

	if (decision) {
		const matched = findCandidateByKey(pool, decision.selectedModelKey);
		const gate = evaluateSwitchBenefitGate({
			decision,
			currentModelKey,
			isFirstDecision,
			currentIsHealthyAndSafe: currentCanHold,
			minConfidence: config.classifier.minConfidence,
			minSwitchBenefitConfidence: config.redecision.minSwitchBenefitConfidence,
		});

		if (matched && gate.meetsConfidence && gate.switchAllowed) {
			chosenCandidate = matched;
			reason = `Classifier (${decision.classifierModelKey}) 推荐 ${matched.key} (置信度 ${Math.round(decision.selectedModelConfidence * 100)}%)`;
		} else if (currentCanHold && currentCandidate) {
			chosenCandidate = currentCandidate;
			chosenTrigger = "sticky_hold";
			reason = "分类器置信度或切换收益未达阈值，保持当前模型";
		}
	}

	// observe 模式：记录分类器推荐结果，但实际派发默认模型（或当前健康模型）
	if (config.mode === "observe") {
		const observeTarget = (currentCanHold ? currentCandidate : undefined)
			?? pickDefaultOrFallbackCandidate(pool.contextSafe, config)
			?? pool.allResolved[0]!;
		const thinkingLevel = resolveThinkingLevel({
			physicalModel: observeTarget.model,
			profile: observeTarget.profile,
			requestedThinkingLevel: request.thinkingLevel,
			classifierEffortLabel: decision?.effortLabel,
			thinkingMode: config.thinkingMode,
		});
		const finalized = finalizeRouteResult({
			request,
			selectedCandidate: observeTarget,
			thinkingLevel,
			trigger: "observe",
			reason: decision
				? `观察模式：分类器推荐 ${decision.selectedModelKey}，实际派发 ${observeTarget.key}`
				: `观察模式：使用默认模型 ${observeTarget.key}`,
			classifierDecision: decision,
			nextTaskSummary: taskSummary,
			decidedAtTurnStep: 0,
			continuationSteps: 0,
			consecutiveToolErrors: 0,
			attemptedModels: [observeTarget.key],
		});
		onRouteResolved?.({ ...finalized, trigger: "observe" });
		return finalized.route;
	}

	if (!chosenCandidate) {
		if (currentCanHold && currentCandidate) {
			chosenCandidate = currentCandidate;
			chosenTrigger = "sticky_hold";
			reason = decision ? "分类器未建议切换，保持当前模型" : "保持当前健康模型";
		} else if (currentIsHealthy && currentCandidate && largerSafeReplacement) {
			chosenCandidate = largerSafeReplacement;
			chosenTrigger = "fallback";
			reason = `当前模型 ${currentCandidate.key} 上下文超出窗口，切换至 ${largerSafeReplacement.key}`;
		} else {
			chosenCandidate = pickDefaultOrFallbackCandidate(pool.contextSafe, config)
				?? pool.allResolved[0]!;
			const singleCandidate = pool.forDecision.length <= 1;
			if (!decision && !singleCandidate) chosenTrigger = "fallback";
			reason = decision
				? `回退至 ${chosenCandidate.key}`
				: singleCandidate
					? `仅有 1 个可用候选模型，使用 ${chosenCandidate.key}`
					: `分类器不可用或超时，回退至 ${chosenCandidate.key}`;
		}
	}

	const thinkingLevel = resolveThinkingLevel({
		physicalModel: chosenCandidate.model,
		profile: chosenCandidate.profile,
		requestedThinkingLevel: request.thinkingLevel,
		classifierEffortLabel: decision?.effortLabel,
		thinkingMode: config.thinkingMode,
	});

	const finalized = finalizeRouteResult({
		request,
		selectedCandidate: chosenCandidate,
		thinkingLevel,
		trigger: chosenTrigger,
		reason,
		classifierDecision: decision,
		nextTaskSummary: taskSummary,
		decidedAtTurnStep: 0,
		continuationSteps: 0,
		consecutiveToolErrors: 0,
		attemptedModels: [chosenCandidate.key],
	});

	onRouteResolved?.({
		...finalized,
		switchedFrom: currentModelKey && currentModelKey !== chosenCandidate.key ? currentModelKey : undefined,
		trigger: chosenTrigger,
	});
	return finalized.route;
}

async function invokeClassifierForCandidates(params: {
	request: ModelRouteRequest<FusionRouteState>;
	pool: CandidatePoolSnapshot;
	config: FusionRouterConfig;
	modelRegistry: RouteDependencies["modelRegistry"];
	turnStepCount: number;
	consecutiveToolErrors: number;
	currentModelKey?: string;
	currentThinkingLevel?: ModelThinkingLevel;
	includeSwitchBenefit: boolean;
}): Promise<ClassifierDecision | undefined> {
	const {
		request,
		pool,
		config,
		modelRegistry,
		turnStepCount,
		consecutiveToolErrors,
		currentModelKey,
		currentThinkingLevel,
		includeSwitchBenefit,
	} = params;

	// 仅 1 个候选模型时无需浪费一次分类器网络往返
	if (pool.forDecision.length <= 1) return undefined;

	const classifiers = await resolveClassifierChain(modelRegistry, config.classifier);
	if (classifiers.length === 0) return undefined;

	const summary = buildClassifierInputSummary({
		messages: request.messages,
		turnStepCount,
		consecutiveToolErrors,
		currentModelKey,
		currentThinkingLevel,
	});

	const context = buildClassifierContext({
		summary,
		candidates: pool.forDecision,
		efforts: config.efforts,
		preferences: config.preferences,
		includeSwitchBenefit,
	});

	return runClassifierDecision({
		modelRegistry,
		classifiers,
		context,
		timeoutMs: config.classifier.timeoutMs,
		signal: request.signal,
	});
}
