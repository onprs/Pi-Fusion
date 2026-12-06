import { homedir } from "node:os";
import { sep } from "node:path";
import type {
	CostTier,
	FusionRouterMode,
	RouteTrigger,
	SupportedClassifierApi,
	ThinkingSelectionMode,
} from "./types.ts";

/** 布尔开关的展示文本 */
export function boolLabel(value: boolean): string {
	return value ? "开启" : "关闭";
}

/** 运行模式的展示文本 */
export function modeLabel(mode: FusionRouterMode): string {
	return mode === "observe" ? "观察" : "自动";
}

/** 思考强度决策模式的展示文本 */
export function thinkingModeLabel(mode: ThinkingSelectionMode): string {
	switch (mode) {
		case "passthrough":
			return "透传";
		case "profile-default":
			return "画像默认";
		default:
			return "分类器";
	}
}

/** 成本档位的展示文本 */
export function costTierLabel(tier: CostTier): string {
	switch (tier) {
		case "budget":
			return "经济";
		case "premium":
			return "旗舰";
		default:
			return "均衡";
	}
}

/** 路由触发类型的展示文本 */
export function triggerLabel(trigger: RouteTrigger): string {
	switch (trigger) {
		case "user_initial":
			return "首次选路";
		case "user_redecide":
			return "重新选路";
		case "sticky_hold":
			return "保持";
		case "tool_error_escalation":
			return "报错升级";
		case "periodic_review":
			return "周期复查";
		case "failover":
			return "故障转移";
		case "direct":
			return "直接";
		case "fallback":
			return "回退";
		case "observe":
			return "观察";
		case "disabled":
			return "停用";
	}
}

/** 决策端点协议的展示文本 */
export function classifierApiLabel(api: SupportedClassifierApi): string {
	switch (api) {
		case "cloudflare-workers-ai-system-one":
			return "Workers AI";
		case "openai-decisions":
			return "OpenAI Decisions";
		default:
			return "System One";
	}
}

/** 配置保存范围的展示文本 */
export function scopeLabel(scope: "global" | "project"): string {
	return scope === "project" ? "项目" : "全局";
}

/** 将用户主目录折叠为 ~，缩短配置路径展示 */
export function compactPath(filePath: string): string {
	const home = homedir();
	return home && filePath.startsWith(home + sep) ? `~${filePath.slice(home.length)}` : filePath;
}

/** 去掉协议前缀，用于在有限列宽内展示端点地址 */
export function stripUrlProtocol(url: string): string {
	return url.replace(/^https?:\/\//, "");
}
