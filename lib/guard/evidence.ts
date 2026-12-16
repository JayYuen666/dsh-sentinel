// lib/guard/evidence.ts —— 取证链主体：从"会话里有哪些工具调用"推出"这一次改动还缺哪几项证据"。
//
// 为什么整条链单独成模块：它只做**客观动作的结算**——读会话日志（或投影记录）、按 fs 探测
// 存在性与层目录、把调用与结果配对成成败、最后产出一份带成因的缺项清单。它不读设置、不取
// 文案（两者都从入参来），也不做任何判决（判决在 `lib/guard/fact-gate.ts`）。这条边界让整条
// 结算能在不装宿主的情况下用真临时目录跑单元测试。
//
// 两遍结算的因果：`tool/call` 在派发**之前**就进了日志，而这一趟成不成要看 `tool/result`。
// 所以第一遍只记"谁在什么位置对目标做过什么"，第二遍才拿结果回填成败。合成一遍会让一次失败
// 的检索与一次成功的检索长得一样——那是这条链唯一不能失守的方向。
//
// 本模块**不记读**：未读先改的拦截与版本新鲜度都归官方 `fs-observation-policy`，这里只结算
// 引用面与层触达。同一份"没读过"由两个插件各判一遍，只会让同一条缺失被拒两次。

