// lib/core/host-faces.ts —— 宿主面的四件读取器：检索工具在位、zvec 索引在位、文案表、真实路径。
//
// 为什么单独一层：这几件都要碰宿主服务或 `node:fs`，而 `lib/guard/**` 是纯规则（不 import
// `node:fs`、不认识 `ctx.settings`），只有这样整条判定链才能在没装宿主的单测里跑。把它们留在
// `host.ts` 里会让那个文件同时承担"接线"与"取值"，而接线是要读代码的人一眼看完的东西。

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  LOCALE_SETTINGS_NAMESPACE,
  isRecord,
  messagesFor,
  resolveLocalePreference,
} from "@jayyuen66/dsh-plugin-shared/tool";
import { TOOLS_UNKNOWN } from "../guard/guard.ts";
import type { ToolPresent } from "../guard/guard.ts";
import { MESSAGES } from "../guard/messages.ts";
import type { DangerGuardMessages } from "../guard/messages.ts";
import { CHECK_MESSAGES } from "./messages.ts";
import type { SentinelCheckMessages } from "./messages.ts";
import { GATE_MESSAGES } from "../gate/messages.ts";
import type { SentinelGateMessages } from "../gate/messages.ts";
import { LESSON_MESSAGES } from "../lessons/messages.ts";
import type { SentinelLessonMessages } from "../lessons/messages.ts";
import { RESCUE_MESSAGES } from "../rescue/messages.ts";
import type { SentinelRescueMessages } from "../rescue/messages.ts";
import type { Canonicalize } from "../guard/sandbox-scope.ts";
import type { LocalRealpath } from "../guard/target-paths.ts";

/**
 * 由 `ctx.tools` 造"这条工具名在当前 Agent 作用域注册着吗"的探测入口。
 *
 * 为什么需要它：默认名单里的 `grep`/`glob` 来自宿主 stock 目录，而 `zg_search`（连同它的
 * `root`/`query`/`fts`/`vector` 参数表）由**另一个插件**注册——这一位逐台、逐会话作用域不同。
 * 点名前先问一句"当前调用能看到吗"，否则拒绝理由点到的工具模型根本调不到。
 *
 * 0.4 起优先用 `getRegistration(name, scope)`：它按调用作用域返回登记项，不经过 root 枚举，
 * 因此 PTC 根下也能看到程序绑定；旧宿主没有这个方法时退回 `get`/`getAll`，两者同样接收 scope。
 * 旧路枚举只为识别 PTC 根那一种形态（整张表只有 `run_code`），每次现取，不跨调用缓存：
 * 工具注册表会随插件装卸变化，且作用域可以是任意值，缓存会把过期枚举永久留在表里。
 * PTC 根与枚举失败仍按 unknown 放行（`TOOLS_UNKNOWN`）。两个方向不对称：多点名一个名字只是让
 * 模型白烧一次调用，少点名一个真存在的工具则是把模型要走的门关上。
 * @param raw `ctx.tools` 的原始值（形状由本函数判）
 * @returns 探测入口；探测不了时交回"一律算在"的那一个
 */
export function toolPresentOf(raw: unknown): ToolPresent {
  if (!isRecord(raw)) {
    return TOOLS_UNKNOWN;
  }
  const registration: unknown = raw["getRegistration"];
  if (typeof registration === "function") {
    return (name: string, scope?: unknown): boolean => {
      const queryScope = scope === null ? undefined : scope;
      try {
        return Reflect.apply(registration, raw, [name, queryScope]) !== undefined;
      } catch {
        return true;
      }
    };
  }
  const read: unknown = raw["get"];
  const list: unknown = raw["getAll"];
  if (typeof read !== "function" || typeof list !== "function") {
    return TOOLS_UNKNOWN;
  }

  return (name: string, scope?: unknown): boolean => {
    const queryScope = scope === null ? undefined : scope;
    let entries: readonly unknown[];
    try {
      const listed: unknown = Reflect.apply(list, raw, [queryScope]);
      entries = Array.isArray(listed) ? listed : [];
    } catch {
      return true;
    }
    const first: unknown = entries[0];
    if (entries.length === 1 && isRecord(first) && first["name"] === "run_code") {
      return true;
    }
    try {
      return Reflect.apply(read, raw, [name, queryScope]) !== undefined;
    } catch {
      return true;
    }
  };
}

