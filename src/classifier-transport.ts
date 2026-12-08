import type {
	ClassifierAnswer,
	ClassifierApi,
	ClassifierContext,
	ClassifierModel,
	ClassifierOptions,
	ClassifierQuestion,
	ClassifierResult,
	ProviderClassifier,
	Usage,
} from "@earendil-works/pi-ai";

/**
 * 自定义决策端点的协议实现，按 ClassifierApi 索引。
 *
 * Pi 的扩展加载器只解析带别名的依赖入口（`@earendil-works/pi-ai`、`@earendil-works/pi-ai/compat` 等），
 * `@earendil-works/pi-ai/api/*` 子路径在 npm 安装布局下无法解析，因此自定义端点的 classify 由本模块
 * 按各协议线格式直接实现。线格式与 pi-ai 内置实现一致：System One 原生、Workers AI REST、OpenAI Decisions。
 *
 * 端点地址自动匹配：用户填写 API 根地址或完整端点地址都能命中。请求先发往协议约定路径
 * （`{baseUrl}/{协议路径}`），该地址返回 404/405 时依次改用上级目录的约定路径与填写地址本身，
 * 命中后缓存根地址，后续请求直接复用。
 */
export const CUSTOM_CLASSIFIER_IMPLEMENTATIONS: Partial<Record<ClassifierApi, ProviderClassifier>> = {
	"typesafe-system-one": { classify: classifySystemOne },
	"cloudflare-workers-ai-system-one": { classify: classifyCloudflareSystemOne },
	"openai-decisions": { classify: classifyOpenAIDecisions },
};

/** 错误信息中保留的响应正文最大字符数 */
const MAX_ERROR_BODY_CHARS = 300;

/** 端点 HTTP 错误：保留状态码，用于判断该地址是否存在对应路由 */
class ClassifierHttpError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "ClassifierHttpError";
		this.status = status;
	}
}

/** 404 与 405 表示该地址没有对应路由，可以改用下一个候选地址 */
function isMissingRouteError(error: unknown): boolean {
	return error instanceof ClassifierHttpError && (error.status === 404 || error.status === 405);
}

/** 已命中的端点根地址缓存：键为 协议 + 用户填写的地址 */
const resolvedRootCache = new Map<string, string>();

/** 清空端点根地址缓存（测试用） */
export function resetClassifierEndpointCache(): void {
	resolvedRootCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredNumber(label: string, value: unknown, what: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new Error(`${label} returned invalid ${what}`);
	}
	return value;
}

