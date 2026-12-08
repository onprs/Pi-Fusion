# Pi-Fusion 架构说明

## 核心机制

Pi-Fusion 通过 `pi.registerVirtualModel` 注册虚拟模型（默认 `router/fusion`）。Pi 在每次请求前调用 `route(request, ctx)`，路由器返回目标物理模型与 `thinkingLevel`，并把路由状态（`FusionRouteState`）交给 Pi 持久化到会话分支的 `pi.virtual-model-state` 条目中。

状态返回约定（与 Pi 语义一致）：

- 返回 `undefined` 或原 `request.state` 引用：保持当前状态，不追加会话条目。
- 返回新对象：Pi 无条件写入新条目。因此只有状态实际变化时才构造新对象。
- `direct` 请求没有状态，返回的状态会被 Pi 忽略。

## 模块职责

| 模块 | 职责 |
|---|---|
| `src/types.ts` | 配置、补丁、路由状态、健康快照与决策输入输出类型 |
| `src/constants.ts` | 默认配置、家族启发式画像、故障识别正则、分类器优先级与别名、各类上限 |
| `src/config.ts` | 默认 / 全局 / 项目三层合并、校验、旧版三档配置迁移、按层写入与按层删除候选模型 |
| `src/health.ts` | 故障分类、冷却表、`1500ms` 防抖去重与指数退避 |
| `src/catalog.ts` | 候选池解析（显式配置或自动发现）、健康过滤、上下文容量守卫 |
| `src/effort.ts` | 按 `thinkingMode`、画像 `effortMap` 与模型能力解析并 Clamp 思考强度 |
| `src/classifier.ts` | 分类器链解析、自定义端点注册、紧凑摘要构造、响应校验、超时与备用链 |
| `src/classifier-transport.ts` | 自定义决策端点的协议实现（System One 原生、Workers AI、OpenAI Decisions），按线格式发送请求并解析答案；按候选地址自动匹配端点根地址 |
| `src/policy.ts` | 轮次步数与连续工具错误统计、Thinking 签名保护、周期复查、切换收益门控 |
| `src/router.ts` | `direct` / `retry` / `continuation` / `user` 四分支路由状态机 |
| `src/labels.ts` | 界面展示文案：开关、运行模式、思考强度模式、成本档位、路由触发类型、端点协议、保存范围与路径缩写 |
| `src/ui.ts` | 状态栏、切换通知、`openTabbedSplitWorkspace` 单栏全宽固定高度横向分区工作台（固定列宽三列对齐、锚定视口滚动、窄屏固定单行说明）与 `selectMenuPanel` 单分区选择面板 |
| `src/commands.ts` | `/fusion`（`/router`）5 分区控制中心（概览 / 策略 / 模型 / 决策 / 健康）、System One 端点配置、模型编辑面板、全部子命令与自动补全 |
| `src/index.ts` | 扩展入口：加载配置、注册虚拟模型与自定义分类器端点、绑定事件与命令 |

## 配置系统

### 加载

`loadFusionRouterConfig` 按 默认配置 < 全局 `~/.pi/agent/fusion-router.json` < 项目 `<cwd>/.pi/fusion-router.json` 的顺序合并，`PI_CODING_AGENT_DIR` 可覆盖全局目录。每层先经过 `migrateLegacyConfig` 转换旧版格式，再由 `mergeAndValidateConfig` 逐字段校验，非法值保留下层结果并记录告警。

合并规则：

- 对象字段逐键合并，标量与普通数组整体替换。
- `models` 按 `provider/id` 合并：已存在的模型只覆盖该层显式写出的字段（例如项目层只写 `enabled: false` 时保留全局画像），新模型追加。
- `classifier.customEndpoint` 为 `null` 时清除下层的自定义端点，`customEndpoint.apiKeyEnv` 为空字符串时清除旧密钥变量名；`defaultModel` 为空字符串时清除默认模型；候选模型的 `defaultThinking` 为 `null` 时清除该字段。
- `autoDiscover`（默认 `true`）只在候选池为空时生效：`models` 非空或 `autoDiscover` 为 `false` 时使用配置列表（手动模式，`isManualPool`），否则由自动发现填充全部已认证物理模型。

### 写入

所有命令与面板通过 `saveConfigPatchToLayer(patch, { scope })` 写入：

1. 读取目标层文件原始 JSON（旧版格式先转换；JSON 损坏时抛出错误并保留原文件）。
2. 将补丁按上述规则合并到该层原始对象，只写入变更字段。
3. 原子写入（临时文件 + `rename`）。
4. `index.ts` 重新执行完整的三层加载并重新注册虚拟模型。

默认写入范围：存在项目配置时写项目层，否则写全局层。候选池处于自动发现状态时修改单个模型，会先把当前发现结果写入配置，保证候选池其余部分不变。

