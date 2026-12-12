import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	createDefaultConfig,
	getGlobalConfigPath,
	getProjectConfigPath,
	loadFusionRouterConfig,
	mergeAndValidateConfig,
	migrateLegacyConfig,
	parseModelKey,
	removeModelFromLayer,
	saveConfigPatchToLayer,
	saveFusionRouterConfig,
} from "../src/config.ts";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("config 配置系统", () => {
	it("支持跨平台路径解析且项目配置覆盖全局配置", () => {
		const root = makeTempDir("pi-fusion-cfg-");
		try {
			const agentDir = join(root, "agent");
			const projectDir = join(root, "workspace");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(projectDir, ".pi"), { recursive: true });

			writeFileSync(
				getGlobalConfigPath(agentDir),
				JSON.stringify({
					mode: "observe",
					classifier: { provider: "typesafe", model: "jev-latest", timeoutMs: 3000 },
					models: [
						{ provider: "anthropic", id: "claude-sonnet-4-5", costTier: "balanced", priority: 80, specialty: "coding" },
						{ provider: "openai", id: "gpt-4o-mini", costTier: "budget", priority: 60, specialty: "fast" },
					],
					preferences: "global preference",
				}),
				"utf8",
			);

			writeFileSync(
				getProjectConfigPath(projectDir),
				JSON.stringify({
					mode: "auto",
					preferences: "project preference",
					models: [
						{ provider: "anthropic", id: "claude-sonnet-4-5", costTier: "balanced", priority: 95, specialty: "project core" },
					],
				}),
				"utf8",
			);

			const loaded = loadFusionRouterConfig({ cwd: projectDir, agentDir });
			assert.equal(loaded.globalExists, true);
			assert.equal(loaded.projectExists, true);
			assert.equal(loaded.config.mode, "auto");
			assert.equal(loaded.config.classifier.provider, "typesafe");
			assert.equal(loaded.config.classifier.timeoutMs, 3000);
			assert.equal(loaded.config.preferences, "project preference");
			assert.equal(loaded.config.models.length, 2);

			const sonnet = loaded.config.models.find((m) => m.id === "claude-sonnet-4-5");
			assert.equal(sonnet?.priority, 95);
			assert.equal(sonnet?.specialty, "project core");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("能够拦截非法 JSON、越界参数与重复模型键并给出告警", () => {
		const root = makeTempDir("pi-fusion-invalid-");
		try {
			const agentDir = join(root, "agent");
			const projectDir = join(root, "workspace");
			mkdirSync(agentDir, { recursive: true });

			writeFileSync(getGlobalConfigPath(agentDir), "{ invalid json", "utf8");
			const loaded = loadFusionRouterConfig({ cwd: projectDir, agentDir });
			assert.equal(loaded.warnings.length > 0, true);
			assert.equal(loaded.config.enabled, true);

			const warnings: string[] = [];
			const { config } = mergeAndValidateConfig(
				createDefaultConfig(),
				{
					mode: "unknown_mode",
					classifier: { timeoutMs: 999999, minConfidence: 2.5 },
					models: [
						{ provider: "anthropic", id: "claude-sonnet-4-5", priority: 200, costTier: "invalid_tier" },
						{ provider: "anthropic", id: "claude-sonnet-4-5", priority: 70, costTier: "balanced" },
						{ provider: "", id: "broken" },
					],
				},
				warnings,
			);

			assert.equal(config.mode, "auto");
			assert.equal(config.classifier.timeoutMs, 15000);
			assert.equal(config.classifier.minConfidence, 1);
			assert.equal(config.models.length, 1);
			assert.equal(config.models[0]?.priority, 70);
			assert.equal(warnings.length >= 4, true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("能够自动迁移旧版 high / medium / low 三档配置", () => {
		const { patch, migratedFrom } = migrateLegacyConfig({
			models: {
				high: "anthropic/claude-opus-4-5",
				medium: { provider: "openai", id: "gpt-5", specialty: "general" },
				low: { model: "google/gemini-2.5-flash" },
			},
			fallbackOrder: ["openai/gpt-5", "google/gemini-2.5-flash"],
		});

		assert.equal(migratedFrom, "legacy-3-tier-models");
		assert.equal(patch.models?.length, 3);
		assert.equal(patch.models?.[0]?.costTier, "premium");
		assert.equal(patch.models?.[1]?.specialty, "general");
		assert.equal(patch.models?.[2]?.id, "gemini-2.5-flash");
		assert.deepEqual(patch.fallbackChain, ["openai/gpt-5", "google/gemini-2.5-flash"]);
	});

	it("支持原子写入与读取配置且正确拆分含斜杠的模型 ID", () => {
		const root = makeTempDir("pi-fusion-save-");
		try {
			const parsed = parseModelKey("openrouter/anthropic/claude-sonnet-4.5");
			assert.deepEqual(parsed, { provider: "openrouter", id: "anthropic/claude-sonnet-4.5" });

			const cfg = createDefaultConfig();
			cfg.preferences = "Prefer fast responses for small edits";
			const savedPath = saveFusionRouterConfig(cfg, { scope: "project", cwd: root });
			const reloaded = loadFusionRouterConfig({ cwd: root, agentDir: join(root, "unused-agent") });
			assert.equal(savedPath, getProjectConfigPath(root));
			assert.equal(reloaded.config.preferences, "Prefer fast responses for small edits");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("项目层模型条目仅覆盖显式提供的字段，并支持 null 清除自定义端点", () => {
		const base = createDefaultConfig();
		base.models = [
			{ provider: "openai", id: "gpt-5", enabled: true, priority: 90, costTier: "premium", specialty: "架构设计", avoid: "简单问答" },
		];
		base.classifier.customEndpoint = { baseUrl: "https://classifier.example.com/v1", apiKeyEnv: "OLD_KEY" };

		const { config: clearedKey } = mergeAndValidateConfig(base, {
			classifier: { customEndpoint: { apiKeyEnv: "" } },
		});
		assert.equal(clearedKey.classifier.customEndpoint?.apiKeyEnv, undefined);

		const { config } = mergeAndValidateConfig(base, {
			models: [{ provider: "openai", id: "gpt-5", enabled: false }],
			classifier: { customEndpoint: null },
		});
		const merged = config.models[0];
		assert.equal(merged?.enabled, false);
		assert.equal(merged?.priority, 90);
		assert.equal(merged?.costTier, "premium");
		assert.equal(merged?.specialty, "架构设计");
		assert.equal(merged?.avoid, "简单问答");
		assert.equal(config.classifier.customEndpoint, undefined);
	});

	it("按层写入配置补丁：保留该层原有内容、按模型键合并并转换旧版格式", () => {
		const root = makeTempDir("pi-fusion-layer-");
		try {
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const globalPath = getGlobalConfigPath(agentDir);
			writeFileSync(
				globalPath,
				JSON.stringify({
					preferences: "保留的偏好",
					ui: { showStatusBar: false },
					models: [{ provider: "openai", id: "gpt-5", priority: 90, specialty: "架构" }],
				}),
				"utf8",
			);

			saveConfigPatchToLayer(
				{
					ui: { notifyOnSwitch: true },
					models: [
						{ provider: "openai", id: "gpt-5", enabled: false },
						{ provider: "google", id: "gemini-2.5-flash", costTier: "budget" },
					],
				},
				{ scope: "global", agentDir },
			);
			const saved = JSON.parse(readFileSync(globalPath, "utf8")) as Record<string, unknown>;
			assert.equal(saved.preferences, "保留的偏好");
			assert.deepEqual(saved.ui, { showStatusBar: false, notifyOnSwitch: true });
			assert.deepEqual(saved.models, [
				{ provider: "openai", id: "gpt-5", priority: 90, specialty: "架构", enabled: false },
				{ provider: "google", id: "gemini-2.5-flash", costTier: "budget" },
			]);
			assert.equal(saved.mode, undefined);

			// 旧版三档配置先转换为当前格式再合并
			const projectDir = join(root, "workspace");
			mkdirSync(join(projectDir, ".pi"), { recursive: true });
			writeFileSync(
				getProjectConfigPath(projectDir),
				JSON.stringify({ models: { high: "openai/gpt-5", low: "google/gemini-2.5-flash" } }),
				"utf8",
			);
			saveConfigPatchToLayer({ mode: "observe" }, { scope: "project", cwd: projectDir });
			const migrated = JSON.parse(readFileSync(getProjectConfigPath(projectDir), "utf8")) as Record<string, unknown>;
			assert.equal(migrated.mode, "observe");
			assert.ok(Array.isArray(migrated.models));
			assert.equal((migrated.models as unknown[]).length, 2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("按层删除候选模型条目：只改目标层，未定义时不写入，JSON 损坏时保留原文件", () => {
		const root = makeTempDir("pi-fusion-remove-");
		try {
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const globalPath = getGlobalConfigPath(agentDir);
			const original = JSON.stringify({
				preferences: "保留的偏好",
				models: [
					{ provider: "openai", id: "gpt-5", priority: 90 },
					{ provider: "google", id: "gemini-2.5-flash" },
				],
			});
			writeFileSync(globalPath, original, "utf8");

			// 删除存在的条目：其余字段与其余模型保持不变
			assert.equal(removeModelFromLayer("openai", "gpt-5", { scope: "global", agentDir }), true);
			const afterRemove = JSON.parse(readFileSync(globalPath, "utf8")) as Record<string, unknown>;
			assert.equal(afterRemove.preferences, "保留的偏好");
			assert.deepEqual(afterRemove.models, [{ provider: "google", id: "gemini-2.5-flash" }]);

			// 该层未定义该模型：返回 false 且不写入
			const before = readFileSync(globalPath, "utf8");
			assert.equal(removeModelFromLayer("openai", "gpt-5", { scope: "global", agentDir }), false);
			assert.equal(readFileSync(globalPath, "utf8"), before);

			// 删除最后一个条目时候选池保持为空：保留空数组并关闭自动发现
			assert.equal(removeModelFromLayer("google", "gemini-2.5-flash", { scope: "global", agentDir }), true);
			const emptied = JSON.parse(readFileSync(globalPath, "utf8")) as Record<string, unknown>;
			assert.deepEqual(emptied.models, []);
			assert.equal(emptied.autoDiscover, false);
			assert.equal(emptied.preferences, "保留的偏好");

			// JSON 损坏时抛出错误并保留原文件
			writeFileSync(globalPath, "{ invalid json", "utf8");
			assert.throws(() => removeModelFromLayer("openai", "gpt-5", { scope: "global", agentDir }));
			assert.equal(readFileSync(globalPath, "utf8"), "{ invalid json");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("明文密钥只允许写入全局配置，含密钥的文件以 0600 权限写入", () => {
		const root = makeTempDir("pi-fusion-key-");
		try {
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const globalPath = getGlobalConfigPath(agentDir);
			const projectDir = join(root, "workspace");
			mkdirSync(join(projectDir, ".pi"), { recursive: true });

			// 项目层拒绝写入明文密钥，且不产生文件
			assert.throws(
				() =>
					saveConfigPatchToLayer(
						{ classifier: { customEndpoint: { baseUrl: "https://classifier.example.com/v1", apiKey: "sk-test-direct-key" } } },
						{ scope: "project", cwd: projectDir },
					),
				/密钥只能保存在全局配置/,
			);
			assert.equal(existsSync(getProjectConfigPath(projectDir)), false);

			// 全局层写入并设置 0600 权限
			saveConfigPatchToLayer(
				{ classifier: { customEndpoint: { baseUrl: "https://classifier.example.com/v1", apiKey: "sk-test-direct-key" } } },
				{ scope: "global", agentDir },
			);
			if (process.platform !== "win32") {
				assert.equal(statSync(globalPath).mode & 0o777, 0o600);
			}

			// 合并后保留密钥；空字符串清除
			const warnings: string[] = [];
			const merged = mergeAndValidateConfig(
				createDefaultConfig(),
				{ classifier: { customEndpoint: { baseUrl: "https://classifier.example.com/v1", apiKey: "sk-test-direct-key" } } },
				warnings,
			);
			assert.equal(merged.config.classifier.customEndpoint?.apiKey, "sk-test-direct-key");
			const cleared = mergeAndValidateConfig(merged.config, { classifier: { customEndpoint: { apiKey: "" } } }, warnings);
			assert.equal(cleared.config.classifier.customEndpoint?.apiKey, undefined);
			assert.equal(cleared.config.classifier.customEndpoint?.baseUrl, "https://classifier.example.com/v1");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("候选模型数量不设上限：超过 32 个的条目完整保留", () => {
		const models = Array.from({ length: 40 }, (_, i) => ({
			provider: "openai",
			id: `model-${i + 1}`,
			priority: 50,
			costTier: "balanced",
			specialty: "general",
		}));
		const warnings: string[] = [];
		const { config } = mergeAndValidateConfig(createDefaultConfig(), { models }, warnings);
		assert.equal(config.models.length, 40);
		assert.deepEqual(warnings, []);
	});

	it("校验并钳位 health.maxFailoversPerTurn 配置项", () => {
		const base = createDefaultConfig();
		assert.equal(base.health.maxFailoversPerTurn, 3);

		const { config: clampedHigh } = mergeAndValidateConfig(base, { health: { maxFailoversPerTurn: 99 } });
		assert.equal(clampedHigh.health.maxFailoversPerTurn, 10);

		const { config: zero } = mergeAndValidateConfig(base, { health: { maxFailoversPerTurn: 0 } });
		assert.equal(zero.health.maxFailoversPerTurn, 0);
	});
});