/** zvec-grep 工作区索引目录与判别文件（与 zvec-grep 的索引根布局同形）。 */
const ZVEC_INDEX_DIR = ".zvec-grep";
const ZVEC_INDEX_MANIFEST = "manifest.json";
/** 向上找索引根的最大层数：与 zvec-grep 的 `findIndexRoot` 默认深度一致。 */
const ZVEC_INDEX_SEARCH_DEPTH = 8;
/** zvec-grep 认得的最低索引版本；0.2.x 的 `manifestVersion: 1` 旧形状不算索引。 */
const ZVEC_MINIMUM_INDEX_VERSION = 2;

/** 去尾部分隔符：win32 认 `/` 与 `\`，其余只认 `/`。线性扫描，避免尾量词回溯。 */
function stripTrailingSeparators(value: string, windows: boolean): string {
  let end = value.length;
  while (end > 0) {
    const code = value.codePointAt(end - 1);
    if (code !== 47 && (!windows || code !== 92)) {
      break;
    }
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * 索引根基础归一（与 zvec-grep 的 `normalizeRoot` 同形）：去掉尾部分隔符，
 * win32 盘符根与 UNC 共享根保留根原形。
 */
function normalizeZvecRoot(root: string, platform: string): string {
  if (platform === "win32") {
    const converted = root.replaceAll("/", "\\");
    const parsedRoot = path.win32.parse(converted).root;
    if (converted === parsedRoot) {
      return parsedRoot;
    }
    const trimmed = stripTrailingSeparators(converted, true);
    return trimmed.length > 0 ? trimmed : parsedRoot;
  }
  const trimmed = stripTrailingSeparators(root, false);
  return trimmed.length > 0 ? trimmed : "/";
}

/**
 * 把索引根归一到可比较形式（与 zvec-grep 的清单覆盖判据同形）：
 * 先按 `normalizeZvecRoot` 去掉尾部分隔符；win32 再剥 `\\?\` 扩展前缀、统一 `\` 并转小写；
 * darwin 剥 `/private` 解析前缀（`/tmp` ⇄ `/private/tmp`）；其余原样。
 * 平台由调用方传入：测试在任意系统上都能钉住三档语义。
 * @param root 索引根路径
 * @param platform Node 平台名（win32 / darwin / 其余）
 * @returns 归一后的可比较路径
 */
export function comparableZvecRoot(root: string, platform: string): string {
  const normalized = normalizeZvecRoot(root, platform);
  if (platform === "win32") {
    let extended = normalized;
    if (extended.startsWith("\\\\?\\UNC\\")) {
      extended = `\\\\${extended.slice("\\\\?\\UNC\\".length)}`;
    } else if (extended.startsWith("\\\\?\\")) {
      extended = extended.slice(4);
    }
    return stripTrailingSeparators(extended.replaceAll("/", "\\"), true).toLowerCase();
  }
  return platform === "darwin" && normalized.startsWith("/private/")
    ? normalized.slice("/private".length)
    : normalized;
}

/** 索引清单是否真的覆盖该目录：可解析、版本不低于下限、记录的根归一后与目录相等。 */
function manifestCoversRoot(manifestPath: string, dir: string, platform: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return false;
  }
  if (!isRecord(parsed)) {
    return false;
  }
  const version = parsed["indexVersion"];
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < ZVEC_MINIMUM_INDEX_VERSION
  ) {
    return false;
  }
  const { sourceRoot } = parsed;
  if (!isRecord(sourceRoot)) {
    return false;
  }
  const recorded = sourceRoot["recordedPath"];
  return (
    typeof recorded === "string" &&
    recorded.length > 0 &&
    comparableZvecRoot(recorded, platform) === comparableZvecRoot(dir, platform)
  );
}

