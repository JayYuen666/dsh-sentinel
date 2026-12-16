// lib/guard/preflight.ts —— 预检的取证 I/O 与证据渲染。
//
// 这一族从 host.ts 拆出来的理由是**职责而不是行数**：host.ts 管"要不要附、水位记在哪一格"；
// 本文件只管"把证据取出来、再把它渲染成模型读得懂的文本"——纯 I/O + 纯文案，不碰会话键。
// 拆开后两边各自可测：本文件的预算/截断/二进制判据可以拿真实临时目录直接钉（不必再从
// 监听器绕进来），host 侧只需断言接线与水位。

import path from "node:path";
import { isPathInside } from "@jayyuen66/dsh-plugin-shared/tool";
import type { PathApi } from "./path-format.ts";
import { fillTemplate } from "./messages.ts";
import type { DangerGuardMessages } from "./messages.ts";
import type { FileSystem, FsPathInfo, FsTarget, FsVersion } from "@deepseek-ai/dsh-fs";

/**
 * 预检用到的宿主 fs 面 = 官方 `FileSystem` 的本包调用点投影（只 `Pick` 真用的六位，
 * 签名一个字都不再重述：官方改一位这里就编译期红，而不是镜像照样通过、调用点静默拿错形状）。
 *
 * 为什么必须走 `ctx.fs` 而不是 `node:fs`：本包的宿主是**可插拔执行世界**的——同一个 profile
 * 可能挂在 fs-sandbox / ssh / e2b 后端上（`@deepseek-ai/dsh-fs` 的模块注释就写着
 * "Filesystem Service Definition for one execution world"）。`node:fs` 假定"本地盘就是工具
 * 用的那一份盘"，在这个前提不成立的部署上，预检会去读**模型根本没碰过的主机文件**，然后把
 * 它的内容当成"目标的当前正文 / 谁引用了它"抄进模型上下文——既给错证据，又是一条外泄路径。
 * 交回官方面之后，"哪一份盘、哪个目录、要不要越界"这几件事由后端判定，本包只表达意图。
 *
 * `processPath` 是同一件事的**路径形**读取接口（`resolve` 定身份，`processPath` 交出该执行世界里
 * 能打开的绝对路径）：密钥检查判定要拿它当"目标的真实路径"，而不是拿本机 `realpathSync` 的
 * 结果去猜另一份盘。官方明令 `targetKey` 不许解析（"Consumers MUST NOT parse it"），所以
 * 真实路径只能经这一位取——它是同步的，代价是必须先有 `resolve` 出来的 target。
 */
export type PreflightFs = Pick<
  FileSystem,
  "resolve" | "stat" | "lstat" | "listDir" | "readByteRange" | "processPath"
>;

/**
 * 目标的版本位（后端给的 opaque token，本包不解析也不比较内容，只判"变没变"）。
 * `undefined` 把"目标缺席"与"探不到"并成一档：两者都意味着下一次还要重新问一遍，
 * 而不是拿旧结果充数。与扫描读取同一条纪律：任何失败都只表示"这一趟探不到"，
 * 不写错误码白名单（覆盖率 100% 的门禁下，按码分支必然留下一条永远走不到的支路）。
 */
export async function targetVersionOf(
  fs: PreflightFs,
  targetN: string,
  signal: AbortSignal,
): Promise<FsVersion | undefined> {
  let version: FsVersion | undefined;
  try {
    const target = await fs.resolve(targetN, { signal });
    const info = await fs.stat(target, signal);
    version = info?.version;
  } catch {
    return undefined as FsVersion | undefined;
  }
  return version;
}

/** 引用扫描最多**读**多少个文件（超出即停）；真实扫过的数量会随证据报给模型，不装成"扫完了"。 */
export const PREFLIGHT_MAX_FILES = 256;
/** 目录展开预算：列一层目录本身就是一次 await 加一堆返回项，文件预算管不到它。没有这一个，
 *  "最多读 256 个文件"会退化成"最多列几万层目录然后照样超时"——大仓里正是这个形状。 */
