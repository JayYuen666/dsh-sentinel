// lesson-jsonl：经验事件流水的落盘与读回（cache 里那一条 JSONL 的追加与整份读取）。
//
// 与规则库分家的理由：流水是可丢弃派生数据（单写者追加，任何一步失败只日志，绝不让守卫热
// 路径抛穿），规则库是要交回执的 CAS 写。两者失败纪律不同，写在一个文件里会让磁盘这层的
// 返回路径挂着多余的 export。
//
// 内容零截断是这层的承诺：maxBytes 只是磁盘保险丝（0 = 不设上限），裁尾那一步在 jsonl-fuse.ts，
// 判据本体是 shared 的 shrinkJsonlTail。

import { mkdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { errorText, isEnoent, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { appendUnderFuse, trimUnderFuse } from "./jsonl-fuse.ts";

/** 上次读到的坏行数（按文件）：坏行数没变就不再重复 warn。没有这一层，一行永久坏掉的记录会
 *  跟着状态轮询每次全量读都刷一条，把「这里出过事」变成日志噪声。 */
const lastBadCount = new Map<string, number>();

/** 上次读失败（非 ENOENT）的错误摘要（按文件）：错误没变就不重复 warn。读成功即清——去重表达的
 *  是「同一次故障只报一次」，不是「同一类故障一生只报一次」：权限收紧又恢复、磁盘满了又满，是
 *  两次事故，第二次必须能再报出来。 */
const lastReadError = new Map<string, string>();

/** 按路径记录的去重表上限：与解析缓存同量级，只服务本包这一份流水；无界增长会随被轮询的
 *  临时路径集合一直涨。 */
const TRACKED_FILE_MAX = 64;

/** 记一份按路径的状态（更新即挪到队尾，超上限按插入序淘汰最旧）。 */
function rememberTracked<Value>(table: Map<string, Value>, file: string, value: Value): void {
  table.delete(file);
  table.set(file, value);
  for (const oldest of table.keys()) {
    if (table.size <= TRACKED_FILE_MAX) {
      break;
    }
    table.delete(oldest);
  }
}

/** 解析结果缓存：流水是追加写的（每次追加都改 size；唯一的整文件重写是保险丝裁尾，也必然改
 *  size）。键三件套全部取自读取前那一次 stat：任何一次写入（追加、裁尾、外部原地重写）都会改掉
 *  其中至少一位，键不再对应就白读一遍整份流水——白读只费一次解析，键对应错才会把旧解析结果当成
 *  当前流水。ctimeMs 专防「内容换了、长度与 mtime 都被保留」的恢复/替换。上限 8 份：一个进程只有
 *  本包这一份流水，多出来的是测试里的临时文件。 */
const parseCache = new Map<
  string,
  { size: number; mtimeMs: number; ctimeMs: number; rows: Record<string, unknown>[] }
>();
const PARSE_CACHE_MAX = 8;

/** JSONL 单行容错解析：坏行/非对象回 null（供 readJsonl 计 bad）。 */
function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 目录在不在：交给 statSync 的 ENOENT 判断，不单独 import existsSync（后者对 EACCES/EBUSY/ENOTDIR
 *  同样返回 false，会把「读不到」洗成「真的没有」）。 */
function existsDir(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** 记一份解析结果（超上限按插入序淘汰最旧的）。 */
function rememberParse(
  file: string,
  size: number,
  mtimeMs: number,
  ctimeMs: number,
  rows: Record<string, unknown>[],
): void {
  if (parseCache.has(file)) {
    // 键已存在（同一文件追加/裁尾后重新解析）：先删再 set 才把它挪到插入序队尾——Map.set 对已有键
    // 不改顺序，那个文件会一直停在旧位置，成为下一轮淘汰的牺牲品。
    parseCache.delete(file);
  } else if (parseCache.size >= PARSE_CACHE_MAX) {
    // 腾一格：Map 保持插入序，首个键就是最旧的。只有新增键才需要腾——否则满表时一次同文件刷新会
    // 白白牺牲另一个文件的缓存。
    const [oldest = file] = parseCache.keys();
    parseCache.delete(oldest);
  }
  parseCache.set(file, { size, mtimeMs, ctimeMs, rows });
}

/** 文件消失（或从未存在）时清掉按路径留下的全部状态：流水被删后若以同样的大小与 mtime 重新出现
 *  （cp -p、快照恢复、同一毫秒内的原地重写），残留的解析缓存与坏行计数会把已删除或已替换的内容
 *  当成当前流水。 */
function forgetFile(file: string): void {
  parseCache.delete(file);
  lastBadCount.delete(file);
  lastReadError.delete(file);
}

/** 非 ENOENT 的读失败：按文件去重后 warn 一次。权限不足、目录被删、EBUSY、磁盘故障若与「确实没有
 *  流水」同形（都表现成 0 条），数据可见性事故会被掩盖——「读不到」与「没有」必须分得开。 */
function warnReadFailure(file: string, error: unknown): void {
  const summary = errorText(error);
  if (lastReadError.get(file) === summary) {
    return;
  }
  rememberTracked(lastReadError, file, summary);
  console.warn(`[sentinel] lesson ledger unreadable (${summary}): ${file}`);
}

/** 整份文本 → 好行数组 + 坏行数（坏行跳过，逐行容错）。 */
function parseLedger(text: string): { rows: Record<string, unknown>[]; bad: number } {
  const rows: Record<string, unknown>[] = [];
  let bad = 0;
  const segments = text.split("\n");
  const tailIndex = segments.length - 1;
  for (const [index, line] of segments.entries()) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      const parsed = parseJsonLine(trimmed);
      // 没有结尾换行的最后一段是别的进程正在写的半行（普通 appendFileSync 不是原子写）：
      // 它下一刻就可能变成合法记录，计成坏行会让每次并发追加都报一次「坏行」。
      if (parsed !== null) {
        rows.push(parsed);
      } else if (index !== tailIndex || text.endsWith("\n")) {
        bad += 1;
      }
    }
  }
  return { rows, bad };
}

/** JSON.stringify 在运行期可能交不出字符串（undefined、函数、符号），类型面收成联合让调用方守住。 */
function serializeRow(row: object): string | undefined {
  return JSON.stringify(row);
}

/** JSONL 追加（容错：路径/建目录/裁剪/追加任一失败只日志不抛——热路径不许让宿主抛错）。
 *
 *  写到磁盘那一笔交给 appendUnderFuse：同一个临界区里先裁后写（跨进程串行，见 jsonl-fuse.ts）。
 *  每条记录**前**补一个换行：文件尾已是换行时它落成一个空行（读侧按 trim 忽略），是半行（崩溃、
 *  ENOSPC 半写、外部编辑留下的残行）时正好把残行封口——新记录因此永远自成一行，不会与残行拼成
 *  一条坏行被整条丢掉。 */
export function appendJsonl(file: string, row: object, maxBytes: number): void {
  try {
    const dir = path.dirname(file);
    if (!existsDir(dir)) {
      // 目录按仅属主可进建（0o700）：流水里是工具错误原文、命令串与路径；已存在的目录不动（mode
      // 只在创建时生效）。
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const serialized = serializeRow(row);
    if (serialized === undefined) {
      console.warn(`[sentinel] lesson append skipped: the record is not serializable: ${file}`);
      return;
    }
    appendUnderFuse(file, `\n${serialized}\n`, maxBytes);
  } catch (error) {
    // gates-allow: 流水是派生数据，热路径不许抛穿；失败只交日志
    console.error(`[sentinel] lesson append failed (${file}): ${errorText(error)}`);
  }
}

/** 独立裁尾（上限被调低时由调用方触发）。与 appendJsonl 同一条磁盘保险丝；没有这次触发时，只有
 *  下一条经验写入才会裁剪，「把上限调小」会一直等到下一次上报才生效。 */
export function trimJsonl(file: string, maxBytes: number): void {
  trimUnderFuse(file, maxBytes);
}

/** 读整个 JSONL（容错；坏行跳过，计数变化时才 warn；未变则复用上一次的解析结果）。
 *
 *  失败纪律：文件不存在静默返回空表并清掉该路径的缓存状态；其余 IO 错误 warn 一次（按文件去重，
 *  读成功即清）后返回空表。返回的数组是本次的新拷贝，可自由处置；行对象与缓存共享，调用方只读
 *  不写——改行会污染缓存，后续所有命中都会读到被改脏的数据。 */
export function readJsonl(file: string): readonly Readonly<Record<string, unknown>>[] {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(file);
  } catch (error) {
    if (isEnoent(error)) {
      forgetFile(file);
      return [];
    }
    warnReadFailure(file, error);
    return [];
  }
  const cached = parseCache.get(file);
  if (
    cached !== undefined &&
    cached.size === stats.size &&
    cached.mtimeMs === stats.mtimeMs &&
    cached.ctimeMs === stats.ctimeMs
  ) {
    // 数组浅拷贝一份：缓存里的那份只许本层改，行对象共享。缓存命中同样是「读成功」：上一次非
    // ENOENT 的读故障若不清闩，权限恢复后的第二次事故会被静默吞掉（stat 成功不算读成功——路径是
    // 目录时 stat 成功、read 才 EISDIR）。
    lastReadError.delete(file);
    return [...cached.rows];
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    // 读取途中被删（statSync 之后、readFileSync 之前）与「从未存在」同待遇。
    if (isEnoent(error)) {
      forgetFile(file);
      return [];
    }
    warnReadFailure(file, error);
    return [];
  }
  // 读成功 = 上一次读故障已恢复：清掉去重记录，下次再犯同样的错误必须能再报一次。
  lastReadError.delete(file);
  const { rows, bad } = parseLedger(text);
  // 两个判据各求值一次：写成一条 && 表达式时，「没有坏行」的那次读会让第二个判据整条短路掉。
  const previousBad = lastBadCount.get(file);
  if (bad > 0 && previousBad !== bad) {
    console.warn(`[sentinel] malformed lesson line(s) skipped in ${file} (${bad})`);
  }
  rememberTracked(lastBadCount, file, bad);
  rememberParse(file, stats.size, stats.mtimeMs, stats.ctimeMs, rows);
  return [...rows];
}
