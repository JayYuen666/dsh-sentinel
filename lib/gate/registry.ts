// lib/gate/registry.ts —— pnpm 预检的 lockfile 解析与 registry 核对。
//
// 预检只回答一个问题：**这份 lockfile 的直接依赖，在当前 registry 上还解析得出来吗？**
// 它不判断版本是否安全，也不替代真正的 `pnpm install`；它只是把“依赖不存在 / 私有源不可见 /
// registry 不可达”从“代码失败”里分出来，避免模型去修一个还没装好的环境。
//
// 解析范围刻意收窄到 `importers.".".dependencies / devDependencies / optionalDependencies`：
// 直接依赖足以证明 lockfile 与 registry 的基本一致性，全量 `packages` 会把传递依赖也拖进来，
// 让一次预检变成几十上百个网络请求。

import { readFileSync } from "node:fs";

/** lockfile 里一条可去 registry 核对的直接依赖。 */
export interface LockfileDependency {
  readonly name: string;
  readonly version: string;
}

/** 单包查询的结论。 */
export type RegistryLookupStatus =
  | { readonly kind: "resolved" }
  | { readonly kind: "missing"; readonly name: string; readonly version: string }
  | { readonly kind: "unavailable"; readonly detail: string }
  | { readonly kind: "unchecked"; readonly detail: string }
  | { readonly kind: "aborted" };

/** 一次批量核对的结论。 */
export type RegistryCheckStatus =
  | { readonly kind: "ok" }
  | { readonly kind: "missing"; readonly dependency: LockfileDependency }
  | { readonly kind: "unavailable"; readonly detail: string }
  | { readonly kind: "unchecked"; readonly detail: string }
  | { readonly kind: "aborted" };