export const PREFLIGHT_MAX_DIRS = 256;
/** 待处理队列上限：文件与目录预算都在**消费**时判，列一层超大目录仍可能在消费前把队列撑爆。 */
export const PREFLIGHT_MAX_QUEUE = PREFLIGHT_MAX_FILES + PREFLIGHT_MAX_DIRS;
/** 单文件字节上限：扫描**跳过**更大的文件（命中行本身另按 `PREFLIGHT_LINE_CHARS` 截断）。 */
export const PREFLIGHT_MAX_BYTES = 64_000;
/** 引用命中最多列多少处（列表是给模型的证据，不是全文导出）。 */
export const PREFLIGHT_MAX_FINDINGS = 40;
/** 每处命中的单行截断长度。 */
export const PREFLIGHT_LINE_CHARS = 200;
/** 引用扫描跳过的目录名（依赖树与产物目录：既慢又会给出误导性命中——`node_modules` 里
 *  同名文件一大把）。点开头的目录另有判定，不逐个列进来。 */
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  "vendor",
  "__pycache__",
  "venv",
]);

/** 没给隔离判据时的缺省：一个都不隔离。写成模块常量而不是在调用点现造 `() => false`，
 *  是为了每次扫描复用同一个引用（也让"缺省 = 不隔离"这件事只有一处说法）。 */
const NEVER_QUARANTINED = (): boolean => false;

