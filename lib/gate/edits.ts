// lib/gate/edits.ts —— 本回合被编辑过的文件（门禁的取材面）。
//
// 门禁不能在每次编辑后立刻跑（一次回合里改十几个文件就是十几次全量检查），所以编辑只记路径，
// 等 `agent/turn-stopping` 时按项目根分组、一次批量执行。
//
// 取材复用已有的 `sentinel.toolLedger` 投影（`lib/guard/tool-ledger.ts`）：那份记录已经在折
// `tool/call` 的 name 与 arguments，本模块只按游标增量读它，不另开第二条事件扫描链。
// 路径展开优先走 shared 的 `editPathsOf`：宿主执行什么补丁语法，它就认什么，不另写一份会与宿主
// 漂移的补丁文法；`apply_patch` 的 move 会同时交回源与目的两个路径。shared 拿不到目标时再由
// 本包的 `declaredTargets` 补齐 MCP 的多键形（path / source / destination 等）。

import path from "node:path";
import { editPathsOf, type ToolCallRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { declaredTargets } from "../guard/edit-targets.ts";
import { ledgerRows } from "../guard/evidence.ts";
import type { LedgerReader, SessionLogFace } from "../guard/evidence.ts";
import type { LedgerCallRecord, ResultLedgerRow } from "../guard/tool-ledger.ts";
import { isEditToolName } from "../guard/tool-names.ts";
import type { GateLog } from "./gates.ts";

/**
 * 需要过门禁的扩展名（代码与配置；md/txt/图片等免检）。
 *
 * **不含 `.sh`**：shell 脚本没有稳定的内置检查器，而 `.sh` 会把项目根解析到最近的
 * package.json——`~/.dsh/run-all-tests.sh` 因此把检查落到用户主目录那个 `npm init` 空壳上，
 * 报出一次假失败（上游仓实测）。项目自己的 check 脚本仍然可以通过编辑普通源码间接覆盖它。
 */
export const GATED_EXT =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|rs|py|go|rb|java|kt|kts|scala|c|h|cc|cpp|cxx|hh|hpp|cs|fs|vb|php|swift|json|jsonc|neon|ya?ml|toml|xml|gradle|ini|cfg|conf|mod|sum|lock|sln|csproj|fsproj|vbproj)$/iu;

/** 没有扩展名或扩展名不在上面的构建清单（`makefile` 与 `GNUmakefile` 同样是 Make 的入口）。 */
export const GATED_NAME =
  /^(?:GNUmakefile|Makefile|makefile|CMakeLists\.txt|requirements\.txt|Gemfile|Rakefile|Dockerfile|gradlew|gradlew\.bat|mvnw|mvnw\.cmd|\.rspec|\.eslintrc|\.prettierrc|\.flake8|\.editorconfig|\.clang-tidy|\.cppcheck|\.oxlintrc|\.oxfmtrc|\.pylintrc|pylintrc|checkstyle\.xml|MODULE\.bazel|WORKSPACE|WORKSPACE\.bazel|BUILD\.bazel|\.clang-format)$/u;

/** 默认最多记多少个文件。上限不是性能问题：一回合改几千个文件的极端情形下，
 *  无上限的 Set 会让门禁面自己变成内存问题，而有上限时被淘汰的文件有明确计数。 */
const DEFAULT_MAX_FILES = 500;

export interface EditAccumulatorOptions {
  /** 最多记住多少个文件；非法值（NaN / 负数 / 0 / 小数）一律改用默认值。 */
  readonly maxFiles?: number;
}

/** 一个会话的取材面：文件集与淘汰计数必须跟着会话走，否则 A 会话的编辑会在 B 会话的批次里被跑掉。 */
interface AccScope {
  readonly files: Set<string>;
  dropped: number;
}

/** 回合内编辑文件的累积器：note O(1)，peek 只读，drain 一次取出全部并清空。 */
export class EditAccumulator {
  private readonly scopes = new Map<string, AccScope>();
  private readonly maxFiles: number;

  public constructor(options: EditAccumulatorOptions = {}) {
    // 容量上限必须对任意入参都成立：NaN 会让 `size >= NaN` 永远不成立（永不淘汰、Set 无限增长），
    // 负数会让每次 note 都淘汰一项，0 会让容量实际变成 1——三种都按"没给"处理，改用默认值。
    const configured = options.maxFiles;
    this.maxFiles =
      configured !== undefined && Number.isInteger(configured) && configured > 0
        ? configured
        : DEFAULT_MAX_FILES;
  }