/** registry 查询的注入面；测试用假 fetch / 假 registry。 */
export interface RegistryLookupOptions {
  readonly registry?: string | undefined;
  readonly projectRoot?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/** 批量核对选项。 */
export interface RegistryCheckOptions extends RegistryLookupOptions {
  readonly concurrency?: number;
}

const DEFAULT_REGISTRY = "https://registry.npmjs.org/";
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_CONCURRENCY = 6;
const MAX_CONCURRENCY = 12;
const DEP_SECTIONS: ReadonlySet<string> = new Set([
  "dependencies",
  "devDependencies",
  "optionalDependencies",
]);
const LINE_SPLIT = /\r?\n/u;
const IMPORTERS_LINE = /^importers:\s*$/u;
const VERSION_PREFIX = /^version:\s*/u;
const TRAILING_COLON = /:\s*$/u;
const INLINE_HEAD = /^[A-Za-z][A-Za-z0-9]*:\s*\{/u;
const HASH_COMMENT = /\s+#.*$/u;
const PEER_SUFFIX = /\(.*$/u;
/** registry 版本文本：只有纯 semver 才去查；npm:、git+ssh:、github.com/... 等别名都不算。 */
const REGISTRY_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u;

/** 去掉 YAML 标量的引号；只处理 lockfile 里会出现的单/双引号形状。 */
function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      // 首尾都是双引号时，合法 JSON 只能是字符串；非字符串形状由 catch 覆盖。
      return String(JSON.parse(value));
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * 把 lockfile 的 version 字段折成 registry 版本。
 *
 * pnpm 的 version 可能带 peer 后缀（`1.2.3(@scope/peer@4.0.0)`）；link/file/workspace
 * 这类不是 registry 包，返回 `undefined`，预检直接跳过。
 */
function registryVersionOf(raw: string): string | undefined {
  const value = unquote(raw).replace(HASH_COMMENT, "").trim().replace(PEER_SUFFIX, "");
  return REGISTRY_VERSION.test(value) ? value : undefined;
}

/** 行级状态机的可变状态；拆出来让每个分支的职责保持单一。 */
interface ImporterState {
  readonly importers: Map<string, LockfileDependency[]>;
  inImporters: boolean;
  importer: string | undefined;
  /** 当前 importer 的依赖表：打开 importer 时与 Map 里那一份同引用。 */
  deps: LockfileDependency[];
  inDependencySection: boolean;
  name: string | undefined;
}

/** 把 dependencies: {a: 1.0.0, b: 2.0.0} 这种行内段并进当前 importer。 */
function appendInlineDependencies(deps: LockfileDependency[], entries: string): void {
  for (const entry of entries.split(",")) {
    const at = entry.indexOf(":");
    if (at !== -1) {
      const name = unquote(entry.slice(0, at));
      const version = registryVersionOf(entry.slice(at + 1));
      if (name.length > 0 && version !== undefined) {
        deps.push({ name, version });
      }
    }
  }
}

/** 4 空格缩进的一段：块状依赖段开头，或 `dependencies: {a: 1.0.0}` 的行内段。 */
function consumeSectionLine(state: ImporterState, trimmed: string): void {
  state.name = undefined;
  const section = trimmed.replace(TRAILING_COLON, "");
  if (DEP_SECTIONS.has(section)) {
    state.inDependencySection = true;
    return;
  }
  const inline = INLINE_HEAD.test(trimmed);
  const inlineName = inline ? trimmed.slice(0, trimmed.indexOf(":")) : "";
  state.inDependencySection = false;
  if (DEP_SECTIONS.has(inlineName)) {
    appendInlineDependencies(
      state.deps,
      trimmed.slice(trimmed.indexOf("{") + 1, trimmed.lastIndexOf("}")),
    );
  }
}

/**
 * 消费一行 lockfile 文本。
 *
 * 只认 `importers:` 段的固定缩进：2 空格是 importer，4 空格是依赖段，6 空格是包名，
 * 8 空格的 `version:` 是解析结果。陌生形状直接忽略，不猜。
 */
// oxlint-disable-next-line sonarjs/cognitive-complexity -- lockfile 行级状态机；拆成多个函数会把“缩进 + 当前段”的上下文拆散
function consumeImporterLine(state: ImporterState, line: string): void {
  if (line.length === 0 || line.trimStart().startsWith("#")) {
    return;
  }
  // 只有空白的行不结束所在段：YAML 里空行不是结构。
  if (line.trim().length === 0) {
    return;
  }
  if (!line.startsWith(" ")) {
    state.name = undefined;
    state.inImporters = IMPORTERS_LINE.test(line);
    state.importer = undefined;
    state.inDependencySection = false;
    return;
  }
  if (!state.inImporters) {
    return;
  }
  const indent = line.length - line.trimStart().length;
  const trimmed = line.trim();
  if (indent === 2 && trimmed.endsWith(":")) {
    state.name = undefined;
    state.importer = unquote(trimmed.slice(0, -1));
    const existing = state.importers.get(state.importer);
    if (existing === undefined) {
      const deps: LockfileDependency[] = [];
      state.importers.set(state.importer, deps);
      state.deps = deps;
    } else {
      state.deps = existing;
    }
    state.inDependencySection = false;
    return;
  }
  if (state.importer === undefined) {
    return;
  }
  if (indent === 4) {
    consumeSectionLine(state, trimmed);
    return;
  }
  if (!state.inDependencySection) {
    return;
  }
  if (indent === 6 && trimmed.endsWith(":")) {
    state.name = unquote(trimmed.slice(0, -1));
    return;
  }
  if (indent === 8 && state.name !== undefined && VERSION_PREFIX.test(trimmed)) {
    const version = registryVersionOf(trimmed.slice("version:".length));
    const deps = state.importers.get(state.importer);
    if (version !== undefined && deps !== undefined) {
      deps.push({ name: state.name, version });
    }
    state.name = undefined;
  }
}

/** 从状态里取根 importer 的依赖；没有 `.` 就返回 `undefined`（不拿别的 workspace 顶替）。 */
function rootDependenciesOf(state: ImporterState): readonly LockfileDependency[] | undefined {
  return state.importers.get(".");
}

/**
 * 读 `pnpm-lock.yaml` 的根 importer 直接依赖。
 *
 * 返回 `undefined` 表示“读不到或没有可用的 importer 信息”，调用方应退回原来的
 * “有 lockfile 但没 node_modules”判断；返回空数组表示“根 importer 确实没有 registry
 * 依赖”，这时不需要安装也能跑，预检放行。
 */
const NO_DEPENDENCIES: readonly LockfileDependency[] | undefined = undefined;

export function readDirectDependencies(
  lockfilePath: string,
): readonly LockfileDependency[] | undefined {
  try {
    const state: ImporterState = {
      importers: new Map(),
      inImporters: false,
      importer: undefined,
      deps: [],
      inDependencySection: false,
      name: undefined,
    };
    for (const line of readFileSync(lockfilePath, "utf8").split(LINE_SPLIT)) {
      consumeImporterLine(state, line);
    }
    return rootDependenciesOf(state);
  } catch {
    // lockfile 不存在（ENOENT）/ 权限不足 / 内容损坏都表示“读不到依赖信息”，
    // 由调用方退回未核对；这里区分具体 errno 不会改变下游结论。
    return NO_DEPENDENCIES;
  }
}

/** 只接受 http/https 的 registry；坏值回退宿主给的默认。 */
function normalizedRegistry(raw: string | undefined, fallback: string): string {
  if (raw === undefined) {
    return fallback;
  }
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : fallback;
  } catch {
    return fallback;
  }
}

/** 读项目 .npmrc 的正文；没有这份文件时回 null。 */
function npmrcTextOf(projectRoot: string): string | null {
  try {
    return readFileSync(`${projectRoot}/.npmrc`, "utf8");
  } catch {
    return null;
  }
}

/** 一行 .npmrc 的键值；空行、注释与坏行回 null。 */
function npmrcEntryOf(line: string): readonly [key: string, value: string] | null {
  const trimmed = line.trim();
  const at = trimmed.indexOf("=");
  if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith(";") || at <= 0) {
    return null;
  }
  const key = trimmed.slice(0, at).trim();
  const value = trimmed.slice(at + 1).trim();
  return key.length > 0 && value.length > 0 ? [key, unquote(value)] : null;
}

/** 读项目 .npmrc 的 registry 配置：registry=... 与 @scope:registry=...。 */
function npmrcRegistries(projectRoot: string | undefined): ReadonlyMap<string, string> | undefined {
  let found: Map<string, string> | undefined;
  if (projectRoot !== undefined) {
    const text = npmrcTextOf(projectRoot);
    if (text !== null) {
      found = new Map<string, string>();
      for (const line of text.split(LINE_SPLIT)) {
        const entry = npmrcEntryOf(line);
        if (entry !== null) {
          found.set(entry[0], entry[1]);
        }
      }
    }
  }
  return found;
}

/** 一次 registry 解析的上下文：环境变量与项目 .npmrc 在批量入口只取一次。 */
interface RegistryContext {
  readonly env: NodeJS.ProcessEnv;
  readonly npmrc: ReadonlyMap<string, string> | undefined;
}

function registryContextOf(projectRoot: string | undefined): RegistryContext {
  return { env: process.env, npmrc: npmrcRegistries(projectRoot) };
}

/** 显式 registry 不走解析：不读 .npmrc，免得给预检多一次无关的磁盘读取。 */
function registryContextFor(options: RegistryLookupOptions): RegistryContext {
  return options.registry === undefined
    ? registryContextOf(options.projectRoot)
    : { env: process.env, npmrc: undefined };
}

/** registry 根地址：环境变量优先，其次项目 .npmrc，最后公开 npm。 */
function baseUrlOf(env: NodeJS.ProcessEnv, npmrc: ReadonlyMap<string, string> | undefined): string {
  const fromEnv = env["npm_config_registry"] ?? env["NPM_CONFIG_REGISTRY"] ?? env["PNPM_REGISTRY"];
  if (fromEnv !== undefined) {
    return normalizedRegistry(fromEnv, DEFAULT_REGISTRY);
  }
  return normalizedRegistry(npmrc?.get("registry"), DEFAULT_REGISTRY);
}

/** registry 根地址：环境变量优先，其次项目 .npmrc，最后公开 npm。 */
export function registryBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  projectRoot?: string,
): string {
  return baseUrlOf(env, npmrcRegistries(projectRoot));
}

