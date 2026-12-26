// lib/guard/sandbox-scope.ts —— **宿主沙箱管辖范围**：哪些灾难目标该让给宿主去拦。

import path from "node:path";
import { isPathInside } from "@jayyuen66/dsh-plugin-shared/tool";
import { asOsPath } from "./path-format.ts";
import type { OsPath, PathApi } from "./path-format.ts";
import type { BashDenialKey } from "./danger-rules.ts";
import { SANDBOX_COVERED, disasterTargetPathOf } from "./danger-rules.ts";
import type { Fix } from "./fix.ts";
import { knownGuardPresetOf } from "./mode-policy.ts";
import type { PolicyFacts } from "./mode-policy.ts";

/** 规范形折法：宿主用自己的同步解析实现注入。解析不出来交回 `undefined`。 */
export type Canonicalize = (absolutePath: string) => string | undefined;

/** `ctx.shell` 的读取：本包只探**执行器自报的沙箱模式**这一位。
 *  取不到即当"这个执行器不沙箱"——方向保守（见 `sandboxDropsOf`）。 */
interface ShellFace {
  readonly sandboxMode?: unknown;
}

/** `ctx.sandboxPolicy` 的读取：本包只调 `resolve` 一位。 */
interface SandboxPolicyFace {
  resolve: (request?: { session?: unknown; parent?: symbol }) => unknown;
}

/** `ctx.shell` 形状守卫。**不探 `sandboxMode` 的具体取值**（本包只问"它有没有报"）。 */
const isShellFace = (value: unknown): value is ShellFace =>
  typeof value === "object" &&
  value !== null &&
  ((value as { sandboxMode?: unknown }).sandboxMode === undefined ||
    typeof (value as { sandboxMode?: unknown }).sandboxMode === "string");

/** `ctx.sandboxPolicy` 形状守卫。 */
const isSandboxPolicyFace = (value: unknown): value is SandboxPolicyFace =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { resolve?: unknown }).resolve === "function";

/** 沙箱**确实在拦文件效应**的两种 mode（`danger-full-access` 绕开限制，故不在列）。
 *  只认这两个字面量：宿主将来加 mode 时这里取不到 ⇒ 不让出 ⇒ 保守。 */
const CONFINING_MODES: ReadonlySet<string> = new Set(["read-only", "workspace-write"]);

/** 判据用得着的全部部署事实。`undefined` = 这次不让出（由我们处理）。 */
export interface SandboxScope {
  readonly mode: string;
  /** 可写根（**规范形**，已去重）。标成 `OsPath`：它们与目标必须是同一个路径世界。 */
  readonly roots: readonly OsPath[];
}

/**
 * 执行器**自报**的、确实在拦的模式；自报不沙箱、读不到、或不在拦的两档之内 ⇒ `undefined`。
 *
 * 只凭策略那条返回值判断时，一个自报"不沙箱"的执行器配上一条说自己在拦的策略就能骗到让出——
 * 而让出之后没人再拦截。
 */
function confiningShellModeOf(shellRaw: unknown): string | undefined {
  let out: string | undefined;
  if (isShellFace(shellRaw)) {
    const declared = shellRaw.sandboxMode;
    if (typeof declared === "string" && CONFINING_MODES.has(declared)) {
      out = declared;
    }
  }
  return out;
}

/**
 * 显式授予的额外可写根（`SandboxExecutionPolicy.additionalWritableRoots`）。
 *
 * **读不出来就整份不留 scope**，而不是丢掉那一个：根表不完整时 `sandboxDropsOf` 会把
 * 落在被丢根之下的目标判成"谁都没包住"⇒ 沙箱完全覆盖 ⇒ 让出，而那段删除其实会真实
 * 执行完。宿主没给这一位、与"给了但读不出"，是两个方向；前者按没有额外 grant 处理。
 *
 * @returns 可参与包含性判定的根；形状不可信时 `undefined`。
 */
function additionalRootsOf(value: unknown): readonly string[] | undefined {
  let out: readonly string[] | undefined;
  if (value === undefined) {
    out = [];
  } else if (Array.isArray(value)) {
    const readable = value.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
    out = readable.length === value.length ? readable : undefined;
  }
  return out;
}