function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 解析服务端上报的 token 用量；自定义端点没有目录价格，成本记为 0 */
function parseUsage(value: unknown): Usage | undefined {
	if (!isRecord(value) || (value.input_tokens === undefined && value.output_tokens === undefined)) return undefined;
	const input = tokenCount(value.input_tokens);
	const output = tokenCount(value.output_tokens);
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function baseResult(model: ClassifierModel<ClassifierApi>): ClassifierResult {
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		answers: {},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** 失败时返回错误结果而非抛异常，调用方按 stopReason 判断 */
function failureResult(
	model: ClassifierModel<ClassifierApi>,
	error: unknown,
	options?: ClassifierOptions,
): ClassifierResult {
	const result = baseResult(model);
	result.stopReason = options?.signal?.aborted ? "aborted" : "error";
	result.errorMessage = error instanceof Error ? error.message : String(error);
	return result;
}

function joinUrl(baseUrl: string, path: string): string {
	const base = baseUrl.replace(/\/+$/u, "");
	// 空路径表示把填写地址本身当作端点，保持原样以免末尾斜杠改变路由匹配
	return path ? new URL(path, `${base}/`).toString() : base;
}

/** 端点候选地址及其所属根地址 */
interface EndpointCandidate {
	/** 命中的根地址：同一根地址下的其他资源路径可直接复用 */
	root: string;
	url: string;
}

/** 填写地址及其上级目录，作为端点根地址候选 */
function endpointRootCandidates(baseUrl: string): string[] {
	const base = baseUrl.replace(/\/+$/u, "");
	const roots = [base];
	try {
		const url = new URL(base);
		const pathname = url.pathname.replace(/\/+$/u, "");
		if (!pathname) return roots;
		url.pathname = pathname.slice(0, pathname.lastIndexOf("/"));
		url.search = "";
		url.hash = "";
		const parent = url.toString().replace(/\/+$/u, "");
		if (parent && parent !== base) roots.push(parent);
	} catch {
		// 非法地址只尝试原地址
	}
	return roots;
}

/**
 * 端点候选地址：协议约定路径、上级目录的约定路径、把填写地址直接当作端点。
 * 不匹配具体路径内容，填写 API 根地址与完整端点地址都能覆盖。
 */
function endpointCandidates(baseUrl: string, path: string, asIsPath: string): EndpointCandidate[] {
	const roots = endpointRootCandidates(baseUrl);
	const base = roots[0] ?? baseUrl.replace(/\/+$/u, "");
	const parent = roots[1];
	const candidates: EndpointCandidate[] = [{ root: base, url: joinUrl(base, path) }];
	if (parent) candidates.push({ root: parent, url: joinUrl(parent, path) });
	const asIs: EndpointCandidate = { root: base, url: joinUrl(base, asIsPath) };
	if (!candidates.some((candidate) => candidate.url === asIs.url)) candidates.push(asIs);
	return candidates;
}

/**
 * 按候选地址依次请求：当前地址返回 404/405 时改用下一个，命中后缓存根地址。
 * 其余错误（鉴权失败、超时、取消、响应异常）原样抛出，不触发切换。
 */
async function requestWithEndpointFallback<T>(params: {
	api: string;
	baseUrl: string;
	path: string;
	/** 把填写地址直接当作端点时使用的路径；为空表示按填写地址原样请求 */
	asIsPath?: string;
	send: (url: string) => Promise<T>;
}): Promise<T> {
	const key = `${params.api}\n${params.baseUrl}`;
	const cachedRoot = resolvedRootCache.get(key);
	const candidates = endpointCandidates(params.baseUrl, params.path, params.asIsPath ?? "");
	const ordered = cachedRoot
		? [...candidates.filter((candidate) => candidate.root === cachedRoot), ...candidates.filter((candidate) => candidate.root !== cachedRoot)]
		: candidates;

	let lastError: unknown;
	for (const candidate of ordered) {
		try {
			const result = await params.send(candidate.url);
			resolvedRootCache.set(key, candidate.root);
			return result;
		} catch (error) {
			if (!isMissingRouteError(error)) throw error;
			resolvedRootCache.delete(key);
			lastError = error;
		}
	}
	throw lastError ?? new Error(`没有可用的决策端点地址: ${params.baseUrl}`);
}

/** 发送一次带 Bearer 鉴权的 JSON 分类请求；非 2xx 时抛出包含状态码与响应正文的错误 */
async function postClassifierJson(params: {
	label: string;
	model: ClassifierModel<ClassifierApi>;
	url: string;
	body: unknown;
	options?: ClassifierOptions;
}): Promise<unknown> {
	const { label, model, url, body, options } = params;
	const apiKey = options?.apiKey;
	if (!apiKey) throw new Error(`No API key for provider: ${model.provider}`);

	const headers = new Headers({ authorization: `Bearer ${apiKey}`, "content-type": "application/json" });
	for (const [key, value] of Object.entries(options?.headers ?? {})) {
		if (value !== null) headers.set(key, value);
	}

	const timeoutSignal = options?.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
	const signal = options?.signal && timeoutSignal
		? AbortSignal.any([options.signal, timeoutSignal])
		: (options?.signal ?? timeoutSignal);

	const fetchImpl = options?.fetch ?? globalThis.fetch;
	const response = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal });
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		const detail = text.trim() ? `: ${text.trim().slice(0, MAX_ERROR_BODY_CHARS)}` : "";
		throw new ClassifierHttpError(`${label} returned ${response.status}${detail}`, response.status);
	}
	return await response.json();
}