/** 按包名选 registry：@scope:registry 优先，其次默认源，最后公开 npm。 */
function registryForPackageOf(name: string, context: RegistryContext): string {
  const { env, npmrc } = context;
  if (name.startsWith("@") && name.includes("/")) {
    const key = `${name.slice(0, name.indexOf("/"))}:registry`;
    const fromNpmrc = npmrc?.get(key);
    if (fromNpmrc !== undefined) {
      return normalizedRegistry(fromNpmrc, baseUrlOf(env, npmrc));
    }
    const fromEnv = env[`npm_config_${key}`] ?? env[`NPM_CONFIG_${key}`];
    if (fromEnv !== undefined) {
      return normalizedRegistry(fromEnv, baseUrlOf(env, npmrc));
    }
  }
  return baseUrlOf(env, npmrc);
}

/** 包名 → registry packument URL（scoped 包保留 `@`，只编码斜杠）。 */
function packumentUrl(registry: string, name: string): string {
  const base = registry.endsWith("/") ? registry : `${registry}/`;
  const encoded = name.startsWith("@") ? name.replaceAll("/", "%2F") : encodeURIComponent(name);
  return new URL(encoded, base).toString();
}

/** 错误摘要，限长，避免把整段堆栈拼进日志。 */
function errorDetail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 200);
}