移除候选模型走 `index.ts` 的 `removeModelFromConfig` → `removeModelFromLayer`：只删除目标层级文件中的该条目，不改其他层级与其他字段；该层未定义该模型时不写入并提示切换保存位置。删空时保留 `models: []` 并写入 `autoDiscover: false`，候选池保持为空，不会被自动发现拉回。自动发现状态下移除模型时，把候选池固定为其余模型并关闭自动发现。候选池为空且未开启自动发现时，路由请求直接报错并提示添加模型或开启自动发现。

## 候选池

`buildCandidatePool` 每次路由时构建：

1. 手动模式（`config.models` 非空或 `autoDiscover` 为 `false`）使用配置中 `enabled` 的模型，否则从 `getAvailable()` 自动发现全部物理模型（排除 `pi-virtual`）。候选池不设数量上限。控制中心「模型」分区的「添加模型」列出不在候选池中的已认证物理模型，选中后按家族启发式生成画像并通过 `buildModelChangePatch` 写入（自动发现状态下先写入当前发现结果）；选中模型按 Del 或在编辑面板选择「移除」可删除该模型。
2. 仅保留已认证的物理模型，并用家族启发式补全空的 `specialty` 与上下文参数。
3. 过滤冷却中的模型；全部冷却时保留全量兜底。
4. 按已用 Token 过滤上下文窗口不足的模型；全部不足时保留健康列表交给 Pi 原生 Compaction。
5. 决策候选不设上限：`forDecision` 为全部健康且上下文安全的候选。

## 路由状态机

### 停用

`enabled: false` 时派发默认 / 回退模型，思考强度透传，不调用分类器，不返回状态。

### `direct`

用于 Compaction 摘要等 Agent 循环外调用。跳过分类器，优先当前模型或轻量健康模型，思考强度限制在 `off` / `low`，不返回状态。

### `retry`

Pi 仅在可重试的上游错误（`isRetryableAssistantError`）或上下文溢出 Compaction 之后发起 `retry`。路由器：

1. 用 `request.failed.message` 的 `stopReason` / `errorMessage` 更新健康表。
2. 上下文溢出时保持原模型。
3. 开启 `autoFailover` 时从健康且不在 `attemptedModels` 中的候选里选取下一个模型，触发类型记为 `failover`。

### `continuation`

默认保持当前模型并原样返回 `request.state`。以下情况重新决策：

- 当前模型进入冷却或不再满足上下文容量：直接切换到默认 / 回退模型，触发类型记为 `failover`。
- 本轮尾部连续工具错误达到 `redecideOnConsecutiveToolErrors`。
- 自上次决策起的步数达到 `periodicReviewSteps`。
- `stickyDuringToolLoop` 为 `false`。

`protectThinkingSignature` 开启且本轮已有 thinking 块时，周期复查与非粘性重决策被锁定；连续工具错误仍可触发。原因：Pi 在切换到任何其他模型（即便同一提供商）时会丢弃上一模型的 thinking 块与签名。

重决策后仍需通过切换收益门控（`switch_benefit` 与 `minSwitchBenefitConfidence`）才会实际切换。

### `user`

- 首次决策：调用分类器选择模型与思考强度。
- 后续消息：`redecideOnTaskShift` 关闭时保持当前模型；开启时调用分类器，并经过切换收益门控决定是否切换。
- 仅有 1 个可用候选时跳过分类器。
- 分类器不可用、超时或置信度不足时回退到当前健康模型或默认模型，触发类型记为 `fallback`。
- `observe` 模式记录分类器推荐，实际派发默认模型。

## 健康管理

`classifyModelFailure` 将错误分为 `rate_limit`、`unavailable`、`timeout`、`network`、`auth`、`missing`、`parameter`、`context_overflow`、`aborted`、`unknown`：

- `aborted` 与 `context_overflow` 不冷却。
- `unknown` 仅在 `isRetryableAssistantError` 判定为可重试时冷却。
- 冷却时长按连续失败次数指数退避，上限 `maxCooldownSeconds`；认证类错误直接采用上限。
- 同一模型同类错误在 `1500ms` 内只记录一次（`message_end` 与 `retry` 可能重复上报）。
- 成功响应立即清除冷却记录。

## 决策分类器

### 分类器链顺序

1. 自定义端点（`provider` 为 `auto`、`custom` 或与端点 `providerId` 相同时）。
2. 显式配置的 `provider/model`（支持旧版别名映射）。
3. `classifier.fallbackChain`。
4. 内置优先列表 `AUTO_CLASSIFIER_PRECEDENCE`。
5. 其余所有可用的 `type: "classifier"` 模型。