function assertNoImages(context: ClassifierContext): void {
	if (context.images?.length) throw new Error("自定义决策端点不支持图片输入");
}

// ───────────────────────── System One 协议（TypeSafe 原生与 Workers AI） ─────────────────────────

interface SystemOneTransport {
	api: "typesafe-system-one" | "cloudflare-workers-ai-system-one";
	label: string;
	path: string;
	payload: (modelId: string, wire: { state: ClassifierContext["state"]; questions: Record<string, unknown> }) => unknown;
	output: (body: unknown) => Record<string, unknown>;
}

/** 公开的 bool 问题在线格式中写作 noul */
function systemOneWireQuestions(questions: Record<string, ClassifierQuestion>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(questions).map(([id, question]) => [
			id,
			question.type === "bool" ? { ...question, type: "noul" } : question,
		]),
	);
}

function parseSystemOneAnswers(
	label: string,
	value: unknown,
	context: ClassifierContext,
): Record<string, ClassifierAnswer> {
	if (!isRecord(value)) throw new Error(`${label} returned an unexpected response`);
	return Object.fromEntries(
		Object.entries(context.questions).map(([id, question]) => {
			const answer = value[id];
			if (!isRecord(answer)) throw new Error(`${label} did not return an answer for ${id}`);

			if (question.type === "choice") {
				if (answer.type !== "choice" || typeof answer.choice !== "string") {
					throw new Error(`${label} did not return a choice answer for ${id}`);
				}
				if (!isRecord(answer.probabilities)) {
					throw new Error(`${label} returned invalid probabilities for ${id}`);
				}
				return [
					id,
					{
						type: "choice",
						choice: answer.choice,
						probabilities: Object.fromEntries(
							Object.entries(answer.probabilities).map(([key, probability]) => [
								key,
								requiredNumber(label, probability, `probability for ${id}.${key}`),
							]),
						),
						confidence: requiredNumber(label, answer.confidence, `confidence for ${id}`),
					},
				];
			}

			if (question.type === "score") {
				if (answer.type !== "score") throw new Error(`${label} did not return a score answer for ${id}`);
				return [
					id,
					{
						type: "score",
						score: requiredNumber(label, answer.score, `score for ${id}`),
						confidence: requiredNumber(label, answer.confidence, `confidence for ${id}`),
					},
				];
			}

			if (answer.type !== "noul") throw new Error(`${label} did not return a bool answer for ${id}`);
			return [id, { type: "bool", probability: requiredNumber(label, answer.noul, `probability for ${id}`) }];
		}),
	);
}

async function classifyViaSystemOne(
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	options: ClassifierOptions | undefined,
	transport: SystemOneTransport,
): Promise<ClassifierResult> {
	const output = baseResult(model);
	try {
		if (model.api !== transport.api) throw new Error(`Unsupported classifier API: ${model.api}`);
		assertNoImages(context);
		const wire = { state: context.state, questions: systemOneWireQuestions(context.questions) };
		const body = await requestWithEndpointFallback({
			api: transport.api,
			baseUrl: model.baseUrl,
			path: transport.path,
			send: (url) => postClassifierJson({
				label: transport.label,
				model,
				url,
				body: transport.payload(model.id, wire),
				options,
			}),
		});
		const result = transport.output(body);
		const usage = parseUsage(result.usage);
		if (usage) output.usage = usage;
		output.answers = parseSystemOneAnswers(transport.label, result.answers, context);
		return output;
	} catch (error) {
		return failureResult(model, error, options);
	}
}

const TYPESAFE_SYSTEM_ONE_TRANSPORT: SystemOneTransport = {
	api: "typesafe-system-one",
	label: "System One API",
	path: "systemone",
	payload: (modelId, wire) => ({ model: modelId, ...wire }),
	output: (body) => {
		if (!isRecord(body)) throw new Error("System One API returned an unexpected response");
		return body;
	},
};