/** 一处引用命中：相对扫描起点的路径、1 起的行号、截断后的一行原文。 */
export interface RefFinding {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

/**
 * 一次引用扫描的结果；`scanned` 是**真实读过**的文件数（不含被跳过的目标自身）。
 * 三个完成度位必须留在结果里，因为它们的去向不同：
 *  - `complete === false`（遍历被文件/目录预算截断）→ 文案不能给全称结论，而且调用方
 *    **不给 refs 凭证**（"扫过一部分"不顶替"探过引用面"）；
 *  - `hitsCapped`（命中列表达上限，遍历本身扫完了）→ 只补一行说明，凭证照给：
 *    "有引用"这件事已经被证实了，列全列不全不影响它；
 *  - `quarantined > 0`（凭据面文件按规则未读）→ 凭证照给（遍历确实扫完了），但全称结论
 *    不成立：被隔离的那几份完全可能写着引用，只是它们的正文不允许抄进模型上下文。
 */
export interface RefScan {
  readonly root: string;
  readonly scanned: number;
  readonly findings: readonly RefFinding[];
  readonly complete: boolean;
  readonly hitsCapped: boolean;
  readonly quarantined: number;
  /** **真展开过**的目录（相对扫描起点；起点自身是 ""）。它只回答"进没进去过"，
   *  **不回答"里面读完没有"**——判后者看 `complete` 与 `unread`。 */
  readonly dirs: readonly string[];
  /** 遍历**走到了、但正文没读**的文件（相对起点）：超大文件与凭据面隔离两类。
   *  「零命中」是一条全称结论，只要还有没读过的文件，它就不成立——
   *  那几份完全可能写着引用，只是没进结果。`complete` 只能说明遍历没被预算截断，
   *  说明不了这件事（见 renderRefsBlock 的零命中判断）。 */
  readonly unread: readonly string[];
  /** `unread` 里**不是**因凭据面规则被跳过的那些（超大 / 读不动 / 二进制）。
   *  与 `quarantined` 分开报，是因为两者的零命中语气不同：隔离是「这层我们不看」，
   *  这一档是「这层我们看了但没读到」——后者连"按规则排除"这个说法都不成立。 */
  readonly unreadNotQuarantined: readonly string[];
}

/** 扫描队列的一项：目录要展开、文件要读一遍。
 *  `target` 是后端给回的已解析身份（读与列都吃它，不再自己拼路径去 resolve）；
 *  `path` 只用于 `lstat` 与凭据面词表（两者都是路径形，官方就是这么设计的）；
 *  `rel` 是报给模型的路径（相对扫描起点），由父项一路带下来——后端给的
 *  `displayPath` 在远程世界可能是 URI，拿它做 `path.relative` 会算出无意义的串。 */
interface ScanItem {
  readonly path: string;
  readonly rel: string;
  readonly target: FsTarget;
  readonly isDir: boolean;
  /** `lstat` 顺带给的字节数（后端报不出时 undefined → 读到超长再说）。 */
  readonly size: number | undefined;
}

/** 扫描的累加器（跨 await 传递；`scanned` / `dirs` 只数**真做过**的，`capped` 记遍历是否
 *  被预算截断，`quarantined` 记按凭据面规则**没读**的份数）。 */
interface ScanState {
  /** 真正读过正文的文件数（`RefScan.scanned` 的规则）。 */
  scanned: number;
  /** 走到过的**文件**数：读过的、隔离的、超大跳过的、读不动的都算。
   *  文件预算挂在它上面——挂在 `scanned` 上时，隔离分支在预算检查之前就 return，
   *  命中隔离词表的文件可以任意多，`unread` 跟着无界增长。 */
  candidates: number;
  dirs: number;
  /** 已入队、尚未消费的条目数（与 `candidates` 相加构成队列上限）。 */
  queued: number;
  /** 遍历被预算截断（或某一层探不到）：后续层不再走。 */
  capped: boolean;
  /** 有层没列出来（断链/权限/后端错误）：结论不算完整，但**其余层照走**——
   *  与 `capped` 分开，否则一条断链会让整趟扫描在它那一层停住。 */
  incomplete: boolean;
  quarantined: number;
  /** 真展开过的目录（相对起点），随结果交回。 */
  readonly walked: string[];
  /** 走到了但没读正文的文件（相对起点）。 */
  readonly unread: string[];
  /** `unread` 里**非隔离**的那部分。 */
  readonly unreadNotQuarantined: string[];
  readonly findings: RefFinding[];
}

/** 一次扫描的运行参数（目标、扫描起点、匹配词、取消信号、隔离判据与累加器）。 */
interface ScanCtx {
  readonly fs: PreflightFs;
  readonly root: string;
  readonly targetN: string;
  readonly needles: readonly string[];
  readonly signal: AbortSignal;
  /** 这份路径的**正文**能不能抄进模型上下文（凭据面文件不能，见 scanReferences）。 */
  readonly quarantined: (file: string) => boolean;
  readonly state: ScanState;
}

/** 一次引用扫描的入参（收成一个对象而不是四五个位置参数：加"隔离判据"这一步
 *  本来会顶到 max-params 的上限；调用点只有读结果一处）。 */
export interface ScanRequest {
  /** 归一化后的目标绝对路径（自身不进结果）。 */
  readonly targetN: string;
  /** 扫描起点，与拒绝理由里给模型的检索起点同一个（由 host 的 projectRootOf 实时计算）。 */
  readonly root: string;
  /** 匹配词：目标全名 + 够长的词干（规则与门禁记录同源，由调用方算好送来）。 */
  readonly needles: readonly string[];
  /** 取消 + 超时的合流信号（见 host 的 preflightSignalOf）。 */
  readonly signal: AbortSignal;
  /** 凭据面判据：命中的文件**整个跳过**（不读、不抄正文）。缺省 = 一个都不隔离。 */
  readonly isQuarantined?: (file: string) => boolean;
  /** 宿主 fs 面（执行世界由它判定，见 `PreflightFs`）。 */
  readonly fs: PreflightFs;
}

/** 子项的实际类型（按 `lstat`，不跟软链）。报 `symlink` / `other` 的一律不进队列。
 *  **探不到就当这层没扫完**（抛错与"条目刚消失"都算）：静默跳过的话，一份没看过的文件
 *  会被算进"已扫范围内零命中"，而那句正在被当成"目标没有任何引用者"的证据用。
 *  标成未完成只是不给 refs 凭证并换一句话说结论——方向保守，与整趟抛掉不同（后者会让
 *  一条断链把整个项目的预检从此废掉）。 */
async function entryKindOf(ctx: ScanCtx, childPath: string): Promise<string> {
  let info: FsPathInfo | undefined;
  try {
    info = await ctx.fs.lstat(childPath, {}, ctx.signal);
  } catch {
    ctx.state.incomplete = true;
    return "";
  }
  if (info === undefined) {
    ctx.state.incomplete = true;
    return "";
  }
  return info.type;
}

/** 相对路径拼接：本包自己拼（`/` 分隔，报给模型的永远是相对扫描起点的 POSIX 形），
 *  不去 import `node:path`——那正是本文件这次要撤掉的"假定本地盘"的一部分。 */
function joinRel(rel: string, name: string): string {
  return rel.length === 0 ? name : `${rel}/${name}`;
}

/** 后端交回的字节 → 文本。非 UTF-8 按替换字符处理（与 `Buffer.toString("utf8")` 同形）。 */
function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/** 这一层只数"目录"，文件名前缀的点不判（`.env` 靠凭据面词表隔离，见 scanReferences）。 */
function isSkippedDir(name: string): boolean {
  return SKIP_DIRS.has(name) || name.startsWith(".");
}

/** 展开一层目录。列不出来（例如目录里有一个**断链软链**——官方的 `listDir` 会把每个子项
 *  先解析成 target，断链就抛）时**不算这层没扫过**：把遍历标成未完成并继续走其余分支，
 *  于是结论自动降级成"已扫范围内"，refs 凭证也不给。整趟抛掉是更糟的选项：一条断链会让
 *  整个项目的预检从此失效，而那恰恰是预检最该工作的大仓形状。 */
async function listChildren(ctx: ScanCtx, item: ScanItem): Promise<ScanItem[]> {
  const out: ScanItem[] = [];
  let entries;
  try {
    entries = await ctx.fs.listDir(item.target, ctx.signal);
  } catch {
    ctx.state.incomplete = true;
    return out;
  }
  for (const entry of entries) {
    if (ctx.signal.aborted) {
      return out;
    }
    if (
      ctx.state.capped ||
      ctx.state.candidates >= PREFLIGHT_MAX_FILES ||
      ctx.state.dirs >= PREFLIGHT_MAX_DIRS
    ) {
      ctx.state.capped = true;
      return out;
    }
    if (entry.type === "directory" && isSkippedDir(entry.name)) {
      // oxlint-disable-next-line eslint/no-continue -- 理由见上
      continue;
    }
    const childPath = path.join(item.path, entry.name);
    // oxlint-disable-next-line eslint/no-await-in-loop -- 理由见上
    const kind = await entryKindOf(ctx, childPath);
    const common = {
      path: childPath,
      rel: joinRel(item.rel, entry.name),
      target: entry.target,
    };
    if (ctx.state.queued >= PREFLIGHT_MAX_QUEUE) {
      ctx.state.capped = true;
      return out;
    }
    if (kind === "file") {
      ctx.state.queued += 1;
      out.push({ ...common, isDir: false, size: entry.size });
    } else if (kind === "directory") {
      ctx.state.queued += 1;
      out.push({ ...common, isDir: true, size: undefined });
    }
  }
  return out;
}

/** 把一个文件里的命中收进结果（命中数达上限即停，否则逐行扫到文末）。
 *  @param rel 报给模型的路径（相对扫描起点，由队列一路带下来） */
function collectFindings(rel: string, text: string, ctx: ScanCtx): void {
  for (const [index, line] of text.split("\n").entries()) {
    if (ctx.state.findings.length >= PREFLIGHT_MAX_FINDINGS) {
      return;
    }
    if (ctx.needles.some((needle) => line.includes(needle))) {
      ctx.state.findings.push({
        file: rel,
        line: index + 1,
        text: line.trim().slice(0, PREFLIGHT_LINE_CHARS),
      });
    }
  }
}

/** 读一个文件参与扫描：含 NUL（二进制）算"不构成引用面"，跳过但不影响完成度；
 *  **读不动**（权限 / 断链 / 后端拒绝）则把整趟标成未完成——那一份没看过，就不能再说
 *  "已扫范围内没有任何引用者"。 */
async function scannableText(ctx: ScanCtx, item: ScanItem): Promise<string | undefined> {
  const read = async (): Promise<Uint8Array | undefined> => {
    try {
      return await ctx.fs.readByteRange(
        item.target,
        { offset: 0, length: PREFLIGHT_MAX_BYTES + 1 },
        ctx.signal,
      );
    } catch {
      ctx.state.incomplete = true;
      return undefined as Uint8Array | undefined;
    }
  };
  const bytes = await read();
  return bytes === undefined || bytes.length > PREFLIGHT_MAX_BYTES || bytes.includes(0)
    ? undefined
    : decodeText(bytes);
}

/** 扫一个候选文件。回 `false` = 文件预算用尽，调用方应当就此收队（`capped` 已置位）。
 *  拆出来而不是 inline 在走循环里：那三条分支（隔离 / 预算 / 读取）各有一个"停"的去向，
 *  叠在同一个循环体里既顶爆认知复杂度，也把"这一份到底为什么没读"揉成一团。 */
async function scanOneFile(ctx: ScanCtx, item: ScanItem): Promise<boolean> {
  if (ctx.state.candidates >= PREFLIGHT_MAX_FILES) {
    ctx.state.capped = true;
    return false;
  }
  ctx.state.candidates += 1;
  if (ctx.quarantined(item.path)) {
    ctx.state.quarantined += 1;
    ctx.state.unread.push(item.rel);
    return true;
  }
  if (item.size !== undefined && item.size > PREFLIGHT_MAX_BYTES) {
    ctx.state.unread.push(item.rel);
    ctx.state.unreadNotQuarantined.push(item.rel);
    return true;
  }
  const text = await scannableText(ctx, item);
  if (text === undefined) {
    ctx.state.unread.push(item.rel);
    ctx.state.unreadNotQuarantined.push(item.rel);
    return true;
  }
  ctx.state.scanned += 1;
  collectFindings(item.rel, text, ctx);
  return true;
}

/**
 * `path` 是否就是 `root` 或落在它之下（判据本体已收进 shared `lib/path-scope`）。
 *
 * 该判据的失效方向是不安全的（"沙箱盖不住"误判为真 ⇒ 灾难删除让出），所以 shared 版本
 * 把 `..cache`、Windows 分隔符与跨盘符绝对 rel 三个边界固定成同一条不变式；本文件只负责
 * 把注入的 `pathApi` 传进去，不再留第二份实现。
 *
 * @param root      绝对目录。
 * @param candidate 待判的绝对路径。
 * @returns 自身与所有后代为 true。
 */
export function isInside(pathApi: PathApi, root: string, candidate: string): boolean {
  return isPathInside(root, candidate, pathApi);
}

/** 平台无关的 `dirname`：认两种分隔符，但**保留原串的分隔符形态**。
 *
 *  与 `unifySeparators` 分工不同：那个为比较服务（归一成一种形），这个为"逐级上溯"服务
 *  （结果还要交给真实文件系统解析，形态不能变）。`C:\a\b` → `C:\a`、`/a/b` → `/a`；
 *  根收敛到自身，避免退化成空串。
 *
 *  @param value 原生路径（可能含两种分隔符）。
 *  @returns 上一层目录（同形态）；已是根时返回自身。
 */
function dirnameOf(pathApi: PathApi, value: string): string {
  return pathApi.dirname(value);
}

/**
 * 目标到扫描起点之间的**祖先层级**（自下而上：目标所在目录 → … → `root`）。
 *
 * **导出只为可测**（与 host 的 `noteJudgeCost` 同一条先例）：它是纯字符串函数，而它的两条
 * 边界只有"目标直接在 `/` 下"（root 带尾斜杠）与"目标根本不在 root 之下"才能走到 ——
 * 那两条在集成层要么得扫整个文件系统、要么得构造无关目录，直接调它才钉得住。
 *
 * 目标不在 `root` 之下时（`projectRootOf` 的回落值理应是目标的祖先，但调用方传什么这里
 * 不假定）只交回 `root` 一层 —— 那时"最近的祖先"无从谈起，退回从起点扫一遍。
 * 层级链的切分走注入的 `PathApi`（默认原生 `path`）；显示用相对路径另由 `joinRel` 固定 POSIX 形。
 */
export function ancestorLevelsOf(
  root: string,
  targetN: string,
  pathApi: PathApi = path,
): readonly string[] {
  const under = (item: string): boolean => isInside(pathApi, root, item);
  const levels: string[] = [];
  let current = dirnameOf(pathApi, targetN);
  while (current.length > 0 && under(current)) {
    levels.push(current);
    if (current === root) {
      break;
    }
    current = dirnameOf(pathApi, current);
  }
  return levels.length === 0 ? [root] : levels;
}

/** 走**一层**：从该层目录起做广度优先。已展开过的目录跳过（见 `walkForRefs` 的 `visited`）。 */
/** 展开一层目录；到达目录上限时置 capped 并返回 false。 */
async function expandDir(
  ctx: ScanCtx,
  item: ScanItem,
  queue: ScanItem[],
  visited: Set<string>,
): Promise<boolean> {
  if (ctx.state.dirs >= PREFLIGHT_MAX_DIRS) {
    ctx.state.capped = true;
    return false;
  }
  visited.add(item.path);
  ctx.state.dirs += 1;
  ctx.state.walked.push(item.rel);
  queue.push(...(await listChildren(ctx, item)));
  return true;
}

async function walkLevel(ctx: ScanCtx, start: ScanItem, visited: Set<string>): Promise<void> {
  const queue: ScanItem[] = [start];
  for (const item of queue) {
    ctx.state.queued = Math.max(0, ctx.state.queued - 1);
    if (ctx.signal.aborted || ctx.state.capped) {
      return;
    }
    if (visited.has(item.path)) {
      // oxlint-disable-next-line eslint/no-continue -- 换成"条件成立才入队"要把三层判断嵌进一个表达式，读起来比 continue 更难（同 listChildren 那处）
      continue;
    }
    if (item.isDir) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- 顺序展开一层：见文件头（并发列目录同样会爆 fd；这处 await 也是取消与超时的中断点）
      if (!(await expandDir(ctx, item, queue, visited))) {
        return;
      }
    } else if (item.path !== ctx.targetN) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- 理由见上两行
      const keepGoing = await scanOneFile(ctx, item);
      if (!keepGoing) {
        return;
      }
    }
  }
}