  /** 取一个会话的取材槽；只有真正 note 时才创建，peek/drain 读不到即空。 */
  private slotOf(scope: string): AccScope {
    const held = this.scopes.get(scope);
    if (held !== undefined) {
      return held;
    }
    const created: AccScope = { files: new Set<string>(), dropped: 0 };
    this.scopes.set(scope, created);
    return created;
  }

  /** 收集一个路径：编辑类工具、代码或配置扩展名、且路径非空时才记；因容量上限淘汰时累加计数。 */
  public note(name: string | undefined, filePath: string | undefined | null, scope: string): void {
    if (!isEditToolName(name)) {
      return;
    }
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      return;
    }
    // 只把「全是空白」当空路径；**不改写**文件名本身。POSIX 上首尾空格可以是文件名的一部分，
    // 先 trim 再归一化会把 `a.ts ` 悄悄记成 `a.ts`，门禁于是在另一份文件上给出通过。
    // 归一化只折叠 `a/../b.ts`、`a//b.ts` 这类词法重复，不改变文件身份。
    const normalized = path.normalize(filePath);
    // 扩展名分类容忍尾随空白（`a.ts ` 仍是代码文件），但入集保留原串，不能把分类用的
    // 裁剪结果当成路径本身。
    const gateName = normalized.trimEnd();
    if (!GATED_EXT.test(gateName) && !GATED_NAME.test(path.basename(gateName))) {
      return;
    }
    // 重复编辑要把顺序挪到最近：`Set.add` 对已存在元素不改变顺序，否则"整回合被反复编辑、
    // 也最可能触发门禁失败"的那个文件会因为最早插入而最先被淘汰（淘汰即漏检该根）。
    const slot = this.slotOf(scope);
    slot.files.delete(normalized);
    if (slot.files.size >= this.maxFiles) {
      EditAccumulator.evictOldest(slot);
    }
    slot.files.add(normalized);
  }

  /** 淘汰顺序最旧的一项并累加计数。 */
  private static evictOldest(slot: AccScope): void {
    const [oldest] = slot.files;
    /* v8 ignore next 3 —— 上面那句话的直接推论：这个分支只是为了让类型收窄，正常配置下走不到。 */
    if (oldest === undefined) {
      return;
    }
    slot.files.delete(oldest);
    slot.dropped += 1;
  }

  /** 自上次 drain 以来容量淘汰丢弃的文件数（>0 时调用方 console.warn）。 */
  public droppedCount(scope: string): number {
    return this.scopes.get(scope)?.dropped ?? 0;
  }

  /** 看一眼当前会话的待处理文件，不动队列：根正忙时可以保留到下一回合，避免已取材的编辑被吞掉。 */
  public peek(scope: string): readonly string[] {
    const held = this.scopes.get(scope);
    return held === undefined ? [] : [...held.files];
  }

  /** 取出当前会话的全部去重文件并清空（批处理开始后调用；再次调用返回空数组；同时清零淘汰计数）。 */
  public drain(scope: string): string[] {
    const held = this.scopes.get(scope);
    if (held === undefined) {
      return [];
    }
    const out = [...held.files];
    this.scopes.delete(scope);
    return out;
  }

  /** 会话销毁时把该会话的取材槽一起去掉；未创建的槽是无操作。 */
  public clear(scope: string): void {
    this.scopes.delete(scope);
  }
}

/**
 * 一条路径按**调用发生时**的会话 cwd 归一成绝对路径。
 *
 * 编辑常常给相对路径，而宿主进程的 CWD 与**编辑所属会话**的 cwd 不是一回事：换过目录之后，
 * 按进程 CWD 解析会把文件指到别处（甚至别的项目根），门禁就会对错误的树跑检查。
 * 相对路径在 cwd 缺失或不是绝对路径时**不交回**：留成相对串会被下游的 `path.resolve`
 * 按进程 CWD 再解释一遍，那正是这里要避免的静默错根。
 */
/** Windows 的驱动器相对路径（`C:x.ts` / `C:`）：`path.resolve` 会拿该盘进程 cwd 当基准。
 *  传入 `sep` 而不是读进程平台，测试才能用 `path.win32` 覆盖这一支（三系统同一套判据）。 */
function isWindowsDriveRelativeOf(pathText: string, sep: string): boolean {
  if (sep !== path.win32.sep || pathText.length < 2 || pathText[1] !== ":") {
    return false;
  }
  const third = pathText.at(2);
  return third !== "/" && third !== path.win32.sep;
}