import { statSync } from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";
import { brandNumber } from "@deepseek-ai/dsh-brand";
import type { SessionEvent, SessionLogOffset } from "@deepseek-ai/dsh-session";
import { scanToolEvents } from "@jayyuen66/dsh-plugin-shared/tool";
import type { ToolCallRecord, ToolResultRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import { editTargetPath } from "./danger-rules.ts";
import type {
  DeliveryWatermark,
  FactEvidenceInput,
  FactGap,
  FactGapContext,
  FactNeed,
  LayerNeed,
  NeedWhy,
} from "./facts.ts";
import { NO_DELIVERY, undeterminable } from "./facts.ts";
import { presenceOfAttempt } from "./fs-errors.ts";
import type { Presence } from "./fs-errors.ts";
import { lruPut } from "./lru.ts";
import { fillTemplate } from "./messages.ts";
import type { DangerGuardMessages } from "./messages.ts";
import { toolsByCriterion } from "./ref-search-policy.ts";
import type { RefSearchCriterion, RefSearchPolicy } from "./ref-search-policy.ts";
import { clearOfficialPaths, isAncestorDirOf, isInside, resolveTarget } from "./target-paths.ts";
import { callsOf, cwdSnapshotsOf, resultsOf } from "./tool-ledger.ts";
import type { CwdSnapshot, LedgerCallRecord, ResultLedgerRow, ToolLedger } from "./tool-ledger.ts";
import type { FactTier } from "./write-targets.ts";

/** 会话的**读取投影**：官方 `Session` 是带私有字段的名义类，跨边界送来的替身会话只能运行时判，
 *  所以这里只借四个键名，不 import 官方类名。 */
export interface SessionLogFace {
  readonly id?: unknown;
  readonly header?: { readonly cwd?: unknown };
  readonly snapshotEvents?: unknown;
  readonly seq?: number;
}

/** 记录读取接口：装配处把投影读法封成一元函数灌进来；注册表缺席时给 `undefined` ⇒ 回退全量扫描。 */
export type LedgerReader = (session: SessionLogFace) => ToolLedger | undefined;

/** 两条读法的共同产物形状（判定侧因此不必区分记录与扫描）。 */
export interface LedgerRows {
  readonly calls: LedgerCallRecord[];
  readonly results: ResultLedgerRow[];
  /** 这批行已经覆盖到的排他上界（与行内 `seq` 同一坐标）；游标不得越过它。 */
  readonly endExclusive: number;
}

/** 检索签名命中的最短词干：短于此的名字（`a.ts` → `a`）在任何检索里都能撞上，算证据等于免检。
 *
 *  **导出**是给 A 面（`lib/core/postflight.ts`）的：预检要拿同一个阈值决定扫描用的 needles
 *  名单——两处各写一个 4 的话，「同值」只是一句注释，改动一处不会有任何门响，而症状是
 *  一处把 `ab.ts` 当证据、另一处不当。
 */
export const MIN_STEM = 4;

/** 文件 → 目录键的向上搜索层数上限：足够覆盖 monorepo 的包根，又不会一路走到 `/` 去 stat 一串。 */
const MAX_UPWARD = 12;

/** 各级剥扩展名的次数上限（`a.test.spec.ts` 最多剥到 `a`）。 */
const MAX_STEM_ROUNDS = 4;

/** 会话 id 的字符串转速：`undefined` / 对象一律变空串（键形里不需要"没有会话"的区分，
 *  那种情况本来就该落在同一格）。 */
export function stringIdOf(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

/** 会话键前缀（`会话id|`）。结尾的分隔符让 `s1` 吃不到 `s10|…` 的分片。 */
export function sessionKeyPrefix(sessionId: unknown): string {
  return `${stringIdOf(sessionId)}|`;
}

/** 会话键的**完整**形状（`会话id|目标`）。预检的扫描缓存与 A 面的发送水位共用这一个构造。
 *  少一个分隔符或多一次归一都不编译报错，只会让预检写下的水位在评估侧永远读不到——静默
 *  退回"仍缺项"，整趟预检白做。 */
export function sessionTargetKeyOf(sessionId: unknown, targetN: string): string {
  return `${sessionKeyPrefix(sessionId)}${targetN}`;
}

/** `cwd|目标` → 项目根（路径键，与会话无关；卸载时随派生记录一起清空）。 */
const rootCache = new Map<string, string>();

/** `起点目录|根|追加测试目录` → 该链上实际存在的层。 */
const layersByStart = new Map<string, FactLayer[]>();

/** `会话id|目标` → A 面 refs 的发送水位。
 *  写在 `tools/post-execute`：它的证据随读取结果一起被 loop 收下（`agent-loop` 的 `tool-calls`
 *  注释「for the next step boundary」），不靠会话日志里能不能看见——正因如此它比 `agent.inject()`
 *  可靠：inject 排在 next pre-step，官方明说可能被取消/丢弃，而水位却会把它记成"补过了"。 */
const preflightDelivered = new Map<string, DeliveryWatermark>();

/**
 * 丢掉一个会话在 A 面水位记录里的分片（`会话id|` 前缀匹配）。
 *
 * 留着的话下一个会话拿到前一个会话的发送水位就是**免检金牌**——门禁认的是
 * `会话id|目标`，但泄漏的是记忆本身。
 *
 * `layersByStart` 是路径键，与会话无关，跳过。`rootCache` 由 `clearDerivedLedgers` 清。
 * 幂等：重复 dispose 是空操作。
 */
export function dropSessionLedgers(sessionId: string): void {
  const prefix = `${sessionId}|`;
  for (const key of preflightDelivered.keys()) {
    if (key.startsWith(prefix)) {
      preflightDelivered.delete(key);
    }
  }
}

/** 同步 stat。
 *  `tools.guard` 的同步谓词契约要求同步 fs 访问：异步 stat 会把这个判定链变成 Promise，
 *  而官方 `ToolGuard` 不收 Promise。名字在 `node/no-sync` 的 ignores 名单里。 */
function syncStat(targetPath: string): Stats {
  return statSync(targetPath);
}

/** fs 存在性三态（分类判据在 `fs-errors.ts`，那里读 `code` 优先：message 措辞随平台变）。 */
function presenceOf(targetPath: string): Presence {
  return presenceOfAttempt(() => syncStat(targetPath).mtimeMs);
}

/** 路径是否存在——只用于层目录与工程标记的存在性探测，探测不出即按不在处理（方向保守）。
 *  目标文件本身的存在性必须走 `presenceOf` 区分三态。 */
function pathExists(targetPath: string): boolean {
  return presenceOf(targetPath) === "present";
}

/** 项目根探测认的工程标记（与 quality-gate 的 gate-detect 同一族）。 */
const ROOT_MARKERS = [
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "pnpm-workspace.yaml",
  ".git",
  "tsconfig.json",
] as const;

/** 工程标记的存在性包络。拼子项必须走 `path.join`：`/` 拼出混分隔符串，Windows 上 fs 查不到
 *  那个文件，工程根标记会全判"不存在"、项目根回落父目录。 */
const hasRootMarker = (dir: string): boolean =>
  ROOT_MARKERS.some((marker) => pathExists(path.join(dir, marker)));

/**
 * 项目根：向上找工程标记。
 *
 * **找不到标记时退到目标自己的父目录，不是会话 cwd**：回落值必须满足
 * `isAncestorDirOf(回落值, targetN)`。会话 cwd 与目标分处两棵树时（最典型的是 `/tmp` 下的
 * 临时脚本：整条祖先链上没有任何标记）它不是目标的祖先，于是拒绝理由里的检索起点成了模型
 * 无论如何都够不到的位置——照着提示搜不算数。
 *
 * cwd 只在**确实是祖先**时才用：会话就在目标所在目录树里时，它的范围比目标父目录更大、
 * 层探查也更准。代价仅是项目外目标不再越过自身目录去问"有没有 tests/"。
 *
 * 键含 cwd：回落那一步问的正是"cwd 是不是目标的祖先"，同一个目标在两个会话目录下会得到
 * 两个不同的根。只按目标缓存会让第二个会话吃到第一个的根。
 */
export function projectRootOf(targetN: string, cwd: string | undefined): string {
  const key = `${cwd ?? ""}|${targetN}`;
  const cached = rootCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const parent = path.dirname(targetN);
  let root = cwd !== undefined && isAncestorDirOf(cwd, targetN) ? cwd : parent;
  let dir = parent;
  for (let depth = 0; depth < MAX_UPWARD; depth += 1) {
    if (hasRootMarker(dir)) {
      root = dir;
      break;
    }
    const next = path.dirname(dir);
    if (next === dir) {
      break;
    }
    dir = next;
  }
  lruPut(rootCache, key, root);
  return root;
}

/**
 * 影响到的层目录（「机械探查 + 文字声明双轨」的机械半轨）。
 *
 * 层**存在**才要求探查——不存在由 fs 判定直接豁免，比让模型 grep 一次空目录便宜且零作弊；
 * 存在的层要求至少一次**可归因**动作落在其中（符号级结论仍归文字声明）。
 */
const LAYER_DIRS: readonly { readonly need: LayerNeed; readonly names: readonly string[] }[] = [
  { need: "test", names: ["test", "tests", "__tests__", "spec", "specs"] },
  { need: "e2e", names: ["e2e", "cypress", "playwright", "integration"] },
  { need: "docs", names: ["docs", "doc"] },
];

/** 目录是否存在（同步契约同 `syncStat`）。 */
function isDir(targetPath: string): boolean {
  try {
    return syncStat(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/** 层目录查找的第一条命中。拼子项同样必须走 `path.join`（理由同 `hasRootMarker`）：
 *  混分隔符串在 Windows 上 fs 判定永远不成立 ⇒ 所有层都判"不存在"，层要求整片失效。 */
const firstExistingLayer = (dir: string, names: readonly string[]): string | undefined =>
  names.find((name) => isDir(path.join(dir, name)));

/** 一条被探测到的层：need + 实际目录绝对路径（提示与归因都要具体路径）。 */
export interface FactLayer {
  readonly need: LayerNeed;
  readonly dir: string;
}

/**
 * 一个目录上的层探查：对**尚未命中**的每一层，按层名表（test 层追加用户配置的追加目录）
 * 取第一条实际存在的目录记入 `found`。判定顺序：先按 `LAYER_DIRS` 声明序、再按层名表内序，
 * 首次命中即占位。
 */
function probeLayersAt(
  dir: string,
  found: Map<FactNeed, string>,
  extraTestDirs: readonly string[],
): void {
  for (const layer of LAYER_DIRS) {
    // 已命中的层不再探（声明序里靠前的名字优先，先到先得）。
    if (!found.has(layer.need)) {
      const names = layer.need === "test" ? [...layer.names, ...extraTestDirs] : layer.names;
      const hit = firstExistingLayer(dir, names);
      if (hit !== undefined) {
        found.set(layer.need, path.join(dir, hit));
      }
    }
  }
}

/**
 * 目标文件所属包链上**实际存在**的层：从目标父目录一路向上到项目根逐级找——monorepo 里
 * `packages/foo/test/` 才是该文件的真实测试层，只在项目根找会漏。层不存在直接豁免。
 *
 * 缓存键含追加目录（词表变化必须失效）**也必须含 root**：上溯终点由它决定，而它对同一个
 * 目标可以不是同一个值。少这一位时，包根里开的会话与仓库根里开的会话会互相复用对方的层集合。
 */
export function existingLayersOf(
  targetN: string,
  root: string,
  extraTestDirs: readonly string[],
): FactLayer[] {
  const start = path.dirname(targetN);
  const cacheKey = `${start}|${root}|${extraTestDirs.join(",")}`;
  const cached = layersByStart.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const found = new Map<FactNeed, string>();
  let dir = start;
  for (let depth = 0; depth < MAX_UPWARD; depth += 1) {
    probeLayersAt(dir, found, extraTestDirs);
    if (dir === root || dir === path.dirname(dir)) {
      break;
    }
    dir = path.dirname(dir);
  }
  const out: FactLayer[] = [];
  for (const layer of LAYER_DIRS) {
    const at = found.get(layer.need);
    if (at !== undefined) {
      out.push({ need: layer.need, dir: at });
    }
  }
  lruPut(layersByStart, cacheKey, out);
  return out;
}

/** 一次检索的作用域是否覆盖某层：检索起点是层目录的**祖先或它本身**即算覆盖。
 *  项目根级 grep 的结果本就包含 test 层的命中，强制再进 `test/` 搜一次是纯摩擦；
 *  但**兄弟目录**（`lib/` 之于 `test/`）不覆盖，蹭不到证据。 */
export function scopeCoversLayer(root: string | undefined, layer: FactLayer): boolean {
  return root !== undefined && isInside(root, layer.dir);
}

/**
 * 卸载/换代时清空派生记录。
 *
 * 插件换代（配置重载、重装）后可换代的工作树已经变了，上一代的层探查结论是错的；发送水位
 * 记的是上一代看到的发送事实；官方真实路径那张传入的是**密钥检查判定**，换代之间软链可能被
 * 重新指向。
 *
 * `rootCache` 也在这里清：项目根由磁盘标记（`package.json` / `.git` / `tsconfig.json`）探出，
 * 换代后工作树可能重写，留着旧映射会把扫描起点指到一棵已经不存在的树。
 */
export function clearDerivedLedgers(): void {
  rootCache.clear();
  layersByStart.clear();
  preflightDelivered.clear();
  clearOfficialPaths();
}

/** 正则转义与元字符的剥离表（模块级常量：`e18e/prefer-static-regex` 要求正则不进热路径的字面量位）。 */
const SIG_NOISE_RE = /[.*+?^${}()|[\]]/gu;

/**
 * 去正则转义与元字符。必须容忍转义：模型写 grep 的天性是 `host\.ts`、`a[.]ts`，
 * 按字面量 includes 判会永不相等——于是"我确实搜过"被判成"未取证"。
 *
 * **两侧都要过这一道**：只在签名一侧归一时，`host.test.ts`（flat 成 hosttestts）永远匹配不上
 * 没归一的 base。
 */
export function flattenSig(sig: string): string {
  return sig.replaceAll("\\", "").replaceAll(SIG_NOISE_RE, "");
}

/** 多个候选字段合成检索签名串（string / string[] 混合）。 */
export function sigOf(...values: unknown[]): string {
  let out = "";
  for (const value of values) {
    if (typeof value === "string") {
      out += ` ${value}`;
    } else if (Array.isArray(value)) {
      out += ` ${value.filter((item): item is string => typeof item === "string").join(" ")}`;
    }
  }
  return out;
}

/**
 * 记录一条调用并交回它的键：有 callId 用 callId 等结果回填；无 callId（极旧契约）以
 * `nc:<seq>` 为键**单独放着**——第二遍结算只认能配到结果的那些键。
 * 前缀不是"成功"的标记，恰恰相反：它标记的是等不到成败回填、因此不算证据的那一类。
 */
export function remember(
  map: Map<string, number>,
  callId: string | undefined,
  seq: number,
): string {
  const key = callId ?? `nc:${seq}`;
  map.set(key, seq);
  return key;
}

/** 检索目标与会话的只读归一化环境（两遍结算共享）。 */
export interface EvalCtx {
  /** tool/call 记录（投影或全量扫描而来，两者同形状：shared `scanToolEvents` 的产物）。 */
  readonly calls: ToolCallRecord[];
  /** tool/result 记录，同上。 */
  readonly results: ResultLedgerRow[];
  readonly cwd: string | undefined;
  readonly targetN: string;
  readonly base: string;
  readonly stems: readonly string[];
  readonly norm: (value: unknown) => string | undefined;
  /** 当次生效的「检索工具名 → 判据规则」映射（由设置运行时值实时计算）。 */
  readonly refPolicy: RefSearchPolicy;
  /** 当次语言的文案表（调用点取；缺项 hint 由它渲染）。 */
  readonly messages: DangerGuardMessages;
}

/** 第一遍记录的产出：引用调用记录 + 层覆盖 + 落点收窄。 */
export interface CallLedger {
  readonly refCalls: Map<string, number>;
  readonly layersByCall: Map<string, FactNeed[]>;
  readonly narrowAdds: Set<string>;
}

/** 第二遍回填后的成败结算。 */
export interface ResultLedger {
  readonly refsSeq: number;
  readonly layerSeq: Map<FactNeed, number>;
  readonly refsFailed: boolean;
}

/** 目标 → 逐级剥扩展名得到的词干（全名之外，各级带点后缀）。 */
export function buildStems(base: string): string[] {
  const stems: string[] = [];
  let stem = base;
  for (let round = 0; round < MAX_STEM_ROUNDS; round += 1) {
    const dot = stem.lastIndexOf(".");
    if (dot <= 0) {
      break;
    }
    stem = stem.slice(0, dot);
    stems.push(stem);
  }
  return stems;
}

/** 检索签名是否指向本文件：全名或任一级足够长的词干命中。 */
export function sigHitsOf(ctx: EvalCtx, sig: string): boolean {
  const flat = flattenSig(sig);
  const flatBase = flattenSig(ctx.base);
  if (
    flatBase.length >= MIN_STEM
      ? flat.includes(flatBase)
      : sig.replaceAll("\\", "").includes(ctx.base)
  ) {
    return true;
  }
  return ctx.stems.some((stem) => {
    const flatStem = flattenSig(stem);
    return flatStem.length >= MIN_STEM && flat.includes(flatStem);
  });
}

/** 引用探查的项目级作用域判定：起点是目标的祖先目录（非文件自身）。 */
export function isProjectScopeOf(ctx: EvalCtx, targetPath: string | undefined): boolean {
  if (targetPath === undefined) {
    return false;
  }
  // 判据与「项目根回落」同源（isAncestorDirOf）——两处必须给出同一个答案，否则门禁会教
  // 模型去搜一个它自己随后不认的位置。
  return isAncestorDirOf(targetPath, ctx.targetN);
}

/** 路径显示形态：有 cwd 则相对（提示里更短更可读），否则原样。 */
export function relOf(ctx: EvalCtx, targetPath: string): string {
  return ctx.cwd !== undefined && isInside(ctx.cwd, targetPath)
    ? path.relative(ctx.cwd, targetPath).split(path.sep).join("/")
    : targetPath;
}

/** 非空字符串读数：`undefined` / 空串 / 非字符串一律按"这一项没有"。
 *  空串解析出来的路径会把相对目标顶到根上，比缺失更危险。 */
const nonEmptyStr = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * 回退扫描的全量日志读（只在投影不可用时走到这里）。
 * `undefined` = 证据不可得（会话没交出来 / 返回的不是数组）⇒ 上层按不可判定降级。
 *
 * 三条硬约束：
 *   1. 必须以**真实 session** 为 `this` 调用——`snapshotEvents` 读 `this.log`/`this.seq`，
 *      解绑会以别的对象为 this 直接 TypeError；
 *   2. 偏移 0 必须经 `brandNumber` 送出：形参带官方类型品牌，`as` 被 no-unsafe-type-assertion 禁掉；
 *   3. 官方把这个成员标了 `@deprecated`（"new calls are prohibited"），而本读落在同步谓词里、
 *      官方替代 `sessionQuery.observeSession()` 是异步 ⇒ 豁免就留在这里并写清它兜的用途。
 */
export function readSessionLog(session: SessionLogFace): readonly SessionEvent[] | undefined {
  const { snapshotEvents } = session;
  // 落到 `unknown` 再收窄：`Reflect.apply` 的返回是 `any`，直接接进 `Array.isArray` 之前
  // 先声明一次未知类型，等于把"官方契约说它是数组"这句话变成运行时判据而不是类型断言。
  const evs: unknown =
    typeof snapshotEvents === "function"
      ? Reflect.apply(snapshotEvents, session, [brandNumber<SessionLogOffset>(0)])
      : undefined;
  // 官方契约说这里必是 readonly SessionEvent[]；`Array.isArray` 挡的是类型外的输入
  //（宿主版本漂移 / 自定义 session 送来 null、字符串）。那时按"证据不可得"降级，
  // 绝不因为"读到了个东西"就当作有证据。
  return Array.isArray(evs) ? evs : undefined;
}

/** 一条扫描调用带上它发生时的目录快照（快照缺席时原样交回）。 */
function callWithSnapshotOf(
  call: LedgerCallRecord,
  snapshot: CwdSnapshot | undefined,
): LedgerCallRecord {
  if (snapshot === undefined) {
    return call;
  }
  const cwd = snapshot.cwd ?? undefined;
  const environmentId = snapshot.environmentId ?? undefined;
  return {
    ...call,
    ...(cwd === undefined ? {} : { cwd }),
    ...(environmentId === undefined ? {} : { environmentId }),
  };
}

/** 一条扫描结果只保留判定消费的字段，并把稳定错误码带上。 */
function resultWithErrorCodeOf(row: ToolResultRecord): ResultLedgerRow {
  const errorCode = row.error?.code;
  const result: ResultLedgerRow = { callId: row.callId, isError: row.isError, seq: row.seq };
  if (errorCode !== undefined) {
    Object.assign(result, { errorCode });
  }
  return result;
}

/** 回退扫描那一路的形状适配：调用按自己的 seq 取目录快照，结果保留错误码。 */
function rowsOfScan(
  evs: readonly SessionEvent[],
  header: unknown,
  scanned: ReturnType<typeof scanToolEvents>,
): LedgerRows {
  const snapshots = cwdSnapshotsOf(evs, header);
  return {
    calls: scanned.calls.map((call) => callWithSnapshotOf(call, snapshots.get(call.seq))),
    results: scanned.results.map(resultWithErrorCodeOf),
    endExclusive: evs.length,
  };
}

function scannedRowsOf(session: SessionLogFace): LedgerRows | undefined {
  const evs = readSessionLog(session);
  return evs === undefined ? undefined : rowsOfScan(evs, session.header, scanToolEvents(evs));
}

/**
 * 取证记录取数（两条读法，同形状）：
 *   - 投影在位且可信 ⇒ 增量折叠的当前态（零全量扫）；
 *   - 否则 ⇒ 回退扫描（注册表缺席/迟到、记录被窗口或跳号作废、回填形状不符）。
 * `undefined` = 两条路都拿不到证据 ⇒ 上层按不可判定走交互确认。
 */
export function ledgerRows(
  session: SessionLogFace,
  readLedger: LedgerReader | undefined,
): LedgerRows | undefined {
  const ledger = readLedger === undefined ? undefined : readLedger(session);
  // 水位对账：`ledger.length` 只有「大于任何行内 seq」这一条单向上界，持久缓存回填或
  // 日志被改写时可能超过真实日志长度；那样后续每条事件都会被当成已折过而永久跳过。
  // 官方 `Session.seq` 就是日志长度，对不上就退回全量扫描，让记录自愈。
  const stale =
    ledger !== undefined && typeof session.seq === "number" && ledger.length > session.seq;
  // 单一出口：本仓 lint 开了 consistent-return 且 treatUndefinedAsUnspecified，
  // 把 `return undefined` 与 `return {...}` 混写会被判为失败（同 lib/guard/tool-ledger.ts 的 callRowOf）。
  return ledger === undefined || stale
    ? scannedRowsOf(session)
    : { calls: callsOf(ledger), results: resultsOf(ledger), endExclusive: ledger.length };
}

/** 发送位次：只读会话日志长度（官方 `Session.seq`）——不需要事件内容，就不该为此折叠一遍记录。
 *  自定义会话没有这一位时回落 0：水位只看"发送过没有"（`>= 0`），取什么序号都不改这条判定。
 *  A 面不必等这条消息落进日志：`additionalContexts` 随本次结果被 loop 收下。 */
export function deliverySeqOf(session: SessionLogFace): number {
  const { seq } = session;
  return typeof seq === "number" ? seq : 0;
}

/** 记一次 A 面的 refs 发送。只有 refs 一项：写类调用不再由预检代读、代记 read。 */
export function noteDelivery(key: string, seq: number): void {
  lruPut(preflightDelivered, key, { refsSeq: seq });
}

/** 预检的发送水位读取接口（`会话id|目标`，与写侧共用 `sessionTargetKeyOf`）。
 *  记录**不可得**时也要能读到它：水位是插件自己的记录，不依赖会话日志——否则
 *  "预检补完 → 仍按不可判定缺项拒"就成了死循环。 */
export function deliveredOf(
  session: SessionLogFace | undefined,
  target: string,
  cwd: string | undefined,
): DeliveryWatermark {
  return (
    preflightDelivered.get(sessionTargetKeyOf(session?.id, resolveTarget(target, cwd))) ??
    NO_DELIVERY
  );
}

/** 构造只读评估环境；会话不可得 / 两条读法都拿不到记录 → `undefined`（上层走 `undeterminable`）。
 *  `cwd` 由调用方传进来而不在这里实时获取：读时基线与评估侧必须吃**同一个**目录值。 */
export function buildEvalContext(
  session: SessionLogFace | undefined,
  target: string,
  gating: {
    readonly cwd: string | undefined;
    readonly refPolicy: RefSearchPolicy;
    readonly messages: DangerGuardMessages;
    readonly ledger: LedgerReader | undefined;
  },
): EvalCtx | undefined {
  const rows = session === undefined ? undefined : ledgerRows(session, gating.ledger);
  const { cwd } = gating;
  const targetN = resolveTarget(target, cwd);
  const base = path.basename(targetN);
  // 单一 return（本仓 lint 开了 consistent-return 且 treatUndefinedAsUnspecified）：
  // 会话缺席与取证不可得都归到同一个 `undefined` 出口，上层一律按"不可判定"降级。
  return rows === undefined || session === undefined
    ? undefined
    : {
        ...rows,
        cwd,
        targetN,
        base,
        stems: buildStems(base),
        norm: (value) =>
          typeof value === "string" && value.length > 0 ? resolveTarget(value, cwd) : undefined,
        refPolicy: gating.refPolicy,
        messages: gating.messages,
      };
}

/** 登记一次有效的引用探查：记 refs 证据，并登记它顺带覆盖了哪些层。 */
function rememberScopeHitInto(
  ledger: CallLedger,
  layers: readonly FactLayer[],
  targetPath: string | undefined,
  callId: string | undefined,
  seq: number,
): void {
  const key = remember(ledger.refCalls, callId, seq);
  const covered = layers
    .filter((layer) => scopeCoversLayer(targetPath, layer))
    .map((layer) => layer.need);
  if (covered.length > 0) {
    ledger.layersByCall.set(key, covered);
  }
}

/** 单条 tool/call 的分类输入（name + 参数 + 结果配对键）。
 *
 *  四个字段**全部**从 shared 的 `ToolCallRecord` 取形，本文件不各自重述：
 *  `callId` / `seq` 直接 `Pick`（`seq` 是**入参数组的切片下标**，不是官方 `SessionSeq`——
 *  消费方按窗口切片读流，切片下标才是它们的游标语义）；`name` 取已收窄的必选串；
 *  `a` 是已解析的参数。 */
export type ToolCall = Pick<ToolCallRecord, "callId" | "seq"> & {
  readonly name: ToolCallRecord["name"];
  readonly a: ToolCallRecord["arguments"];
};

/** 把目标放数组里的工具（`read_multiple_files` 一类）。只读单值会让一次多目标调用在预检
 *  侧漏判"这次读的是哪个文件"。 */
const CALL_PATH_ARRAY_KEYS = ["paths", "file_paths", "filePaths"] as const;

/**
 * 文件工具声明的目标路径。
 *
 * 判定侧（门禁要哪个文件取证）走 `editTargetPath`，取证侧（模型对哪个文件做过动作）**必须
 * 同一个键形**——两侧不同键时，模型照门禁要求做了动作却永远记不上证据（静默死锁）。
 * `editTargetPath` 认 `file_path ?? path`（edit/write）与 `path`（str_replace_editor），
 * 而 read/view 不在它的表内（它只管"要不要过门"），故在此补齐同样的双键宽容，并收数组键；
 * 预检的 A 面据此认这次读的目标，判定侧据此认这次写落在哪。
 */
export function callPathsOf(name: string, args: Record<string, unknown>): string[] {
  const gatePath = editTargetPath(name, args);
  if (gatePath !== null) {
    return [gatePath];
  }
  const targets: string[] = [];
  const candidate =
    name === "str_replace_editor" ? args["path"] : (args["file_path"] ?? args["path"]);
  const single = nonEmptyStr(candidate);
  if (single !== undefined) {
    targets.push(single);
  }
  for (const key of CALL_PATH_ARRAY_KEYS) {
    const value = args[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        const parsed = nonEmptyStr(item);
        if (parsed !== undefined && !targets.includes(parsed)) {
          targets.push(parsed);
        }
      }
    }
  }
  return targets;
}

/** 单目标形态（只认第一个声明目标）。 */
export function callPathOf(name: string, args: Record<string, unknown>): string | undefined {
  return callPathsOf(name, args)[0];
}

/** 引用型调用记录：按工具名对应的判据规则取签名与作用域，命中后给 refs，或记下等待收窄的路径。 */
function applySearchCall(
  ctx: EvalCtx,
  ledger: CallLedger,
  layers: readonly FactLayer[],
  call: ToolCall,
  criterion: RefSearchCriterion,
): void {
  // 两套规则读的参数字段不同（见 `ref-search-policy.ts` 的 RefSearchCriterion 注释）。规则由
  // **工具名映射**决定，不看名字本身：第三方语义检索工具声明进严格名单后走的就是这一支。
  const relativeScope = criterion === "strict-relative";
  const sig = relativeScope
    ? `${sigOf(call.a["query"], call.a["queries"])} ${sigOf(call.a["fts"], call.a["vector"])}`
    : sigOf(call.a["pattern"], call.a["include"]);
  const hits = sigHitsOf(ctx, sig);
  const targetPath = relativeScope
    ? ctx.norm(call.a["root"])
    : ctx.norm(call.a["path"] ?? call.a["file_path"]);
  // 没给作用域参数时，工具的默认作用域就是会话 cwd：按它判项目级检索，
  // 否则一次真实检索会因为"参数缺省"被整条丢掉，模型补完也永远记不上证据。
  const scopePath = targetPath ?? ctx.cwd;
  if (relativeScope) {
    // 严格规则多一条通路：签名可以不含文件名、只含目标的相对路径片段（防 index.ts 撞名顶包）。
    const rel = relOf(ctx, ctx.targetN);
    if (!hits && !(rel.length > 0 && sig.includes(rel))) {
      return;
    }
  } else if (!hits) {
    return;
  }
  // 命中文件名但作用域不对（搜文件自身 / 兄弟目录）→ 不当证据，但记下位置供收窄提示用。
  if (isProjectScopeOf(ctx, scopePath)) {
    rememberScopeHitInto(ledger, layers, scopePath, call.callId, call.seq);
  } else if (targetPath !== undefined) {
    ledger.narrowAdds.add(relOf(ctx, targetPath));
  }
}

/** 对单条 tool/call 分类记录：只有检索型进记录（按实时读取的 refPolicy 的工具名映射）。 */
function applyToolCall(
  ctx: EvalCtx,
  ledger: CallLedger,
  layers: readonly FactLayer[],
  call: ToolCall,
): void {
  const criterion = ctx.refPolicy.criteria.get(call.name);
  if (criterion !== undefined) {
    applySearchCall(ctx, ledger, layers, call, criterion);
  }
  // 名单外的工具（bash / 未知名 / 未列入的第三方检索）不参与取证记录。
}

/** 第一遍：tool/call 记录（成败未知先挂起，等第二遍回填）。
 *  解析骨架复用 shared 的 `scanToolEvents`（arguments 双形态 / view 判定 / 坏参标记），
 *  此处只做引用面分类。坏参（JSON 语法非法）跳过记录。 */
export function scanToolCalls(ctx: EvalCtx, layers: readonly FactLayer[]): CallLedger {
  const ledger: CallLedger = {
    refCalls: new Map(),
    layersByCall: new Map(),
    narrowAdds: new Set(),
  };
  for (const call of ctx.calls) {
    if (!call.badArguments) {
      applyToolCall(ctx, ledger, layers, {
        name: call.name,
        a: call.arguments,
        callId: call.callId,
        seq: call.seq,
      });
    }
  }
  return ledger;
}

/** 第二遍结算的中间态。 */
interface ResultState {
  refsSeq: number;
  layerSeq: Map<FactNeed, number>;
  refsFailed: boolean;
}

/** 对单条 tool/result 回填成败（callId 串联）。 */
function settleResultEvent(
  state: ResultState,
  ledger: CallLedger,
  cid: string,
  isError: boolean,
): void {
  const refCall = ledger.refCalls.get(cid);
  if (isError) {
    // 失败：不算证据（被门禁自己拒掉的检索落到这里，它的 tool/call 在日志里但没有产出）。
    if (refCall !== undefined) {
      state.refsFailed = true;
    }
    return;
  }
  if (refCall !== undefined) {
    state.refsSeq = Math.max(state.refsSeq, refCall);
    // 该次检索顺带覆盖的层同步计为证据。失败检索在上面已跳过，所以"grep 了个不存在的路径"
    // 既不给 refs 也不给层证据——同一原则，不留偏门。
    for (const need of ledger.layersByCall.get(cid) ?? []) {
      state.layerSeq.set(need, refCall);
    }
  }
}

/**
 * 第二遍：tool/result 回填成败。
 *
 * 无 callId 的调用等不到成败回填：**状态未知，不是成功**。真宿主先 append tool/call 再
 * dispatch，所以一条还没执行（或执行失败、被取消、被别的插件 block 掉）的调用在日志里长得
 * 和成功的一模一样；整条按成功收编等于让"准备 grep"变成"grep 过"。
 *
 * 反方向的代价（模型真搜过却被判未取证）是**可见的**：门禁拒一次并把"从未检索"写进理由，
 * 模型照做一次带 callId 的检索就解开了。而 fail-open 的终点是一条静默放行的编辑。两条路的
 * 终点不对称，所以取保守的那条。
 */
export function resolveResultLedger(ctx: EvalCtx, ledger: CallLedger): ResultLedger {
  const state: ResultState = {
    refsSeq: -1,
    layerSeq: new Map(),
    refsFailed: false,
  };
  for (const result of ctx.results) {
    settleResultEvent(state, ledger, result.callId, result.isError);
  }
  return {
    refsSeq: state.refsSeq,
    layerSeq: state.layerSeq,
    refsFailed: state.refsFailed,
  };
}

/** 缺项组装的输入（由 `evidenceFor` 结算好，`assembleGaps` 只做产出）。 */
export interface GapInput {
  readonly refsSeq: number;
  readonly newFile: boolean;
  readonly tier: FactTier;
  readonly narrowAdds: ReadonlySet<string>;
  readonly refsFailed: boolean;
  readonly layers: readonly FactLayer[];
  readonly layerSeq: ReadonlyMap<FactNeed, number>;
  /** A 面刚发送的证据水位（键命中时给出，否则 `NO_DELIVERY`）。由 `evidenceFor` 实时读取，
   *  不让下游自己查表——缺项裁定与发送水位的键形必须同源。 */
  readonly delivered: DeliveryWatermark;
}

/** refs 等待收窄路径的 hint 文案。提成模块级函数：嵌进 `gaps.push` 的三元里会超
 *  `unicorn/max-nested-calls` 上限。 */
const narrowScopeHint = (messages: DangerGuardMessages, narrowAdds: ReadonlySet<string>): string =>
  fillTemplate(messages.gapNarrowScope, {
    paths: [...narrowAdds].slice(0, 3).join(messages.listSeparator),
  });

/** 层缺项的 hint 文案（同样为 max-nested-calls 提成模块级函数）。 */
const layerDirHint = (ctx: EvalCtx, dir: string): string =>
  fillTemplate(ctx.messages.gapLayerDir, { dir: relOf(ctx, dir) });

/** refs 侧裁定（已满足 = 有过一次**成功**的名单内检索，或 A 面发送过一份可作凭证的引用扫描）。
 *  引用面不由本文件内容决定，故 A 面那条也不参与新鲜度比对。
 *  成因优先级：等待收窄的路径没覆盖到 > refs 失败 > 从未 refs；只有 narrow 带位置 hint。 */
function collectRefsVerdict(
  messages: DangerGuardMessages,
  input: GapInput,
  gaps: FactGap[],
  done: FactNeed[],
): void {
  if (input.refsSeq >= 0 || input.delivered.refsSeq >= 0) {
    done.push("refs");
    return;
  }
  let refsWhy: NeedWhy;
  if (input.narrowAdds.size > 0) {
    refsWhy = "narrow";
  } else if (input.refsFailed) {
    refsWhy = "failed";
  } else {
    refsWhy = "never";
  }
  gaps.push({
    need: "refs",
    why: refsWhy,
    ...(refsWhy === "narrow" ? { hint: narrowScopeHint(messages, input.narrowAdds) } : {}),
  });
}

/** 层侧裁定（逐层，仅 high 档走到）：层证据 = 某次**成功**检索的作用域覆盖该层目录。
 *  覆盖到记 done、没覆盖记 gaps，顺序按 `input.layers` 原序。 */
function collectLayerVerdicts(
  ctx: EvalCtx,
  input: GapInput,
  gaps: FactGap[],
  done: FactNeed[],
): void {
  for (const layer of input.layers) {
    if (input.layerSeq.has(layer.need)) {
      done.push(layer.need);
    } else {
      gaps.push({ need: layer.need, why: "never", hint: layerDirHint(ctx, layer.dir) });
    }
  }
}

/**
 * 引用面在这个目标上**不可能凑齐**吗——只在这一形下不再要求 refs（那是死锁，不是一条可执行
 * 的行动）。
 *
 * 判据只覆盖死锁那一形：**名单里只剩严格规则**且**目标落在会话工作区之外**。严格规则除签名
 * 外还要 `root`，而 root 的授权范围归检索插件——只接受本会话工作区之内的 root（工作区外的
 * root 当场被拒）。此时把这条路点出来，模型照着做也会被拒，缺项永远凑不齐。
 *
 * 名单**整条为空**不在这里：那一种由 host 侧的"无法记录"指令明说。
 */
export function refsUnsatisfiable(
  policy: RefSearchPolicy,
  cwd: string | undefined,
  targetN: string,
): boolean {
  const tools = toolsByCriterion(policy);
  return (
    tools["pattern"].length === 0 &&
    tools["strict-relative"].length > 0 &&
    cwd !== undefined &&
    !isAncestorDirOf(cwd, targetN)
  );
}

/** 产出带成因的缺项清单（refs → 层两处的裁定各在自己的 collect 里，本函数只按固定顺序
 *  组装同一对清单）。 */
export function assembleGaps(ctx: EvalCtx, input: GapInput): FactEvidenceInput {
  const gaps: FactGap[] = [];
  const done: FactNeed[] = [];
  if (input.tier !== "low" && !refsUnsatisfiable(ctx.refPolicy, ctx.cwd, ctx.targetN)) {
    collectRefsVerdict(ctx.messages, input, gaps, done);
  }
  if (input.tier === "high") {
    collectLayerVerdicts(ctx, input, gaps, done);
  }
  // 指令里的检索工具名与实际记录用同一份映射（缺它就等于向模型给出错误信息"用 X 搜就行"）。
  const context: FactGapContext = {
    targetName: ctx.base,
    searchPath: projectRootOf(ctx.targetN, ctx.cwd),
    searchPolicy: ctx.refPolicy,
  };
  return {
    gaps,
    done,
    determinate: true,
    newFile: input.newFile,
    ctx: context,
  };
}

/** `evidenceFor` 的档位与检索面入参（四者都要读设置运行时值，故**必传**：可选参数会留下
 *  "缺省升档 / 缺省名单 / 缺省语言"的回退分支，而唯一的调用方永远传全——留着就是测不到的死分支）。 */
export interface EvidenceGating {
  readonly tier: FactTier;
  readonly extraTestDirs: readonly string[];
  /** 会话当前工作目录（每次调用算一次）。 */
  readonly cwd: string | undefined;
  readonly refPolicy: RefSearchPolicy;
  readonly messages: DangerGuardMessages;
  /** 记录读取接口（注册表缺席时为 `undefined` ⇒ 走回退扫描）。 */
  readonly ledger: LedgerReader | undefined;
}

/**
 * 判定模型是否对目标文件取过证（严格举证）→ 产出带成因的缺项清单：
 *
 *  - 引用侧：成功用**名单内**的检索工具搜过它（搜到空 = "无引用"也是有效确认）。工具名 →
 *    判据规则按映射走，不再按名字硬编码分支。
 *  - 路径按会话 cwd 归一后比较（模型常报相对路径）。
 *  - `determinate=false`：会话历史不可得 → 交互式确认（首拒仍先给行动清单）。
 *
 * 先读后改策略不在本函数：未读先改由官方 `fs-observation-policy` 判 `FS_NOT_OBSERVED`，版本推进由它
 * 把观测到的 version 当 CAS 基底——本包不记读、不比 mtime。
 *
 * 主流程：`buildEvalContext` 构造只读环境 → `scanToolCalls`/`resolveResultLedger` 分两遍结算
 * → `assembleGaps` 产出缺项。
 *
 * @param session 会话投影（宿主侧从 `exec.agent.session` 取）。
 * @param target  目标路径（模型报的原始形，可能是相对）。
 * @param creatable 本次调用是否有能力创建它（write/create）。
 * @param gating  档位 / 追加层目录 / 检索判据 / 文案表 / 记录读取接口。
 */
export function evidenceFor(
  session: SessionLogFace | undefined,
  target: string,
  creatable: boolean,
  gating: EvidenceGating,
): FactEvidenceInput {
  const ctx = buildEvalContext(session, target, gating);
  if (ctx === undefined) {
    // 记录不可得 ≠ 什么都没做过：A 面的水位是插件本地记录，这一支也要剔除。
    return undeterminable(deliveredOf(session, target, gating.cwd));
  }
  const presence = presenceOf(ctx.targetN);
  // 键形唯一来源在 sessionTargetKeyOf：A 面的发送水位按它读写，键形不同源就互相读不到。
  const lenKey = sessionTargetKeyOf(session?.id, ctx.targetN);
  const delivered = preflightDelivered.get(lenKey) ?? NO_DELIVERY;
  const projectRoot = projectRootOf(ctx.targetN, ctx.cwd);
  const layers = existingLayersOf(ctx.targetN, projectRoot, gating.extraTestDirs);
  const ledger = scanToolCalls(ctx, layers);
  const resolved = resolveResultLedger(ctx, ledger);
  // 新建豁免：目标**确凿不存在**（ENOENT）**且**本次调用有能力创建它。两个条件都不能少：
  // ① 对已存在文件执行 write 是全量覆盖，仍要探引用面；② `presence` 为 "unknown"
  //（EACCES/ENOTDIR/ELOOP）不等于"新文件"——把读不到的文件当新的，等于让权限问题替模型免掉举证。
  const newFile = presence === "absent" && creatable;
  return assembleGaps(ctx, {
    refsSeq: resolved.refsSeq,
    newFile,
    tier: gating.tier,
    narrowAdds: ledger.narrowAdds,
    refsFailed: resolved.refsFailed,
    layers,
    layerSeq: resolved.layerSeq,
    delivered,
  });
}