/**
 * **分层遍历**：预算优先花在"离目标最近"的那些文件上。
 *
 * 纯广度优先从 `root` 铺开时，大仓里预算恰好会在最有用的文件**之前**耗尽：
 * 先把 `apps/a`、`apps/b`… 全走一遍才轮到目标那个深目录与它同级的 `test/` 层。
 * 结果是引用面永远 `complete === false`、refs 凭证永远给不出，而预检恰恰在最需要它的
 * 仓库里等于没做。分两层解决：
 *  1. **层级自下而上**：从目标所在目录起，一层层向上走到 `root`（`ancestorLevelsOf`）。
 *     每层走完（或被预算截断）再上一层 —— 目标在下一层时，近邻就已经被读完了。
 *  2. **层内广度优先**：同一层里先把该层自己的文件读完，再下钻它的子目录
 *     （`walkLevel`）。少了这一条，一个装了几百个文件的子目录会把同层的引用者挤掉。
 *
 * 已展开过的目录不再进队列（`visited`）：下层走过的目录树在上层会出现，不能重走。
 */
async function walkForRefs(ctx: ScanCtx): Promise<void> {
  const visited = new Set<string>();
  for (const level of ancestorLevelsOf(ctx.root, ctx.targetN)) {
    if (ctx.signal.aborted || ctx.state.capped) {
      return;
    }
    const rel = level === ctx.root ? "" : path.relative(ctx.root, level).split(path.sep).join("/");
    let target: FsTarget | undefined;
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- 逐层顺序定身份：层数就是目标到 root 的深度（个位数），而并发解析会在远端后背上一次开几个往返；这处 await 也是取消的中断点
      target = await ctx.fs.resolve(level, { signal: ctx.signal });
    } catch (error: unknown) {
      if (level === ctx.root) {
        throw error;
      }
      ctx.state.capped = true;
      return;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- 逐层顺序走：上一层的预算位决定要不要继续往上（走完一层才可能 capped）；这处 await 也是取消的中断点
    await walkLevel(ctx, { path: level, rel, target, isDir: true, size: undefined }, visited);
  }
}