/** Windows 的根相对路径（`\x.ts` / `/x.ts`）：通过 `win32.isAbsolute`，但没有驱动器，
 *  `resolve` 会落到当前盘的进程 cwd。它同样不是无歧义的完整路径，交回 undefined。
 *  UNC（`\\server\share\x.ts`）与带驱动器根的路径不在此列。 */
function isWindowsRootedWithoutDrive(pathText: string, sep: string): boolean {
  if (sep !== path.win32.sep) {
    return false;
  }
  const { root } = path.win32.parse(pathText);
  return root === "/" || root === "\\";
}

function joinedPathOf(
  pathText: string,
  cwd: string | undefined,
  pathImpl: typeof path,
): string | undefined {
  let resolved: string | undefined;
  if (pathImpl.isAbsolute(pathText)) {
    resolved = isWindowsRootedWithoutDrive(pathText, pathImpl.sep)
      ? undefined
      : pathImpl.normalize(pathText);
  } else if (
    isWindowsDriveRelativeOf(pathText, pathImpl.sep) ||
    cwd === undefined ||
    cwd.length === 0 ||
    !pathImpl.isAbsolute(cwd)
  ) {
    // 没有可信基准：交回 undefined，绝不落回进程 cwd（见函数头注释）。
    resolved = undefined;
  } else {
    resolved = pathImpl.resolve(cwd, pathText);
  }
  return resolved;
}

export function resolveAgainstCwd(
  value: string,
  cwd: string | undefined,
  pathImpl: typeof path = path,
): string | undefined {
  // 只把「全是空白」当空路径；**不改写**真正的文件名字符串——POSIX 上首尾空格可以是文件名的一部分，
  // 先 trim 再归一化会把 `a.ts ` 悄悄指到 `a.ts`，门禁于是在另一份文件上给出通过。
  // 单一出口：空串 = 没有路径，与「有路径要归一」共处一个 return（见文件头对 consistent-return 的说明）。
  return value.trim().length === 0 ? undefined : joinedPathOf(value, cwd, pathImpl);
}

/** 一次增量扫描的产物：`next` 是下一次该从哪条事件位继续。 */
export interface EditScan {
  readonly files: readonly string[];
  readonly next: number;
  /** 因调用发生在非本地工具环境而跳过的编辑数（本地门禁无法验证远端树）。 */
  readonly skippedRemote: number;
  /** 因没有可信绝对基准而跳过的编辑目标数（相对路径缺 cwd、Windows 无驱动器根路径等）。 */
  readonly skippedWithoutCwd: number;
}

/**
 * 取材面：一回合里记下的 tool/call 行 + 这批行已经覆盖到的排他上界（游标基准）。
 *
 * 两路取数收在 `lib/guard/evidence.ts` 的 `ledgerRows`：投影在位就用增量折叠的当前态，
 * 缺席或已作废就退回会话日志回扫。上界由**同一份证据**给出（投影的 `length` 或回扫的
 * `evs.length`），不再另读 `session.seq`——否则投影落后时游标会越过尚未覆盖的事件。
 */
export interface EditSource {
  /** 记录里已折入的 tool/call 行（按 `seq` 升序），每条带调用发生时的 cwd 快照。 */
  readonly calls: readonly LedgerCallRecord[];
  /** 记录里已折入的 tool/result 行（按 `seq` 升序）；成败判定只认这一份。 */
  readonly results: readonly ResultLedgerRow[];
  /** 这批证据覆盖到的排他上界；取不到证据时为 0（游标因此不前进，下一回合重看）。 */
  readonly length: number;
}

/**
 * 取本回合的编辑取材面。
 *
 * 读不出证据时交回空表 + 长度 0：游标停在原处，这一回合的编辑下一回合仍会被看到。
 * 反过来（把游标推到底）会把「读不到」变成「永久漏检」，那是更坏的失败形态。
 */
export function editSourceOf(
  session: SessionLogFace,
  readLedger: LedgerReader | undefined,
  log?: GateLog,
): EditSource {
  try {
    const rows = ledgerRows(session, readLedger);
    return rows === undefined
      ? { calls: [], results: [], length: 0 }
      : { calls: rows.calls, results: rows.results, length: rows.endExclusive };
  } catch (error: unknown) {
    log?.warn(`[sentinel] edit source unavailable; the cursor stays put: ${String(error)}`);
    return { calls: [], results: [], length: 0 };
  }
}