const CLOUDFLARE_SYSTEM_ONE_TRANSPORT: SystemOneTransport = {
	api: "cloudflare-workers-ai-system-one",
	label: "Cloudflare Workers AI",
	path: "run",
	payload: (modelId, wire) => ({ model: modelId, input: wire }),
	output: (body) => {
		if (!isRecord(body)) throw new Error("Cloudflare Workers AI returned an unexpected response");
		if (body.success === false) {
			const messages = Array.isArray(body.errors)
				? body.errors
					.map((entry) => (isRecord(entry) && typeof entry.message === "string" ? entry.message : undefined))
					.filter((message): message is string => message !== undefined)
				: [];
			throw new Error(messages.length > 0 ? `Cloudflare Workers AI error: ${messages.join("; ")}` : "Cloudflare Workers AI request failed");
		}
		const result = body.result;
		if (!isRecord(result)) throw new Error("Cloudflare Workers AI returned an unexpected response");
		// 第三方模型附带运行记录：{ success, result: { state: "Completed", result: { answers, usage } } }
		if ("answers" in result) return result;
		if (result.state !== "Completed") {
			throw new Error(`Cloudflare Workers AI run did not complete (state: ${String(result.state)})`);
		}
		if (!isRecord(result.result)) throw new Error("Cloudflare Workers AI returned an unexpected response");
		return result.result;
	},
};

/**
 * 按候选地址请求 System One 模型列表：路由不存在时改用下一个候选地址，
 * 其余失败返回 undefined，由调用方回退到手动输入。命中后缓存根地址供分类请求复用。
 */