/** 可用索引判定的正结果缓存上限：条目按最近使用序淘汰。 */
const ZVEC_INDEX_CACHE_LIMIT = 64;
/** 正结果缓存的有效期：索引可能在插件运行期间被建出或删除，定时复查一次。 */
const ZVEC_INDEX_CACHE_TTL_MS = 30_000;

interface ZvecCacheEntry {
  readonly expiresAt: number;
}

const zvecIndexCache = new Map<string, ZvecCacheEntry>();

/** 清空索引判定缓存（测试钩子；运行期无调用点）。 */
export function clearZvecIndexCache(): void {
  zvecIndexCache.clear();
}

function zvecCacheKeyOf(dir: string, platform: string): string {
  return `${platform}\u0000${path.normalize(dir)}`;
}

function zvecCacheHit(key: string, now: number): boolean {
  const entry = zvecIndexCache.get(key);
  if (entry === undefined) {
    return false;
  }
  if (entry.expiresAt <= now) {
    zvecIndexCache.delete(key);
    return false;
  }
  zvecIndexCache.delete(key);
  zvecIndexCache.set(key, entry);
  return true;
}

function rememberZvecHit(key: string, now: number): void {
  zvecIndexCache.delete(key);
  if (zvecIndexCache.size >= ZVEC_INDEX_CACHE_LIMIT) {
    zvecIndexCache.delete(String(zvecIndexCache.keys().next().value));
  }
  zvecIndexCache.set(key, { expiresAt: now + ZVEC_INDEX_CACHE_TTL_MS });
}

/**
 * 当前目录或其祖先是否存在 zvec-grep 生成的可用索引。
 *
 * 只认 `<dir>/.zvec-grep/manifest.json`：单独的 `.zvec-grep` 目录名也被 zg 的全局 home
 * 征用（`~/.zvec-grep`），只看目录名会把没有索引的目录误判成已建索引。
 * 清单存在后还要按 zvec-grep 的覆盖判据校验（可解析、`indexVersion` 足够新、
 * `sourceRoot.recordedPath` 归一后等于该目录）——损坏或指向别处的清单不算索引。
 * 会话目录可能是索引根的子目录，故按 zvec-grep 的规则向上探到深度上限。
 * 相对路径与空值无从判定，按无索引返回 false。
 *
 * 正结果按目录 + 平台缓存一个有界 TTL：写入闸与预检每次都问同一会话目录，而每次都要
 * 读盘解析 manifest。负结果不缓存——索引常在建库之后才出现，缓存缺席会把后续判定锁死。
 * @param dir 会话当前目录（绝对路径）
 * @param platform 平台名（缺省取当前进程平台）
 * @returns 是否存在可用索引
 */
