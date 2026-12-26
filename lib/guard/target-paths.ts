// lib/guard/target-paths.ts —— 目标路径的两种"不是模型字面量"的形：**归一形**与**官方真实路径形**。

import path from "node:path";
import {
  fieldOf,
  isAncestorDirOf as isAncestorPathOf,
  isPathInside,
} from "@jayyuen66/dsh-plugin-shared/tool";

import type { FsTarget } from "@deepseek-ai/dsh-fs";

import { lruPut } from "./lru.ts";

/** 本模块对宿主 fs 面的**最小需求**：只 `processPath` 一位（本模块不碰 `node:fs`，
 *  只收宿主注入的这一位）。
 *  官方 `FileSystem.processPath(target: FsTarget): string` 是同步接口；后端可以拒绝，
 *  拒绝只表示"少一形"，不是放行。 */
export type PathsOnly = Pick<FsTargetHostFace, "processPath">;

/** 为 `PathsOnly` 提供 `processPath` 的官方声明来源。
 *  写成 `interface` 而不是 `Pick<FileSystem, ...>`：`FileSystem` 是 abstract class（含
 *  `Service` 基类的全部成员），`Pick` 它会把无关的成员也带进结构比较。这里的形状与官方
 *  方法签名逐字一致，`Pick<FileSystem, "processPath">` 反向可赋值到本类型。 */
interface FsTargetHostFace {
  readonly processPath: (target: FsTarget) => string;
}

/** 路径归一化：相对路径按会话 cwd 解析（模型常报相对路径），绝对路径也折成规范形。
 *  cwd 缺席时的**相对**路径原样交回——那时 `process.cwd()` 是插件进程的目录，与工具的
 *  执行世界无关，拿它归一是猜。
 *
 *  绝对形为什么也要折：这份形同时是 `officialPaths` 的**键**。`/w/./.ssh/id_rsa`、
 *  `/w/x/../.ssh/id_rsa`、`/w/.ssh/id_rsa/` 与 `/w/.ssh/id_rsa` 是同一个文件，不归一就
 *  各占一格——官方通道按其中一种写法记下真实路径，换一种写法来判时缓存 miss，于是这一
 *  形缺席、待判形态少一个。归一之后四种写法落进同一格。 */
export const resolveTarget = (
  value: string,
  cwd: string | undefined,
  pathImpl: typeof path = path,
): string => {
  if (value.length === 0) {
    return value;
  }
  if (pathImpl.isAbsolute(value)) {
    return pathImpl.resolve(value);
  }
  // 远端执行世界可能与本机不同方言：POSIX 宿主收到 Windows 绝对路径时 `path.isAbsolute`
  // 判否，按宿主方言解析会把 `C:\repo\a` 折成 cwd 下的一条相对名，官方形键随之永远读不到。
  // 注入 pathImpl 让非 POSIX 宿主也能验证这一支（同 edits.resolveAgainstCwd 的 pathImpl）。
  if (path.win32.isAbsolute(value)) {
    return path.win32.normalize(value);
  }
  return cwd === undefined || cwd.length === 0 ? value : pathImpl.resolve(cwd, value);
};

/** **官方通道**交出的目标真实路径（`归一后的目标 → 该执行世界里的绝对路径`）。
 *  写入接口是 `fs/observed`（后端每观察一个目标就报一次，`FsTarget` 是它自己的解析结果 ⇒
 *  零额外 I/O）。
 *  读取接口是同步的（本模块的 `resolvedFormsOf`）——`tools.guard` 是同步谓词而官方 `resolve`
 *  是 async，miss 就只剩本机 `realpathSync` 那一形（照旧并列参与）。
 *  陈旧只是**多一形**（判定取并集）：软链被重新指向后旧值仍在，最坏是多拦一次；漏拦的方向
 *  只可能来自"少一形"，而这一个不减少任何形。 */
const officialPaths = new Map<string, string>();

/** 官方形按**执行世界**分格：同一绝对路径在本机与远端/沙箱后端是不同的文件。
 *  会话 id 在两侧都拿得到（写入侧是 `fs/observed` 的 actor）。 */
const scopedKey = (scope: string, key: string): string => `${scope}\u0000${key}`;