/**
 * 该 mode 下的可写根（**规范形**、去重）。
 *
 * `workspace-write` = 工作区根 + 显式授予的额外目录 + `/tmp` + 平台临时区
 *（官方 `writableRoots` 的语义）。
 *
 * `workspaceRoot` 读不出（非字符串 / 空串）时交回 `undefined`：根表缺了工作区根，
 * 工作区里的目标会显得"谁都没包住"，于是被判成沙箱完全覆盖而让出——而那正是
 * `workspace-write` 允许真实删完的地方。`/tmp` 与平台临时区照常可算，但它们**不能**
 * 代替工作区根，所以这里不按"其余照常"处理（见 `additionalRootsOf` 的同一条规则）。
 *
 * 规范化失败的规则与官方一致：**解析不出来就不算可写**
 *（官方原话 "a missing root matches nothing until it exists — the conservative outcome"）。
 * 落到实现上是整份不留 scope：跳过那一个会让其余根推出不完整的包含性结论，方向是放行。
 */
function writableRootsOf(
  workspaceRoot: unknown,
  additionalWritableRoots: readonly string[],
  canonicalize: Canonicalize,
  tempDir: string,
  platform: NodeJS.Platform,
): OsPath[] | undefined {
  let roots: OsPath[] | undefined;
  if (typeof workspaceRoot === "string" && workspaceRoot.length > 0) {
    const collected: OsPath[] = [];
    const terminalExtra = platform === "win32" ? [] : additionalWritableRoots;
    let complete = true;
    for (const candidate of [workspaceRoot, ...terminalExtra, "/tmp", tempDir]) {
      const canonical = canonicalize(candidate);
      // 解析不出来就不算可写（官方同一条保守规则）。不能跳过这一个继续用其余根：
      // 少一个可写根会让落在它之下的目标显得“谁都没包住”，包含性判定据此把删除让给
      // 沙箱，而沙箱对这一个恰恰可能是放行的。根表不完整 ⇒ 整份不留 scope。
      if (canonical === undefined) {
        complete = false;
        break;
      }
      const branded = asOsPath(canonical);
      if (!collected.includes(branded)) {
        collected.push(branded);
      }
    }
    roots = complete ? collected : undefined;
  }
  return roots;
}

/** 两条读取路径共用同一条入参规则：缺失（undefined / null）都按 `{}` 问，不把 null 交给
 *  官方服务（它的形参是 `Session | undefined`）。嵌套工具调用携带的父执行令牌
 *  必须一并交给宿主，否则读到的档位会漏掉父执行已经获准的升权。 */
function resolvePolicyOf(policyRaw: SandboxPolicyFace, session: unknown, parent?: symbol): unknown {
  const named = session ?? undefined;
  if (named === undefined && parent === undefined) {
    return policyRaw.resolve({});
  }
  return policyRaw.resolve({
    ...(named === undefined ? {} : { session: named }),
    ...(parent === undefined ? {} : { parent }),
  });
}

/**
 * 策略解析出来的管辖范围；mode 不在拦、解析不全、根表不可信、或一个可写根都拿不到时
 * `undefined`。
 *
 * 入参形状照官方 `tool-bash` 自己的读法（`sandboxPolicy.resolve(exec.agent === undefined
 * ? {} : { session })`）：官方在"执行器自报在拦"时**要求** `sandboxPolicy` 在场
 *（否则 bash 工具加载期就抛），所以两个一起读才是完备的判据。
 */
interface ResolvedPolicyInput {
  readonly canonicalize: Canonicalize;
  readonly tempDir: string;
  readonly platform: NodeJS.Platform;
  readonly parent?: symbol;
}

function scopeOfResolvedPolicy(
  policyRaw: SandboxPolicyFace,
  session: unknown,
  input: ResolvedPolicyInput,
): SandboxScope | undefined {
  const { canonicalize, parent, platform, tempDir } = input;
  let scope: SandboxScope | undefined;
  const resolved: unknown = resolvePolicyOf(policyRaw, session, parent);
  if (typeof resolved === "object" && resolved !== null) {
    const { mode, workspaceRoot, additionalWritableRoots } = resolved as {
      mode?: unknown;
      workspaceRoot?: unknown;
      additionalWritableRoots?: unknown;
    };
    if (typeof mode === "string" && CONFINING_MODES.has(mode)) {
      const additional = additionalRootsOf(additionalWritableRoots);
      const roots =
        additional === undefined
          ? undefined
          : writableRootsOf(workspaceRoot, additional, canonicalize, tempDir, platform);
      if (roots !== undefined) {
        scope = { mode, roots };
      }
    }
  }
  return scope;
}

/** 临时区读法：字符串 = 宿主进程平台；对象 = 额外指定平台（测试用，避免同一份用例
 *  在 Windows CI 上按宿主平台换结论）。 */
export type SandboxTempRoot =
  | string
  | { readonly tempDir: string; readonly platform: NodeJS.Platform };