export async function requestSystemOneModels(params: {
	baseUrl: string;
	apiKey?: string;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
}): Promise<unknown | undefined> {
	const base = params.baseUrl.trim().replace(/\/+$/u, "");
	if (!base) return undefined;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? 4000);
	try {
		return await requestWithEndpointFallback({
			api: "typesafe-system-one",
			baseUrl: base,
			path: "systemone/models",
			asIsPath: "models",
			send: async (url) => {
				const response = await (params.fetchImpl ?? globalThis.fetch)(url, {
					headers: params.apiKey ? { Authorization: `Bearer ${params.apiKey}` } : {},
					signal: controller.signal,
				});
				if (response.ok) return await response.json();
				if (response.status === 404 || response.status === 405) {
					throw new ClassifierHttpError(`System One models returned ${response.status}`, response.status);
				}
				throw new Error(`System One models returned ${response.status}`);
			},
		});
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

/** TypeSafe 原生 System One 协议：POST {baseUrl}/systemone */
function classifySystemOne(
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	options?: ClassifierOptions,
): Promise<ClassifierResult> {
	return classifyViaSystemOne(model, context, options, TYPESAFE_SYSTEM_ONE_TRANSPORT);
}

/** Workers AI REST 上的 System One 模型：POST {baseUrl}/run */
function classifyCloudflareSystemOne(
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	options?: ClassifierOptions,
): Promise<ClassifierResult> {
	return classifyViaSystemOne(model, context, options, CLOUDFLARE_SYSTEM_ONE_TRANSPORT);
}

// ───────────────────────── OpenAI Decisions 协议 ─────────────────────────

const OPENAI_DECISIONS_LABEL = "OpenAI Decisions";

function predicateInstructions(question: Extract<ClassifierQuestion, { type: "bool" }>): string {
	const meanings = [
		question.criteria.true ? `True means: ${question.criteria.true}` : "",
		question.criteria.false ? `False means: ${question.criteria.false}` : "",
	].filter(Boolean);
	return meanings.length > 0 ? `${question.instructions}\n\n${meanings.join("\n")}` : question.instructions;
}

function decisionsWireQuestion(name: string, question: ClassifierQuestion): Record<string, unknown> {
	if (question.type === "choice") {
		return {
			type: "choice",
			name,
			instructions: question.instructions,
			choices: Object.entries(question.criteria).map(([value, description]) =>
				description ? { value, description } : { value },
			),
		};
	}
	if (question.type === "score") {
		return {
			type: "score",
			name,
			instructions: question.instructions,
			levels: question.criteria.map((label) => ({ label })),
		};
	}
	return { type: "predicate", name, instructions: predicateInstructions(question) };
}

function parseDecisionsAnswers(value: unknown, context: ClassifierContext): Record<string, ClassifierAnswer> {
	if (!Array.isArray(value)) throw new Error(`${OPENAI_DECISIONS_LABEL} returned an unexpected response`);
	const byName = new Map<string, Record<string, unknown>>();
	for (const answer of value) {
		if (isRecord(answer) && typeof answer.name === "string") byName.set(answer.name, answer);
	}

	return Object.fromEntries(
		Object.entries(context.questions).map(([id, question]) => {
			const answer = byName.get(id);
			if (!answer) throw new Error(`${OPENAI_DECISIONS_LABEL} did not return an answer for ${id}`);
			if (answer.type === "refusal") throw new Error(`${OPENAI_DECISIONS_LABEL} refused to answer ${id}`);

			if (question.type === "choice") {
				if (answer.type !== "choice" || typeof answer.choice !== "string") {
					throw new Error(`${OPENAI_DECISIONS_LABEL} did not return a choice answer for ${id}`);
				}
				if (!Array.isArray(answer.probabilities)) {
					throw new Error(`${OPENAI_DECISIONS_LABEL} returned invalid probabilities for ${id}`);
				}
				return [
					id,
					{
						type: "choice",
						choice: answer.choice,
						probabilities: Object.fromEntries(
							answer.probabilities.map((entry) => {
								if (!isRecord(entry) || typeof entry.value !== "string") {
									throw new Error(`${OPENAI_DECISIONS_LABEL} returned invalid probabilities for ${id}`);
								}
								return [
									entry.value,
									requiredNumber(OPENAI_DECISIONS_LABEL, entry.probability, `probability for ${id}.${entry.value}`),
								];
							}),
						),
						confidence: requiredNumber(OPENAI_DECISIONS_LABEL, answer.confidence, `confidence for ${id}`),
					},
				];
			}

			if (question.type === "score") {
				if (answer.type !== "score") {
					throw new Error(`${OPENAI_DECISIONS_LABEL} did not return a score answer for ${id}`);
				}
				return [
					id,
					{
						type: "score",
						score: requiredNumber(OPENAI_DECISIONS_LABEL, answer.score, `score for ${id}`),
						confidence: requiredNumber(OPENAI_DECISIONS_LABEL, answer.confidence, `confidence for ${id}`),
					},
				];
			}

			if (answer.type !== "predicate") {
				throw new Error(`${OPENAI_DECISIONS_LABEL} did not return a predicate answer for ${id}`);
			}
			return [
				id,
				{
					type: "bool",
					probability: requiredNumber(OPENAI_DECISIONS_LABEL, answer.probability, `probability for ${id}`),
				},
			];
		}),
	);
}

/** OpenAI Decisions 协议：POST {baseUrl}/decisions */
async function classifyOpenAIDecisions(
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	options?: ClassifierOptions,
): Promise<ClassifierResult> {
	const output = baseResult(model);
	try {
		if (model.api !== "openai-decisions") throw new Error(`Unsupported classifier API: ${model.api}`);
		assertNoImages(context);
		const body = await requestWithEndpointFallback({
			api: "openai-decisions",
			baseUrl: model.baseUrl,
			path: "decisions",
			send: (url) => postClassifierJson({
				label: OPENAI_DECISIONS_LABEL,
				model,
				url,
				body: {
					model: model.id,
					input: JSON.stringify(context.state),
					questions: Object.entries(context.questions).map(([id, question]) => decisionsWireQuestion(id, question)),
				},
				options,
			}),
		});
		if (!isRecord(body)) throw new Error(`${OPENAI_DECISIONS_LABEL} returned an unexpected response`);
		const usage = parseUsage(body.usage);
		if (usage) output.usage = usage;
		output.answers = parseDecisionsAnswers(body.answers, context);
		return output;
	} catch (error) {
		return failureResult(model, error, options);
	}
}