/** 这张表的容量，单独给而不共用 `LEDGER_CAP`：它的写入由**外部事件**决定——`fs/observed`
 *  对会话碰到的每一个文件都发一次，200 条在大会话里会被冲成一件摆设（而写类调用本来有
 *  Layer 2 兜着，这张表的价值恰恰在"上一次调用碰过的路径这次被改"）。
 *  放大到 1000 的代价是定长的：一条 = 两个路径串，最坏几百 KB，且仍由 LRU 硬界住。 */
const OFFICIAL_PATH_CAP = 1000;

/** 官方那一形的键（写读两侧共用 `resolveTarget` 的绝对形）。收成一个构造不是因为短：
 *  写侧与读侧各写一遍归一时，少一个 `path.resolve` 都不会编译报错，只会让这一形永远读不到
 *  ——与本包其余几个键形同一条经验。 */
export const officialPathKeyOf = (target: string, cwd: string | undefined): string =>
  resolveTarget(target, cwd);

/** 同步读取接口：这一个目标有没有官方那一形（`undefined` = 没到手，判定退回另两形）。 */
export const officialPathOf = (
  target: string,
  cwd: string | undefined,
  scope = "",
): string | undefined => officialPaths.get(scopedKey(scope, officialPathKeyOf(target, cwd)));

/** 记下官方通道交出的一形。`undefined` = 这一形没到手（解析失败 / 后端拒绝），不记空值：
 *  键在而值空会让读侧以为"官方说这个目标没有真实路径"，那是一句它从没说过的话。 */
export function rememberOfficialPath(
  target: string,
  cwd: string | undefined,
  real: string | undefined,
  scope = "",
): void {
  // 空串同样是"没到手"：记下去会让读侧以为官方给出了一个空路径，并把它塞进待判并集。
  if (real !== undefined && real.length > 0) {
    lruPut(
      officialPaths,
      scopedKey(scope, officialPathKeyOf(target, cwd)),
      real,
      OFFICIAL_PATH_CAP,
    );
  }
}

/** `fs.processPath` 的"给不出就没有这一形"包装：官方定义的是同步接口，但后端可以拒绝
 *  （远端/沙箱那一边本就未必能交出进程路径），拒绝只表示少一形，不是放行。 */
function processPathOf(fs: PathsOnly, target: FsTarget): string | undefined {
  let real: string | undefined;
  try {
    real = fs.processPath(target);
  } catch {
    return undefined as string | undefined;
  }
  return real;
}

/** 后端自己报的一次观察（`fs/observed`）⇒ 顺手记下它的官方真实路径，零额外 I/O。
 *  ⚠ 这是 **emit** 模式的事件，官方明说监听器必须同步、**抛错会让那次工具调用失败**
 *  （dsh-fs 的 `fs/observed` 注释："throws fail the tool call"）——本包绝不能成为别人
 *  写盘失败的原因，所以整趟包在 try 里：载荷不像官方 `FsTarget` 时什么都不记就是了，
 *  少一形从来不是放行。（`processPathOf` 自己那道 try 是第二道保险：后端拒绝 `processPath`
 *  时只丢这一形。）
 *  只记**绝对**的 `displayPath`：相对形与远端 URI 没有 cwd 就归一不了，而键形必须与读侧
 *  逐字同源（见 officialPaths 的注释），猜一种归一等于造一个永远读不到的键。 */
const actorIdOf = (actor: object | undefined): string => {
  if (actor === undefined) {
    return "";
  }
  // 官方 `fs/observed` 第三参是 `ToolExecution`：会话在 `agent.session.id`（顶层没有 id）。
  const id: unknown = fieldOf(fieldOf(fieldOf(actor, "agent"), "session"), "id");
  return typeof id === "string" ? id : "";
};

export function rememberObservedPath(
  fs: PathsOnly | undefined,
  target: FsTarget,
  actor?: object,
): void {
  try {
    if (
      fs !== undefined &&
      (path.isAbsolute(target.displayPath) || path.win32.isAbsolute(target.displayPath))
    ) {
      const scope = actorIdOf(actor);
      rememberOfficialPath(target.displayPath, undefined, processPathOf(fs, target), scope);
    }
  } catch {
    // gates-allow: 这是给「下一次判定」记的旁路表，不是这次工具调用的结果；preflight 面板
    // 抛错（对象被冻结、displayPath 形状怪）时若往外传，代价是别人那次调用直接失败。
  }
}