/** 记录行上的本地扩展位（shared 的 `ToolCallRecord` 不背这个字段，读侧按运行时形状收）。 */
function extraStringOf(call: ToolCallRecord, key: "cwd" | "environmentId"): string | undefined {
  const value: unknown = Reflect.get(call, key);
  return typeof value === "string" ? value : undefined;
}

/** 官方 `TOOL_ABORTED`：工具体已经派发，取消时写入可能已经落盘。 */
const ABORTED_AFTER_DISPATCH = "ABORTED";

/** 结算表：成功与 `ABORTED` 都可能已落盘；其余失败（含 `ABORTED_BEFORE_DISPATCH`）不进表。 */
function settledResultsOf(results: readonly ResultLedgerRow[]): Map<string, ResultLedgerRow> {
  const settled = new Map<string, ResultLedgerRow>();
  for (const result of results) {
    if (!result.isError || result.errorCode === ABORTED_AFTER_DISPATCH) {
      settled.set(result.callId, result);
    }
  }
  return settled;
}

interface EditTally {
  readonly files: string[];
  skippedRemote: number;
  skippedWithoutCwd: number;
}

function editTargetsOf(call: LedgerCallRecord): readonly string[] {
  const direct = editPathsOf(call);
  // shared 的 editPathsOf 只认 file_path 与 apply_patch；MCP 的 path/source/destination 等
  // 键形由本包的 declaredTargets 补齐，只读动作仍被后者豁免。
  return direct.length > 0 ? direct : declaredTargets(call.arguments);
}

/** 把一条已结算编辑的目标并进 tally；非本地环境与无基准相对路径只计数，不交路径。 */
function noteTargetsOf(call: LedgerCallRecord, tally: EditTally): void {
  const environmentId = extraStringOf(call, "environmentId");
  if (environmentId === undefined) {
    const callCwd = extraStringOf(call, "cwd");
    for (const target of editTargetsOf(call)) {
      const resolved = resolveAgainstCwd(target, callCwd);
      if (resolved === undefined) {
        tally.skippedWithoutCwd += 1;
      } else {
        tally.files.push(resolved);
      }
    }
  } else {
    tally.skippedRemote += 1;
  }
}

/**
 * 从取材面里取出 `seq >= from` 的编辑目标（保序，去重交给累加器）。
 *
 * 只认**已证明可能落盘**的编辑类工具结果：
 *   - 成功结算；
 *   - `ABORTED`（工具体已派发，官方在 execute 返回后才把 signal 的取消折成错误，写可能已发生）。
 *
 * `ABORTED_BEFORE_DISPATCH` 与其他失败仍排除。shared 的 `editPathsOf` 对**任何**名字都按
 * 写操作读 `file_path`，所以工具名筛选不能省。
 *
 * 每条调用用**自己发生时的 cwd** 解析相对路径；不在回合末拿会话当前目录重解一次。
 * 非本地工具环境（`environmentId` 非 null，含空串哨兵）不交给本地门禁，避免拿本地树
 * 验证远端写入；相对路径没有可信绝对 cwd、或 Windows 根路径没有驱动器时也不交回，避免下游按进程 cwd 静默错根。
 *
 * `next` 取 `max(from, source.length)`：日志长度 ratchet 只增不减；
 * 拿它当游标，同一批事件不会被下一次扫描重复收进来。
 */
export function editsSince(source: EditSource, from: number): EditScan {
  const settled = settledResultsOf(source.results);
  const tally: EditTally = { files: [], skippedRemote: 0, skippedWithoutCwd: 0 };
  for (const call of source.calls) {
    if (
      call.seq >= from &&
      isEditToolName(call.name) &&
      call.callId !== undefined &&
      settled.has(call.callId)
    ) {
      noteTargetsOf(call, tally);
    }
  }
  return {
    files: tally.files,
    next: Math.max(from, source.length),
    skippedRemote: tally.skippedRemote,
    skippedWithoutCwd: tally.skippedWithoutCwd,
  };
}

/** 增量扫描后直接并入累加器：返回完整扫描结果（游标 + 被跳过的取材）。 */
export function noteEditsSince(
  acc: EditAccumulator,
  source: EditSource,
  from: number,
  scope: string,
): EditScan {
  const scan = editsSince(source, from);
  for (const file of scan.files) {
    acc.note("edit", file, scope);
  }
  return scan;
}