`runClassifierDecision` 依次尝试，每个分类器独立超时；响应中的选项必须属于已声明候选且置信度在 `[0, 1]` 内，否则尝试下一个。全部失败时返回 `undefined`，路由器回退，不抛异常。

### 自定义端点

`resolveCustomClassifierTarget` 解析 `customEndpoint`（`importFromPiClassifier` 时只读读取全局 `settings.json` 的 `classifier.baseUrl` / `classifier.model`），`registerCustomClassifierEndpoint` 以 `pi.registerProvider` 注册 `type: "classifier"` 模型，并在注册配置中提供各协议的 `classifiers` 实现（`src/classifier-transport.ts`）。Pi 运行时只为内置提供商或注册配置带 `classifiers` 的提供商启用 `classify`，缺少时调用返回 `Provider … does not support classification`。协议实现不引用 `@earendil-works/pi-ai/api/*`：Pi 扩展加载器只解析带别名的依赖入口，npm 安装布局下该子路径无法解析。密钥解析顺序：Pi `/login` 为该提供商保存的凭据 > `customEndpoint.apiKey`（明文，仅全局配置）> `$apiKeyEnv` > 已设置的 `CLASSIFIER_API_KEY` > 已设置的 `TYPESAFE_API_KEY` > `$CLASSIFIER_API_KEY`。

端点地址自动匹配（`src/classifier-transport.ts`）：填写 API 根地址或完整端点地址都能命中，不匹配具体路径内容。请求先发往协议约定路径 `{baseUrl}/{协议路径}`（System One 为 `systemone`，Workers AI 为 `run`，OpenAI Decisions 为 `decisions`）；该地址返回 404 或 405 时依次改用上级目录的约定路径与填写地址本身。命中后把根地址写入模块级 `resolvedRootCache`（键为协议 + 填写地址），后续请求直接复用；已缓存的根地址再次返回 404 或 405 时清除缓存并重新匹配。鉴权失败、超时、取消与响应解析错误不触发切换。`requestSystemOneModels` 使用同一套候选：`{baseUrl}/systemone/models`、上级目录的 `systemone/models`、`{baseUrl}/models`。`resolveClassifierApiKeyEnv` 解析环境变量名及其是否已设置，`resolveClassifierApiKeyValue` 给出直接请求用的密钥值。含明文密钥的配置文件以 0600 权限写入，`saveConfigPatchToLayer` 在项目层拒绝明文密钥。端点被清除或更换 `providerId` 时，`index.ts` 调用 `pi.unregisterProvider` 注销旧注册。

控制中心「决策」分区的端点字段直接写入 `classifier.customEndpoint` 与 `classifier.model`，并把 `classifier.provider` 置为 `auto`，使自定义端点在链中优先。端点协议为 `typesafe-system-one` 时，`listSystemOneModels` 通过 `requestSystemOneModels` 读取 `{ data: [{ id }] }` 形式的模型列表；请求失败、响应格式不符或协议不是 System One 时回退到手动输入。`probeClassifier` 向单个决策模型发送最小 `bool` 问题验证连通性，永不抛异常。端点配置变更后先调用 `ctx.modelRegistry.refresh({ allowNetwork: false })` 再解析分类器链，避免读到旧的可用状态。

### 提问结构

每次决策发送紧凑摘要（最近用户请求、轮次步数、连续工具错误、当前模型），不发送系统提示词与大段工具输出。问题包括：

- `model`：候选模型 `provider/id` 选项，附画像描述。
- `effort`：`config.efforts` 中的思考强度标签。
- `switch_benefit`（已有健康当前模型时）：`hold` / `upgrade_quality` / `optimize_speed_cost`。

## 扩展开发说明

- 新增配置字段：在 `types.ts` 声明类型与补丁类型，在 `constants.ts` 提供默认值，在 `mergeAndValidateConfig` 增加校验；候选模型画像字段还需加入 `PROFILE_OVERRIDE_FIELDS`。
- 新增命令或界面：在 `commands.ts` 中通过 `applyConfigPatch` 写入，只传递变更字段，同步放入 `/fusion` 控制中心（`openFusionHub`）并补充自动补全项。面板内保存省略 `describe` 参数（静默保存，由界面就地反馈），命令行子命令保留保存提示。
- 自定义 TUI 组件：仅在 `ctx.mode === "tui"` 时调用 `ctx.ui.custom()`，其余交互模式回退至 `ctx.ui.select()`；组件内部一律使用 `custom` 回调注入的 `theme` 参数，避免依赖模块级全局主题实例。
- 修改路由分支：保持“状态未变化时返回原引用”的约束，并在 `test/router.test.ts` 覆盖对应分支。
- 所有文件读写测试必须使用 `os.tmpdir()` 下的临时目录，并通过 `PI_CODING_AGENT_DIR` 隔离全局配置。