/**
 * 引用扫描：从 `root`（调用方用 `projectRootOf` 实时计算，与拒绝理由里的起点同源）出发扫一遍，
 * 给出"谁引用它"的实证。
 * 返回 undefined = 这一趟被取消（调用方整趟放弃预检）：半份"已探过引用面"比不注入更糟
 * （模型会把它当成探过了）。根解析失败不在这里吞掉，以异常交给调用方记录后保留下游决定。
 * 预算用完**不**算没跑成：那种结果 `complete` 为 false 交出去，文案换成"已扫范围内"的说法。
 * `isQuarantined` 命中的文件（默认判据来自本包自己的密钥检查词表）**整个不读**：一条引用命中
 * 会连带把那行原文抄进模型上下文，而凭据文件的正文正是本包禁止外泄的东西。份数随结果交回，
 * 于是零命中那一支不再宣称"没有任何引用者"。
 * @param request 一次扫描的入参（见 `ScanRequest`）。
 */
export async function scanReferences(request: ScanRequest): Promise<RefScan | undefined> {
  const { targetN, root, needles, signal, isQuarantined, fs } = request;
  const ctx: ScanCtx = {
    fs,
    root,
    targetN,
    needles,
    signal,
    quarantined: isQuarantined ?? NEVER_QUARANTINED,
    state: {
      scanned: 0,
      candidates: 0,
      dirs: 0,
      findings: [],
      capped: false,
      queued: 0,
      incomplete: false,
      quarantined: 0,
      walked: [],
      unread: [],
      unreadNotQuarantined: [],
    },
  };
  await walkForRefs(ctx);
  let result: RefScan | undefined;
  if (!signal.aborted) {
    result = {
      root,
      scanned: ctx.state.scanned,
      findings: ctx.state.findings,
      complete: !ctx.state.capped && !ctx.state.incomplete,
      hitsCapped: ctx.state.findings.length >= PREFLIGHT_MAX_FINDINGS,
      quarantined: ctx.state.quarantined,
      dirs: ctx.state.walked,
      unread: ctx.state.unread,
      unreadNotQuarantined: ctx.state.unreadNotQuarantined,
    };
  }
  return result;
}