/** 取消信号是否已经触发；用函数隔开属性读取，避免 TS 把“入口已判否”窄化到后续 await。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** 把 HTTP 响应折成查询结论；404/401/403 与坏 JSON 各自分开。 */
async function statusFromResponse(
  response: Response,
  name: string,
  version: string,
): Promise<RegistryLookupStatus> {
  if (response.status === 404) {
    return { kind: "missing", name, version };
  }
  if (response.status === 401 || response.status === 403) {
    return { kind: "unchecked", detail: `${name}: HTTP ${String(response.status)}` };
  }
  if (!response.ok) {
    return { kind: "unavailable", detail: `${name}: HTTP ${String(response.status)}` };
  }
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null) {
    return { kind: "unavailable", detail: `${name}: invalid packument` };
  }
  const { versions } = body as { versions?: unknown };
  if (typeof versions !== "object" || versions === null) {
    return { kind: "unavailable", detail: `${name}: packument has no versions` };
  }
  return Object.hasOwn(versions, version)
    ? { kind: "resolved" }
    : { kind: "missing", name, version };
}

/**
 * 查询一个包在 registry 上是否有指定版本。
 *
 * 404 = 缺失；401/403 = 私有源或鉴权不可见，记 `unchecked`（不判缺失）；其它非 2xx、
 * 网络错误、超时、坏 JSON 都记 `unavailable`。外部 signal 取消优先于超时。
 */