/** 卸载清理：插件换代时作废全部官方形——换代之间软链可能被重新指向、后端可能整个换掉，
 *  留着旧形等于拿上一代的盘判这一代（这一个传入的是**密钥检查判定**，不与纯路径映射同列）。 */
export function clearOfficialPaths(): void {
  officialPaths.clear();
}

/** 宿主注入的**本机形**解析：`realpathSync` 那一形（解析不出来交 `undefined`）。
 *  注入而不是 import：
 *  本模块不 import `node:fs`，而它正是"宿主这一层付得起的同步解析"。 */
export type LocalRealpath = (target: string, cwd: string | undefined) => string | undefined;

/** 一次调用最多为多少个目标做同步本机解析。 */
export const MAX_RESOLVED_TARGETS = 64;

/**
 * 声明目标的解析形表（`声明原文 → 真实路径**清单**`）：宿主注入的本机形与官方后端形并列，
 * **判定取并集**——两形从不互相替换，所以"官方那一形陈旧/缺席"只会少拦不会多放。
 *
 * 为什么单列到本模块：它归属的关注点正是本模块的名字（"不是模型字面量的那两种形"）。
 * host 只负责"把本机那个解析注入进来"，判定侧（读并集）与这里同处一份文件，键形不同源的
 * 空间就没了。
 *
 * 一形都没到手的目标**不占键**：读侧据此分得清"没有解析形"与"有一个空清单"，
 * 而占着键交空数组会把这两件事说成同一件。
 *
 * 本机形是**同步** I/O，目标清单却由模型参数直接决定（`paths` / `file_paths` 数组可很长）。
 * 只对前 {@link MAX_RESOLVED_TARGETS} 个目标做本机解析，其余仍查官方形（纯内存读）并参与
 * 声明形判定：超出上限减少的是“多一形”，不会把声明的目标本身放过去。
 *
 * @param targets - 一次调用声明的目标（声明形，未归一）。
 * @param cwd - 会话工作目录（相对目标按它归一）。
 * @param localRealpath - 宿主注入的本机形解析。
 * @returns 目标 → 解析形清单（无原型对象，键全部是自有属性）；无解析形的目标不出现在表里。
 */
export function resolvedFormsOf(
  targets: readonly string[],
  cwd: string | undefined,
  localRealpath: LocalRealpath,
  scope = "",
): Record<string, string[]> {
  const table: Record<string, string[]> = {};
  Object.setPrototypeOf(table, null);
  let index = 0;
  for (const target of targets) {
    const union = new Set<string>();
    if (index < MAX_RESOLVED_TARGETS) {
      const local = localRealpath(target, cwd);
      if (local !== undefined) {
        union.add(local);
      }
    }
    index += 1;
    const official = officialPathOf(target, cwd, scope);
    if (official !== undefined) {
      union.add(official);
    }
    if (union.size > 0) {
      table[target] = [...union];
    }
  }
  return table;
}

/** `path` 是否就是 `root` 或落在它之下（判据本体已收进 shared `lib/path-scope`）。
 *
 * 这里用二元签名与宿主 `path` 缺省：本模块的消费方（host 的判定链）不注入平台实现，
 * 而它跑在宿主平台上，`path` 正是那一份。四个边界（等值、`..cache`、跨盘符绝对 rel、
 * 空 rel）由 shared 的同一条不变式固定，本文件不再写第二份。
 *
 * @param root      绝对目录。
 * @param candidate 待判的绝对路径。
 * @returns 自身与所有后代为 true。 */
export function isInside(root: string, candidate: string): boolean {
  return isPathInside(root, candidate, path);
}

/** `candidate` 是否为 `target` 的**祖先目录**（目标自身不算）。
 *  这是「引用取证的作用域判据」与「项目根的回落取值」共用的**同一条不变式**，故单列一处：
 *  两处一旦不同源，就会出现「门禁教模型去搜的位置，门禁自己又不认」——模型怎么照做都
 *  攒不满凭证。 */
export const isAncestorDirOf = (candidate: string, target: string): boolean =>
  isAncestorPathOf(candidate, target, path);