/** 可给凭证的扫描：**扫完了**，或者**找到了引用**。
 *  为什么"零命中 + 被截断"不给凭证：假阴性全出在那一种里 —— 半份"没有引用者"
 *  会让模型删掉一个仍有引用者的文件，那比不给证据更糟。而找到了引用就是实证：
 *  模型已经看见"谁在用"，凭证要它提供的那件事已经发生。
 *  写成类型谓词而不是布尔：调用方随后就要用那一个结果，返回值收窄省掉第二次判。 */
export function refsCreditable(scan: RefScan | undefined): scan is RefScan {
  return scan !== undefined && (scan.complete || scan.findings.length > 0);
}

/** 零命中那一支的选句与计数字段：**扫完了**没引用 / 未扫完只扫了一小片 /
 *  扫完了但有几份不许读 / 扫完了但有几份没读到。后三者都不能给全称结论：
 *  `complete` 只说明遍历没被预算截断，说明不了「都读过了」——全称结论在这些支是假话，
 *  而模型会据它删文件。 */
function refsNoneLineOf(messages: DangerGuardMessages, scan: RefScan): string {
  const slots = {
    root: scan.root,
    scanned: String(scan.scanned),
    limit: String(PREFLIGHT_MAX_FILES),
    count: String(scan.quarantined),
  };
  const lines: string[] = [];
  if (!scan.complete) {
    lines.push(fillTemplate(messages.preflightRefsNonePartial, slots));
  }
  if (scan.unreadNotQuarantined.length > 0) {
    lines.push(
      fillTemplate(messages.preflightRefsNoneUnread, {
        ...slots,
        count: String(scan.unreadNotQuarantined.length),
      }),
    );
  }
  if (scan.quarantined > 0) {
    lines.push(fillTemplate(messages.preflightRefsNoneQuarantined, slots));
  }
  if (lines.length === 0) {
    lines.push(fillTemplate(messages.preflightRefsNone, slots));
  }
  return lines.join("\n");
}