export function zvecIndexedOf(
  dir: string | undefined,
  platform: string = process.platform,
): boolean {
  if (typeof dir !== "string" || dir.length === 0 || !path.isAbsolute(dir)) {
    return false;
  }
  const now = Date.now();
  const cacheKey = zvecCacheKeyOf(dir, platform);
  if (zvecCacheHit(cacheKey, now)) {
    return true;
  }
  let current = dir;
  for (let depth = 0; depth <= ZVEC_INDEX_SEARCH_DEPTH; depth += 1) {
    const manifestPath = path.join(current, ZVEC_INDEX_DIR, ZVEC_INDEX_MANIFEST);
    if (existsSync(manifestPath) && manifestCoversRoot(manifestPath, current, platform)) {
      rememberZvecHit(cacheKey, now);
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return false;
}

/**
 * 回给模型的拒绝理由随官方 locale 偏好走。
 *
 * 偏好读一次即缓存，靠宿主推送失效：`describe()` 不便宜（对**每个**活跃条目做
 * `schema.toJSON()` + `JSON.stringify` 算 revision），而 `tools.guard` 是全仓最热的路径——
 * 每次 bash/edit/write 都过这道谓词。
 *
 * 失效链：写配置 → `app-boot/config-reload` → SettingsForms 失效 → 微任务里 `describe()` →
 * 对 raw 变化的条目发 `settings/document-updated`。缓存另设 TTL 兜底：条目晚到或事件缺席时，
 * 偏好最多陈旧一个 TTL。
 *
 * **缺席也缓存**：宿主在条目就位后补发 `settings/document-updated`，订阅在时缓存缺席不会把语言
 * 跟随锁定；只有订阅缺席（拿不到失效信号）才每次实时获取，避免永久停在第一次读到的缺席上。
 * @param ctx 宿主上下文（只用到 `settings.describe` 与 `on`；两位都缺时恒回中文表）
 * @returns 实时获取文案表的闭包
 */
export type LocalePreference = () => ReturnType<typeof resolveLocalePreference>;

/** 偏好缓存的有效期上限（ms）：失联失效事件时语言切换最多滞后这么久。 */
const LOCALE_PREFERENCE_TTL_MS = 60_000;

export function localePreferenceOf(ctx: unknown): LocalePreference {
  const settings: unknown = isRecord(ctx) ? ctx["settings"] : undefined;
  const describeRaw: unknown = isRecord(settings) ? settings["describe"] : undefined;
  const subscribeRaw: unknown = isRecord(ctx) ? ctx["on"] : undefined;
  const subscribed = typeof subscribeRaw === "function";
  let cached: { readonly value: unknown; readonly expiresAt: number } | undefined;
  if (subscribed) {
    Reflect.apply(subscribeRaw, ctx, [
      "settings/document-updated",
      (namespace: unknown): void => {
        if (namespace === LOCALE_SETTINGS_NAMESPACE) {
          cached = undefined;
        }
      },
    ]);
  }
  /** 实时获取一遍设置行表；自检抛错按"取不到偏好"处理（文案语言不该成为报错来源）。 */
  const readPreference = (): unknown => {
    let described: unknown = [];
    if (typeof describeRaw === "function") {
      try {
        described = Reflect.apply(describeRaw, settings, []);
      } catch {
        // gates-allow: [silent-catch] 文案语言不该成为报错来源：取不到设置行表就按"没有偏好"继续。
        described = [];
      }
    }
    const rows = Array.isArray(described) ? described : [];
    const row = rows.find(
      (desc): desc is Readonly<Record<string, unknown>> =>
        isRecord(desc) && desc["ns"] === LOCALE_SETTINGS_NAMESPACE,
    );
    return row?.["value"];
  };
  return (): ReturnType<typeof resolveLocalePreference> => {
    if (!subscribed) {
      return resolveLocalePreference(readPreference());
    }
    const now = Date.now();
    if (cached === undefined || cached.expiresAt <= now) {
      cached = { value: readPreference(), expiresAt: now + LOCALE_PREFERENCE_TTL_MS };
    }
    return resolveLocalePreference(cached.value);
  };
}

/** 守卫面文案表（拒绝理由随官方 locale 偏好走）。 */
export function localeMessagesOf(
  ctx: unknown,
  locale: LocalePreference = localePreferenceOf(ctx),
): () => DangerGuardMessages {
  return (): DangerGuardMessages => messagesFor(MESSAGES, locale());
}

/** 门禁面文案表（门禁失败与"没能跑成"的说明随官方 locale 偏好走）。 */
export function gateMessagesOf(
  ctx: unknown,
  locale: LocalePreference = localePreferenceOf(ctx),
): () => SentinelGateMessages {
  return (): SentinelGateMessages => messagesFor(GATE_MESSAGES, locale());
}

/** 中断恢复面文案表（自动续跑 / 续写 / 待办核对的注入文案随官方 locale 偏好走）。 */
export function rescueMessagesOf(
  ctx: unknown,
  locale: LocalePreference = localePreferenceOf(ctx),
): () => SentinelRescueMessages {
  return (): SentinelRescueMessages => messagesFor(RESCUE_MESSAGES, locale());
}

/** 经验面文案表（常驻段、规则摘要、提炼回执随官方 locale 偏好走）。 */
export function lessonMessagesOf(
  ctx: unknown,
  locale: LocalePreference = localePreferenceOf(ctx),
): () => SentinelLessonMessages {
  return (): SentinelLessonMessages => messagesFor(LESSON_MESSAGES, locale());
}

/** 编排层文案表（待办检查的信封与折叠摘要随官方 locale 偏好走）。 */
export function checkMessagesOf(
  ctx: unknown,
  locale: LocalePreference = localePreferenceOf(ctx),
): () => SentinelCheckMessages {
  return (): SentinelCheckMessages => messagesFor(CHECK_MESSAGES, locale());
}

/** `realpathSync` 的一次尝试：不存在可以回溯祖先，其它错误（权限、循环链接）不可回溯。 */
type RealpathAttempt =
  | { readonly kind: "ok"; readonly real: string }
  | { readonly kind: "missing" }
  | { readonly kind: "blocked" };

/**
 * 解析一次真实路径，并把失败分成两族：`ENOENT`/`ENOTDIR` 表示这一段还不存在，可以退到祖先后
 * 把名字拼回去；权限、循环链接等错误表示"真实状态读不出来"，此时拼出来的路径没有证据价值，
 * 必须整条放弃而不是拿父目录冒充。
 * @param absolute 绝对路径
 * @returns 解析结果
 */
function realpathAttempt(absolute: string): RealpathAttempt {
  try {
    return { kind: "ok", real: realpathSync.native(absolute) };
  } catch (error) {
    const code = isRecord(error) ? error["code"] : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "missing" } : { kind: "blocked" };
  }
}

/**
 * 目标的**真实路径**：整条解析失败时（新建文件是常态，realpath 在目标不存在时必 ENOENT）
 * 退到最深存在的祖先目录，再把剩余段接回去——于是「项目根是指向别处的软链」与
 * 「`~/.ssh/authorized_keys` 是指向别处的符号链接」都能露形。
 *
 * 一段都解析不出来 ⇒ `undefined`：缺席这一形只是没看到软链状态，声明形照判（不是放行）。
 * 深度由路径段数给出（每轮至少去掉一段），循环必然终止。
 * @param target 目标（相对或绝对）
 * @param cwd 会话当前目录（相对目标的基准；缺席时用进程 cwd）
 * @returns 真实路径，或 `undefined`
 */
export function realpathOf(target: string, cwd: string | undefined): string | undefined {
  const missing: string[] = [];
  let current = path.resolve(cwd ?? process.cwd(), target);
  let result: string | undefined;
  for (;;) {
    const attempt = realpathAttempt(current);
    if (attempt.kind === "ok") {
      result = path.join(attempt.real, ...missing);
      break;
    }
    if (attempt.kind === "blocked") {
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    missing.unshift(path.basename(current));
    current = parent;
  }
  return result;
}

/**
 * 沙箱口径的规范形折法：单参版本（`sandbox-scope` 只要绝对路径，不要 cwd）。
 * @param absolutePath 绝对路径
 * @returns 规范形，或 `undefined`
 */
export const canonicalizeOf: Canonicalize = (absolutePath: string): string | undefined =>
  realpathOf(absolutePath, undefined);

/** 本机 realpath 那一形（`LocalRealpath`：软链状态参与密钥判定）。 */
export const localRealpathOf: LocalRealpath = (
  target: string,
  cwd: string | undefined,
): string | undefined => realpathOf(target, cwd);