/** 带父执行令牌的一次沙箱范围读取。 */
export interface SandboxScopeRead {
  readonly canonicalize: Canonicalize;
  readonly tempRoot: SandboxTempRoot;
  readonly parent?: symbol;
}

/**
 * 读宿主的沙箱管辖范围。**任何一处读不到就交回 `undefined`**，调用方据此不让出。
 *
 * 入参形状照官方 `tool-bash` 自己的读法（`sandboxPolicy.resolve(exec.agent === undefined
 * ? {} : { session })`）：`ctx.shell.sandboxMode` 是**执行器的自报**（`undefined` 表示这个
 * 执行器不沙箱），而官方在"执行器自报在拦"时**要求** `ctx.sandboxPolicy` 在场
 * （否则 bash 工具加载期就抛），所以两个一起读才是完备的判据。
 *
 * @param shellRaw   `ctx.get("shell")` 的**原始值**（形状由本模块判）。
 * @param policyRaw  `ctx.get("sandboxPolicy")` 的原始值。
 * @param session    会话（逐会话的 `sandbox/mode` 覆盖按它解析）；缺席则用部署默认。
 * @param read       规范形折法、临时区读法与父执行令牌。
 */
export function sandboxScopeWithParent(
  shellRaw: unknown,
  policyRaw: unknown,
  session: unknown,
  read: SandboxScopeRead,
): SandboxScope | undefined {
  const tempDir = typeof read.tempRoot === "string" ? read.tempRoot : read.tempRoot.tempDir;
  const platform = typeof read.tempRoot === "string" ? process.platform : read.tempRoot.platform;
  let scope: SandboxScope | undefined;
  if (confiningShellModeOf(shellRaw) !== undefined && isSandboxPolicyFace(policyRaw)) {
    try {
      scope = scopeOfResolvedPolicy(policyRaw, session, {
        canonicalize: read.canonicalize,
        tempDir,
        platform,
        ...(read.parent === undefined ? {} : { parent: read.parent }),
      });
    } catch {
      return undefined as SandboxScope | undefined;
    }
  }
  return scope;
}

/** 无父令牌的读取入口：等价于 `sandboxScopeWithParent` 的 `read.parent` 缺席形态。 */
export function sandboxScopeOf(
  shellRaw: unknown,
  policyRaw: unknown,
  session: unknown,
  canonicalize: Canonicalize,
  tempRoot: SandboxTempRoot,
): SandboxScope | undefined {
  return sandboxScopeWithParent(shellRaw, policyRaw, session, { canonicalize, tempRoot });
}

/**
 * 这些灾难目标是否**全都包不住任何可写根** —— 即沙箱会把它们整个拦下、不留残余。
 *
 * ⚠ 判据是"**包不住**"而不是直觉上的"在可写根之外"，两者不等价，而后者**不安全**：
 * `workspace-write` 的语义是**允许**修改工作区内的文件，于是 `rm -rf ~`（工作区在 `~` 下）
 * 会先删光工作区内容、再在边界外被拒 —— 沙箱是一条路径白名单，**不提供原子性**，
 * 已落下的删除不会回滚。所以"沙箱覆盖了这个目标"必须严格到"它之下没有一丁点可写的东西"。
 * 这条纠正直接决定了可让出范围：`rm -rf ~`、`rm -rf /`、`rm -rf .` 一律**不让出**
 *（它们都包住工作区），只有 `rm -rf /etc/foo`、`rm -rf ~/Downloads` 这类才让出。
 *
 * ⚠ 包含性必须**双向**判：既排除"目标包住可写根"，也排除"目标落在可写根之内"。
 * 只判前一个方向时 `rm -rf ./src`（目标 `/work/src`、可写根 `/work`）会被判成"沙箱整体
 * 拦下"而让出，而 `workspace-write` 恰恰允许写工作区 —— 那条删除会真实执行完。
 * 目标自身可写，就不可能是"被完整覆盖"。
 *
 * ⚠ 等值也必须排除，不能用 `root !== target`：`/w` 与 `/w/`、
 * Windows 上仅大小写不同的两个串是同一个路径。`isPathInside` 自身含等值，于是"两个方向
 * 都不包含"恰好等价于"互不重叠"——同一性不再由字符串相等表达。
 *
 * 反向读法也要留神：`true`（互不重叠）只是本判据的前提，**不是**"沙箱真的盖住了"的证明；
 * 真正的拦截在执行侧（宿主沙箱按自己的策略重解析路径），本函数只回答"这里没有可写的东西
 * 让沙箱放行"。
 *
 * `read-only` 是特例：**一切写都被禁**，所以任何目标都被完全覆盖（不存在"部分成功"）。
 *
 * @param scope    `sandboxScopeOf` 的产出。
 * @param targets  灾难目标的**绝对形**（`disasterTargetPathOf` 的产出；归一不出来的一律
 *                 由调用方先剔掉 ⇒ 这里收到 `undefined` 即整条不让出）。
 */