/** 渲染引用块。零命中那一支按实际完成度说三句不同的话，不含糊：
 *  - 扫完且没隔离任何东西 → 全称结论"没有任何引用者"（空列表本身不是结论，这句话才是）；
 *  - 未扫完 → "已扫范围内零命中"并点名上限，全称结论在这一支是**假**的：
 *    模型据此删掉一个仍有引用者的文件，比不给证据更糟；
 *  - 扫完但有凭据面文件被隔离 → 全称结论同样不成立，只是原因不同（不是没扫到，
 *    是那几份**不许读**）——所以单独一句，并把份数报出来；
 *  - 有命中 → 逐行列出，尾部按截断种类补行（遍历截断 / 命中达上限 / 有隔离情况）。 */
export function renderRefsBlock(messages: DangerGuardMessages, scan: RefScan): string {
  if (scan.findings.length === 0) {
    return refsNoneLineOf(messages, scan);
  }
  const lines = [
    fillTemplate(messages.preflightRefsHead, {
      root: scan.root,
      scanned: String(scan.scanned),
      hits: String(scan.findings.length),
    }),
  ];
  for (const finding of scan.findings) {
    lines.push(
      fillTemplate(messages.preflightRefsLine, {
        file: finding.file,
        line: String(finding.line),
        text: finding.text,
      }),
    );
  }
  if (scan.complete) {
    if (scan.hitsCapped) {
      lines.push(
        fillTemplate(messages.preflightRefsCapped, { limit: String(PREFLIGHT_MAX_FINDINGS) }),
      );
    }
    if (scan.unreadNotQuarantined.length > 0) {
      lines.push(
        fillTemplate(messages.preflightRefsUnread, {
          count: String(scan.unreadNotQuarantined.length),
        }),
      );
    }
  } else {
    lines.push(
      fillTemplate(messages.preflightRefsPartial, {
        limit: String(PREFLIGHT_MAX_FILES),
        root: scan.root,
      }),
    );
  }
  if (scan.quarantined > 0) {
    lines.push(
      fillTemplate(messages.preflightRefsQuarantined, { count: String(scan.quarantined) }),
    );
  }
  return lines.join("\n");
}

/** 注入正文：一句头 + 引用块。
 *  目标正文**不在**这里给——模型这一次就在读它，结果里已经有了；再抄一遍只是白刷上下文，
 *  而"每次 read 都塞一整份文件内容"这个做法被否掉，正是原因之一。 */
export const renderAttach = (messages: DangerGuardMessages, scan: RefScan): string =>
  `${messages.preflightAttach}\n\n${renderRefsBlock(messages, scan)}`;
