// jsonl-fuse：JSONL 的磁盘保险丝——文件超过 maxBytes 就按行裁尾，只保最新那一段；
// 裁剪与追加共用同一把跨进程排他锁，两条写路径在同一临界区里串行。
//
// 与 lesson-jsonl.ts 分家的理由：那一份管「流水怎么写进去、怎么读回来」，这一份管「磁盘
// 快撑不住时砍掉多少」。裁尾算法本体在 shared 的 shrinkJsonlTail，本文件只负责触发策略
// （maxBytes > 0 才收缩，0 = 永不截断）、错误出口（裁剪失败只吞不抛，绝不误伤紧接着的
// 这次追加）与并发纪律（锁）。
//
// 追加也进临界区：追加是 O_APPEND 写，裁剪是「读整份 → 写临时文件 → rename 覆盖」。两进程
// 各写各的时，另一进程在「裁剪读完、rename 之前」追加的那一行会被新内容整体覆盖掉（事件
// 静默消失，而调用方仍拿到成功）。锁只把持有者之间的读改写串行，这还不够：拿不到锁时仍然
// 追加、只跳过裁剪（宁可这轮不裁，绝不丢事件），那次不加锁的追加照样可能落进持有者的
// read→rename 窗口。所以持有者还要在 rename 前做一次乐观并发控制——比对快照字节数与当前
// 字节数，变了就放弃本轮裁剪。代价是两进程持续抢写时裁剪可能长期不生效（文件停在 maxBytes
// 之上）：这是「最多超配额」换「绝不丢事件」的刻意取舍。
//
// 原子替换的取舍：.tmp + rename 让读者要么见旧全文、要么见新全文，不会读到写了一半的中间
// 态。代价是崩溃时可能留下兄弟文件：.lock（超龄即视为持有者已死、可被接管）与一个按持有者
// 唯一命名的 .tmp（一次崩溃残留一份，不覆盖别人的在途临时文件）。

import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  linkSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { errorText, isEnoent, shrinkJsonlTail } from "@jayyuen66/dsh-plugin-shared/tool";

const { basename, dirname, join } = path;

/** 锁文件视为陈旧的基础阈值（毫秒）：正常临界区是同步调用，量级在毫秒；超时只可能是持有者
 *  死了（崩溃或被 SIGKILL）或临界区被大文件拖慢。没有这一层，一次崩溃会让该文件的裁剪
 *  永久停摆。 */
const LOCK_STALE_MS = 10_000;

/** 陈旧阈值随数据文件大小的放大率（字节/毫秒）：临界区是「读整份 → 写整份 → rename」，按
 *  ≥20 MB/s 的保守磁盘速度估算耗时并加进阈值——否则几十上百 MB 的流水在慢盘上会超过基础
 *  阈值，被别的进程按「陈旧」接管一把仍在使用中的锁。估算宁可偏慢：阈值过大只推迟接管
 *  （裁剪多等一轮，追加与读取不受影响），阈值过小却制造双持有者。20 MiB/ms 即 20.48 MB/s。 */
const STALE_BYTES_PER_MS = 20_480;

/** 流水文件新建时的权限：内容里有工具错误原文、命令串与路径，只给属主读写。mode 只在创建
 *  那一刻生效；缓存目录常由宿主预先建好，所以文件这一道必须自己处理，否则 appendFileSync
 *  会按 0o666 & umask（常见 0644）建出来。 */
const LEDGER_FILE_MODE = 0o600;

/** mode 的低 12 位权限位。statSync 的 mode 含文件类型位，而文件类型位都是 0o10000 的整数倍，
 *  取模与按位与在这里等价——用取模是为了让「只要权限位」这件事不必借位运算表达。 */
function permissionBitsOf(mode: number): number {
  return mode % 0o1_0000;
}

/** 本进程已经加固过的文件：权限只需修一次，热路径不必每笔追加都 stat + chmod。 */
const hardenedFiles = new Set<string>();

/** 把已存在文件的权限收到属主读写。mode 只在创建时生效，缓存目录预建的文件可能是 0644。 */
function hardenFile(file: string): boolean {
  if (hardenedFiles.has(file)) {
    return true;
  }
  try {
    if (permissionBitsOf(statSync(file).mode) % 0o100 !== 0) {
      chmodSync(file, LEDGER_FILE_MODE);
    }
    hardenedFiles.add(file);
    return true;
  } catch (error) {
    if (isEnoent(error)) {
      // 文件还不存在：appendFileSync 的 mode 会在创建时生效。
      hardenedFiles.add(file);
      return true;
    }
    console.warn(`[sentinel] ledger permission check failed (${file}): ${errorText(error)}`);
    return false;
  }
}