async function lookupPackageWith(
  name: string,
  version: string,
  options: RegistryLookupOptions,
  context: RegistryContext,
): Promise<RegistryLookupStatus> {
  if (isAborted(options.signal)) {
    return { kind: "aborted" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const onAbort = (): void => {
    controller.abort();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await (options.fetch ?? fetch)(
      packumentUrl(options.registry ?? registryForPackageOf(name, context), name),
      {
        headers: { accept: "application/vnd.npm.install-v1+json" },
        signal: controller.signal,
      },
    );
    if (isAborted(options.signal)) {
      return { kind: "aborted" };
    }
    return await statusFromResponse(response, name, version);
  } catch (error: unknown) {
    if (isAborted(options.signal)) {
      return { kind: "aborted" };
    }
    return {
      kind: "unavailable",
      detail: controller.signal.aborted ? `${name}: timeout` : `${name}: ${errorDetail(error)}`,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * 查询一个包在 registry 上是否有指定版本。
 *
 * 404 = 缺失；401/403 = 私有源或鉴权不可见，记 `unchecked`（不判缺失）；其它非 2xx、
 * 网络错误、超时、坏 JSON 都记 `unavailable`。外部 signal 取消优先于超时。
 */
export async function lookupPackage(
  name: string,
  version: string,
  options: RegistryLookupOptions = {},
): Promise<RegistryLookupStatus> {
  return lookupPackageWith(name, version, options, registryContextFor(options));
}

/** 去重后的直接依赖键，保持首次出现顺序。 */
function uniqueDependencies(
  dependencies: readonly LockfileDependency[],
): readonly LockfileDependency[] {
  const seen = new Set<string>();
  const out: LockfileDependency[] = [];
  for (const dependency of dependencies) {
    const key = `${dependency.name}@${dependency.version}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(dependency);
    }
  }
  return out;
}

/** 一次批量核对的工作线程：从共享迭代器取下一个依赖（next 在 await 之前同步完成）。 */
async function registryWorker(
  pending: IterableIterator<LockfileDependency>,
  options: RegistryCheckOptions,
  context: RegistryContext,
  statuses: RegistryLookupStatus[],
  stopped: { value: boolean },
): Promise<void> {
  while (!stopped.value) {
    const next = pending.next();
    if (next.done === true) {
      return;
    }
    const dependency = next.value;
    // lookupPackageWith 的契约是「不 reject」：网络、超时、坏响应都在内部折成状态。
    // oxlint-disable-next-line eslint/no-await-in-loop -- 每个 worker 串行取下一格；并发在 worker 之间，不在这里
    const status = await lookupPackageWith(dependency.name, dependency.version, options, context);
    if (status.kind === "aborted") {
      stopped.value = true;
      return;
    }
    statuses.push(status);
  }
}

/**
 * 并发核对全部直接依赖。
 *
 * 选“全部直接依赖”而不是抽样：预检只在没有 `node_modules` 时跑一次，漏掉一个缺失依赖就会
 * 把环境问题重新放回代码失败。并发上限 12，避免一次预检把 registry 打爆；任一缺失即返回
 * 缺失，网络/鉴权错误在缺失之后报告，保证“确实不存在”优先于“有一格没看见”。
 */
export async function checkRegistryDependencies(
  dependencies: readonly LockfileDependency[],
  options: RegistryCheckOptions = {},
): Promise<RegistryCheckStatus> {
  const pending = uniqueDependencies(dependencies);
  if (pending.length === 0) {
    return { kind: "ok" };
  }
  const requested = options.concurrency;
  const concurrency =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.max(1, Math.min(Math.floor(requested), MAX_CONCURRENCY, pending.length))
      : Math.min(DEFAULT_CONCURRENCY, pending.length);
  const statuses: RegistryLookupStatus[] = [];
  const pendingIterator = pending[Symbol.iterator]();
  const stopped = { value: false };
  const context = registryContextFor(options);
  await Promise.all(
    Array.from({ length: concurrency }, () =>
      registryWorker(pendingIterator, options, context, statuses, stopped),
    ),
  );
  if (stopped.value || isAborted(options.signal)) {
    return { kind: "aborted" };
  }
  const missing = statuses.find((status) => status.kind === "missing");
  if (missing?.kind === "missing") {
    return {
      kind: "missing",
      dependency: { name: missing.name, version: missing.version },
    };
  }
  const unavailable = statuses.find((status) => status.kind === "unavailable");
  if (unavailable?.kind === "unavailable") {
    return { kind: "unavailable", detail: unavailable.detail };
  }
  const unchecked = statuses.find((status) => status.kind === "unchecked");
  if (unchecked?.kind === "unchecked") {
    return { kind: "unchecked", detail: unchecked.detail };
  }
  return { kind: "ok" };
}