export function sandboxDropsOf(
  scope: SandboxScope,
  targets: readonly (OsPath | undefined)[],
  pathApi: PathApi = path,
): boolean {
  if (scope.mode === "read-only") {
    // 只读档同样不能替调用方吞掉“归一不出来”的目标：那一个归调用方先剔掉即整条不让出。
    return targets.every((target) => target !== undefined);
  }
  return targets.every(
    (target) =>
      target !== undefined &&
      scope.roots.every(
        (root) => !isPathInside(target, root, pathApi) && !isPathInside(root, target, pathApi),
      ),
  );
}

/**
 * 这次调用**实际处在哪个沙箱模式**（按权限档位分叉的判定要它，见 `lib/guard/mode-policy.ts`）。
 *
 * 与 `sandboxScopeOf` 的分工：那个只回"沙箱**确实在拦**"的两档（`danger-full-access` 不在
 * 列，因为它绕开限制），用途是"该不该让出"；本函数回**原始模式**，用途是"该按哪一列处置"。
 * 两者读同一对宿主服务，前提也一致：执行器自报 `danger-full-access` 时它不拦文件效应，
 * 策略侧再解析出什么模式都不改变这一点——本函数据自报返回 `danger-full-access`，
 * 而不是返回一个与实际环境不符的受限档位。
 *
 * @param shellRaw  `ctx.get("shell")` 的原始值。
 * @param policyRaw `ctx.get("sandboxPolicy")` 的原始值。
 * @param session   会话（逐会话的 `sandbox/mode` 覆盖按它解析）。
 * @returns 三种模式之一；执行器不沙箱或形状不符时 `undefined`（调用方按 `unknown` 处理）。
 */
export function sandboxModeOf(
  shellRaw: unknown,
  policyRaw: unknown,
  session: unknown,
  parent?: symbol,
): string | undefined {
  const shellMode = isShellFace(shellRaw) ? knownGuardPresetOf(shellRaw.sandboxMode) : undefined;
  let mode: string | undefined;
  if (shellMode === "danger-full-access") {
    mode = shellMode;
  } else if (shellMode !== undefined && isSandboxPolicyFace(policyRaw)) {
    try {
      const resolved: unknown = resolvePolicyOf(policyRaw, session, parent);
      if (typeof resolved === "object" && resolved !== null) {
        mode = knownGuardPresetOf((resolved as { mode?: unknown }).mode);
      }
    } catch {
      return undefined as string | undefined;
    }
  }
  return mode;
}

/**
 * 把"沙箱是否完全覆盖这次目标"补齐进档位事实（只有 `rmrf` 用到这一位）。
 *
 * 判据本体仍是本模块的 `sandboxDropsOf`（"目标包不住任何可写根"）；这里只做两件事：
 * 把灾难目标词折成绝对路径、按 `SANDBOX_COVERED` 收窄规则键。空目标集合**明确不让出**——
 * 空数组会让 `every` 永远成立，那是误放行。
 *
 * @param facts   已折好的档位事实。
 * @param key     命中的规则键。
 * @param fixOf   这次命中的结构化出路（灾难目标挂在 `offending` 上；范围确认后才求值）。
 * @param scope   已折好的沙箱管辖范围（`sandboxScopeOf` 的产出；`undefined` = 不让出）。
 * @param cwd     会话当前工作目录（相对目标按它归一）。
 * @returns 补齐 `sandboxCovers` 之后的事实（不让出时原样返回）。
 */
export function sandboxCoveredFacts(
  facts: PolicyFacts,
  key: BashDenialKey,
  fixOf: () => Fix | undefined,
  scope: SandboxScope | undefined,
  cwd: OsPath | undefined,
): PolicyFacts {
  if (scope === undefined || !SANDBOX_COVERED.has(key)) {
    return facts;
  }
  // 出路的路径归一放到管辖范围确认之后再算：范围都解析不出来时没必要展开目标词。
  const fix = fixOf();
  const offending = fix?.role === "disasterTarget" ? fix.offending : [];
  const covered =
    offending.length > 0 &&
    sandboxDropsOf(
      scope,
      offending.map((word) => disasterTargetPathOf(word, cwd)),
    );
  return covered ? { ...facts, sandboxCovers: true } : facts;
}