/** 执行一次可失败的清理/加固；返回值只表示动作本身是否成功，不吞掉调用方的控制流。 */
function attempt(action: () => void): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}

/** 数据文件大小；文件确实不存在按 0 字节处理，其余 stat 失败交回 null（判不了就不接管）。 */
function sizeOrNull(file: string): number | null {
  try {
    return statSync(file).size;
  } catch (error) {
    return isEnoent(error) ? 0 : null;
  }
}

/** 本次进程的锁持有者令牌：写进锁文件正文，释放时据此确认「这锁还是我的」。进程号只用于事后
 *  读日志时对得上是谁，唯一性由 randomUUID 给。 */
function newToken(): string {
  return `${process.pid}.${randomUUID()}`;
}

/** 以 wx（O_CREAT|O_EXCL）原子建锁并写入持有者令牌；建不到返回 false。 */
function createLock(lock: string, token: string): boolean {
  try {
    writeFileSync(lock, token, { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/** 物归原主的无覆盖恢复：把墓碑搬回锁路径，只在原位仍空着时落地。
 *
 *  不能用 renameSync：rename 会替换目标，从「锁被搬走」到「搬回」的窗口里第三方可能已经建了
 *  新锁，rename 会把别人的新锁换成墓碑里那份旧文件——它已超龄，别人按陈旧接管，双持有者。
 *  硬链接对已存在的目标抛 EEXIST，恢复因此是原子且不覆盖的；失败时墓碑留着（带本进程令牌的
 *  唯一命名），回收交给陈旧接管。 */
function restoreLock(source: string, target: string): boolean {
  if (
    !attempt(() => {
      linkSync(source, target);
    })
  ) {
    return false;
  }
  attempt(() => {
    rmSync(source, { force: true });
  });
  return true;
}

interface StaleLock {
  readonly ino: number;
  readonly mtimeMs: number;
  readonly staleMs: number;
}

/** 读一把锁的 ino/时间戳与它就当前数据文件应得的陈旧阈值；锁不是普通文件或 stat 不到时回 null。
 *  锁路径上若是目录（崩溃残留、或有人手动建的），它不是本机制写的锁，接管它等于替别人清理
 *  现场——那一轮让出，保留现场给读日志的人。 */
function staleLockOf(lock: string, file: string): StaleLock | null {
  try {
    const info = statSync(lock);
    if (!info.isFile()) {
      return null;
    }
    const bytes = sizeOrNull(file);
    if (bytes === null) {
      // 数据文件 stat 不到（EACCES/EMFILE 等瞬态错误）就没法按大小放大阈值；低估阈值会
      // 把一把仍在使用的锁判成陈旧，宁可这一轮不接管。
      return null;
    }
    return {
      ino: info.ino,
      mtimeMs: info.mtimeMs,
      staleMs: LOCK_STALE_MS + Math.ceil(bytes / STALE_BYTES_PER_MS),
    };
  } catch {
    return null;
  }
}

/** 墓碑里的锁与刚才判到超龄的那把是同一把吗？从判龄到 rename 之间，别的进程可能已经搬走老锁、
 *  建了一把新鲜的新锁——不验就等于把别人的新锁搬进墓碑，紧接着 createLock 成功，两个持有者
 *  同时进临界区。 */
function isTheSameLock(grave: string, stale: StaleLock): boolean {
  try {
    const info = statSync(grave);
    return info.ino === stale.ino && info.mtimeMs === stale.mtimeMs;
  } catch {
    return false;
  }
}

/** 孤儿墓碑的存活上限：接管成功后本该立即删除；超过这个年龄还留着的只可能是崩溃残留。 */
const GRAVE_TTL_MS = 24 * 60 * 60 * 1000;
const GRAVE_RE = /\.(?:stale|released)$/u;

/** 清一个墓碑：确实不在（ENOENT）也算成功，其余失败交回 false 让调用方记日志。 */
function clearGrave(grave: string, now: number): boolean {
  try {
    if (now - statSync(grave).mtimeMs > GRAVE_TTL_MS) {
      rmSync(grave, { force: true });
    }
    return true;
  } catch (error) {
    return isEnoent(error);
  }
}

/** 清掉同一把锁留下的孤儿墓碑（`.stale` / `.released`）。只在陈旧接管这种冷路径上扫一次；
 *  租龄上限远大于临界区，不会碰掉别人正在恢复的那一个。 */
function sweepGraves(lock: string): void {
  let names: string[];
  try {
    names = readdirSync(dirname(lock));
  } catch {
    return;
  }
  const prefix = `${basename(lock)}.`;
  const now = Date.now();
  for (const name of names) {
    if (name.startsWith(prefix) && GRAVE_RE.test(name)) {
      const grave = join(dirname(lock), name);
      if (!clearGrave(grave, now)) {
        console.warn(`[sentinel] stale lock grave cannot be cleaned: ${grave}`);
      }
    }
  }
}

/** 陈旧锁接管：新锁让出（false）；超龄则原子搬走再重抢（抢输/失败仍 false）。
 *
 *  不能写成 rm + 写两步：两个进程同时判到「超龄」时，A 的 rm 与 B 的 rm 都会成功，接着 A 与
 *  B 的 wx 里只有一个能建——看似还好，真正坏的是 B 的 rm 可能落在 A 建新锁之后，把 A 刚拿到
 *  的锁删掉，于是两个持有者同时进临界区。rename 只有一个进程能成功（失败方拿 ENOENT），
 *  「搬走」这一步本身就是那次裁决。 */
function takeOverStaleLock(lock: string, file: string, token: string): boolean {
  const stale = staleLockOf(lock, file);
  if (stale === null || Date.now() - stale.mtimeMs <= stale.staleMs) {
    return false;
  }
  const grave = `${lock}.${token}.stale`;
  sweepGraves(lock);
  // 搬不走 = 别人抢先接管或已释放；无论哪种，这一轮都不该继续抢。
  if (
    !attempt(() => {
      renameSync(lock, grave);
    })
  ) {
    return false;
  }
  if (!isTheSameLock(grave, stale)) {
    // 墓碑 stat 不到，或搬走的是别人的新锁：无覆盖地放回原位，本轮让出。
    if (!restoreLock(grave, lock)) {
      console.warn(
        `[sentinel] stale lock takeover displaced a live lock and could not restore it: ${lock} (displaced copy at ${grave})`,
      );
    }
    return false;
  }
  const acquired = createLock(lock, token);
  // 墓碑删不掉只会留下一个带持有者令牌的死文件，不影响锁的正确性。
  attempt(() => {
    rmSync(grave, { force: true });
  });
  return acquired;
}

/** 尝试取锁：先以 wx 原子占位；占不到时只有陈旧锁才允许接管。任何一步 fs 失败都按「拿不到」
 *  处理——热路径只许降级，不许抛。@returns 成功时的持有者令牌，失败为 null */
function tryAcquireLock(lock: string, file: string): string | null {
  const token = newToken();
  if (createLock(lock, token)) {
    return token;
  }
  return takeOverStaleLock(lock, file, token) ? token : null;
}

/** 归还锁：只删自己那把，且裁决与搬走是同一步。
 *
 *  无所有权校验的 rm 在两种情形下都会删错人：临界区拖过超龄阈值被别人接管后，我们删的是对方的
 *  锁；以及「读到自己的令牌」与「rm」之间锁被接管——令牌校验只能缩小窗口、关不死。改成原子
 *  搬走再验：rename 这一发生，锁文件就从共享路径上消失（接管者要么已把它搬走让我们的 rename
 *  拿 ENOENT、要么我们的 rename 搬走的是它刚建的新锁）；搬走后读墓碑里的令牌，是自己的就删，
 *  不是自己的就无覆盖地放回原位。 */
function releaseLock(lock: string, token: string): void {
  const released = `${lock}.${token}.released`;
  // 先确认锁里仍是自己的令牌，再搬走。搬离共享路径是原子判定的唯一手段，但把别人的活锁
  // 搬走会留下空窗：第三方能在回放前用 wx 建锁并进入临界区，出现两个持有者。所以只在
  // 读到自己的令牌时才搬；读不到（锁已被接管者搬走/清掉）就当没有可归还的东西。
  let current: string;
  try {
    current = readFileSync(lock, "utf8");
  } catch {
    return;
  }
  if (current !== token) {
    return;
  }
  if (
    !attempt(() => {
      renameSync(lock, released);
    })
  ) {
    return;
  }
  let content: string;
  try {
    content = readFileSync(released, "utf8");
  } catch {
    // 刚搬走的墓碑读不到：留着它（带本进程令牌的唯一命名），不冒认领风险。
    return;
  }
  if (content !== token) {
    // 预读与 rename 之间锁被别人换掉：搬走的是接管者的新锁。无覆盖地放回原位；
    // 原位被占就留墓碑，不误删也不替换别人。
    if (!restoreLock(released, lock)) {
      console.warn(
        `[sentinel] lock release displaced a live lock and could not restore it: ${lock} (displaced copy at ${released})`,
      );
    }
    return;
  }
  attempt(() => {
    rmSync(released, { force: true });
  });
}

/** 锁文件里是否仍是本次持有者的令牌；读取失败一律当作不再持有。 */
function holdsLock(lock: string, token: string): boolean {
  try {
    return readFileSync(lock, "utf8") === token;
  } catch {
    return false;
  }
}
/** 在排他锁下执行临界区；拿不到锁返回 false（什么都不执行）。临界区无论成败都释放锁
 *  （finally）——失败路径也把锁还回去，别让后来者等到「陈旧」。 */
function withLock(file: string, action: () => void): boolean {
  const lock = `${file}.lock`;
  const token = tryAcquireLock(lock, file);
  if (token === null) {
    return false;
  }
  // 接管协议在「搬走一把活锁、发现不是目标、再放回」之间会短暂让锁路径空着。
  // 进临界区前确认锁里仍是自己的令牌：搬走后又被别人抢到的情形，这里必须让出。
  if (!holdsLock(lock, token)) {
    console.warn(`[sentinel] lock token is gone before the critical section: ${lock}`);
    return false;
  }
  try {
    action();
  } finally {
    releaseLock(lock, token);
  }
  return true;
}

/** 裁剪本体（只允许在锁内调用）：读整份 → 按行裁尾 → 临时文件 + 原子 rename。错误出口在这里
 *  吞掉：裁剪是尽力而为，失败绝不误伤调用方紧接着的这次追加。
 *
 *  rename 之前还有一道乐观并发控制：锁只串行持有者，拿不到锁的一方走的是裸追加，它若在本函数
 *  读与 rename 之间落笔，rename 会把那一行整片覆盖——事件静默消失而追加方已正常返回。故用读取
 *  开始之前那一刻的字节数当快照，rename 前再比一次：变了就放弃本轮裁剪。基准必须取在 read
 *  之前：快照早于读取时，读取开始之后的任何追加都会让 rename 前的字节数大于快照而放弃本轮
 *  （最坏只是少裁一次）；反过来则会出现字节数相等而放行、rename 覆盖掉那一行的形态。按解码后
 *  的正文长度比会在文件里有非法 UTF-8 时永久放弃裁剪，所以比的是 stat 的 size。
 *
 *  rename 之前那一次 stat 只能把窗口缩到「stat 之后、rename 之前」，关不死——两次系统调用之间
 *  没有原子性可用。真正覆盖漏网那一行的是追加侧的 lineSurvived：rename 覆盖掉的尾部追加由追加
 *  方自己读回并补写。两侧各让一步，这条不变式才闭合。 */
function shrinkLocked(file: string, maxBytes: number): void {
  try {
    const before = statSync(file);
    if (before.size <= maxBytes) {
      return;
    }
    const snapshotBytes = before.size;
    const permissionBits = permissionBitsOf(before.mode);
    const text = readFileSync(file, "utf8");
    const shrunk = shrinkJsonlTail(text, maxBytes);
    if (shrunk === text) {
      return;
    }
    // 临时文件按持有者唯一命名：固定名字会让两个进程在同一个临时文件上互相覆盖（A 写完、B 覆盖
    // 成自己的、A rename —— 落到磁盘的是谁的正文全看时序）。带 pid 与随机 uuid，同一进程内的多次
    // 裁剪也不会互相踩。
    const tmp = `${file}.${newToken()}.tmp`;
    try {
      // 权限沿用原文件：writeFileSync 的 mode 会经 umask 抹位，rename 覆盖后原文件的 mode/属主
      // 就此丢失——流水里带着工具错误原文与路径，权限被 umask 放宽是真实的事故。chmodSync 把被
      // umask 抹掉的位补回（Windows 上没有权限位语义，此调用无害）。
      writeFileSync(tmp, shrunk, { mode: permissionBits });
      attempt(() => {
        chmodSync(tmp, permissionBits);
      });
      // 乐观并发校验放在 rename 紧前：真正会被覆盖的是「写完 tmp → rename」这段窗口里那次不加锁
      // 的追加落下的行（大文件写 tmp 要几十到几百毫秒）。漏网的一行由追加侧 lineSurvived 覆盖。
      if (statSync(file).size !== snapshotBytes) {
        attempt(() => {
          rmSync(tmp, { force: true });
        });
        return;
      }
      // 只比字节数会漏掉「追加后又被另一轮裁剪换成长度相同的新正文」的形态。重读一次
      // 与当前正文逐字比较，把窗口压到这次读与 rename 之间；再漏一行由 lineSurvived 覆盖。
      if (readFileSync(file, "utf8") !== text) {
        attempt(() => {
          rmSync(tmp, { force: true });
        });
        return;
      }
      renameSync(tmp, file);
    } catch (error) {
      // 临时文件删不掉不值得盖住真正的错因；它带唯一名字，不会挡住下一轮。
      attempt(() => {
        rmSync(tmp, { force: true });
      });
      throw error;
    }
  } catch {
    // gates-allow: 截断尽力而为，失败不能误伤紧接着的这次追加
  }
}

/** 裸追加之后的自查：这一行还在文件里吗？不在就补写。
 *
 *  拿不到锁的一方走不加锁的追加，而锁的持有者可能正处在「已取完快照、做过 rename 前那次 stat、
 *  尚未 rename」的窗口里，我们这一行恰好落在 stat 之后、rename 之前，于是被整片覆盖。shrinkLocked
 *  那次 stat 只能把窗口缩窄，不能关死。
 *
 *  判据用「正文里是否还找得到本次写的这批字节」而不是「是否以它结尾」：我们写完之后、读回之前，
 *  任何第三方都可能又写了一笔，把我们的行从尾部顶掉——按结尾比对会误判成「被覆盖」而补写，流水
 *  里出现重复行。全文查找对这种情况是准确的：只要这批字节还在文件里，事件就没丢。代价是「被覆盖
 *  但文件里恰好存在逐字节相同的另一条」会漏补——那批字节本身就是同一条事件的内容，信息没有丢失。
 *
 *  仍然可能漏：我们读完、判定「在」、然后才被覆盖的那一瞬。这一层把概率压到必须精确命中微秒级
 *  窗口，不宣称消灭它——真正的消灭要跨进程事务，代价远高于这份派生数据的价值。 */
function lineSurvived(file: string, payload: string): boolean {
  try {
    return readFileSync(file, "utf8").includes(payload);
  } catch (error) {
    if (isEnoent(error)) {
      // 文件确实不在了（被 rename 到别处/刚才还不存在）：按「不在」处理，让调用方补写。
      return false;
    }
    // EACCES/EMFILE/ENOSPC 一类瞬态读错不等于这一行被覆盖：保守视为「已在」，绝不补写（补写会
    // 制造重复行，直接进阈值计数与提炼输入）。留一条日志便于排障。
    console.warn(
      `[sentinel] lesson ledger unreadable while verifying append (${errorText(error)}): ${file}`,
    );
    return true;
  }
}

/** 保险丝下的独立裁尾：maxBytes 被调低时要在没有新追加的情况下也把旧流水收进上限。与
 *  appendUnderFuse 的第一段共用同一个锁内实现；拿不到锁（别的进程正在写）就跳过——下一次追加
 *  仍会先裁后写，不会把超限永久留在盘上。 */
export function trimUnderFuse(file: string, maxBytes: number): void {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return;
  }
  withLock(file, () => {
    shrinkLocked(file, maxBytes);
  });
}

/** 保险丝下的 JSONL 追加：payload 是要原样写进去的字节（行边界由调用方自己保证）。同一把锁内
 *  「先裁后写」，与别的进程（以及本进程的其它临界区）串行；拿不到锁则跳过裁剪、照常追加，并在
 *  追加后确认那一行没被持有者的 rename 覆盖。追加本身的失败不吞：由调用方按各自的失败纪律记
 *  日志。 */
export function appendUnderFuse(file: string, payload: string, maxBytes: number): void {
  const locked = withLock(file, () => {
    if (maxBytes > 0) {
      shrinkLocked(file, maxBytes);
    }
    hardenFile(file);
    appendFileSync(file, payload, { mode: LEDGER_FILE_MODE });
  });
  if (locked) {
    return;
  }
  hardenFile(file);
  appendFileSync(file, payload, { mode: LEDGER_FILE_MODE });
  if (!lineSurvived(file, payload)) {
    appendFileSync(file, payload, { mode: LEDGER_FILE_MODE });
  }
}
