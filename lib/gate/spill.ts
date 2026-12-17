// lib/gate/spill.ts —— 把宿主执行器写进系统临时目录的门禁 spill 转存到 $DSH_HOME。
//
// 宿主把超长输出落进每进程私有的临时目录，项目或操作系统都可能清理它；证据行里
// 承诺的「完整输出」必须留在一个稳定位置，所以读回证据的同时复制一份到
// `$DSH_HOME/cache/sentinel/gate-spills/`。转存失败不改变门禁结论：告警后保留原路径。

import { randomBytes } from "node:crypto";
import { chmod, copyFile, constants, mkdir, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { dshPath } from "@deepseek-ai/dsh-home-paths";
import type { ShellRunResult } from "@deepseek-ai/dsh-shell";

/** 门禁 spill 的转存目录名；位于 `cache/sentinel` 下，可随缓存重建。 */
const SPILL_DIR_NAME = "gate-spills";
/** 目录与文件的私有权限：命令输出可能带本机路径与项目内容。 */
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
/** 转存文件的保留窗口与份数上限，避免每次门禁都留下永久文件。 */
export const SPILL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const SPILL_MAX_FILES = 50;

/** 转存失败只告警，接口与 GateLog 的 warn 对齐。 */
export interface SpillLog {
  warn: (message: string) => void;
}

/** 门禁 spill 的转存目录（由 `$DSH_HOME` 解析，不创建）。 */
export function gateSpillDir(): string {
  return dshPath("cache", "sentinel", SPILL_DIR_NAME);
}

/** 清掉超出保留窗口或份数上限的旧转存文件；任意一步失败都由调用方捕获告警。 */
async function pruneSpills(dir: string): Promise<void> {
  const names = await readdir(dir);
  const now = Date.now();
  const stats = await Promise.all(
    names.map(async (name) => {
      const file = path.join(dir, name);
      return { file, info: await stat(file) };
    }),
  );
  const files = stats
    .filter(({ info }) => info.isFile())
    .map(({ file, info }) => ({ file, mtimeMs: info.mtimeMs }));
  const fresh = files.filter(({ mtimeMs }) => now - mtimeMs <= SPILL_RETENTION_MS);
  const expired = files.filter(({ mtimeMs }) => now - mtimeMs > SPILL_RETENTION_MS);
  fresh.sort((left, right) => left.mtimeMs - right.mtimeMs);
  const excess = fresh.slice(0, Math.max(0, fresh.length - SPILL_MAX_FILES));
  await Promise.all([...expired, ...excess].map(({ file }) => unlink(file)));
}

/** 复制一个 spill 文件到转存目录，返回新路径；任何失败都抛出由调用方告警。 */
async function retainFile(source: string, dir: string): Promise<string> {
  const name = `${String(Date.now())}-${randomBytes(4).toString("hex")}-${path.basename(source)}`;
  const target = path.join(dir, name);
  await copyFile(source, target, constants.COPYFILE_EXCL);
  await chmod(target, PRIVATE_FILE_MODE);
  return target;
}

/**
 * 把一份门禁执行结果里指向系统临时目录的 spill 文件复制到 `$DSH_HOME`。
 *
 * 只处理绝对路径；相对路径与空值按原样保留。转存失败（磁盘满、权限、源文件已被清理）
 * 时告警并保留原 `spillPath`，门禁的三态结论不受影响。返回新结果对象，不改入参。
 *
 * @param result 官方执行结果
 * @param log 告警落点
 */
export async function retainGateSpills(
  result: ShellRunResult,
  log: SpillLog,
  dir: string = gateSpillDir(),
): Promise<ShellRunResult> {
  const retainStream = async (
    stream: ShellRunResult["stdout"],
  ): Promise<ShellRunResult["stdout"]> => {
    const source = stream.spillPath;
    if (source === undefined || !path.isAbsolute(source)) {
      return stream;
    }
    try {
      await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
      await chmod(dir, PRIVATE_DIR_MODE);
      const target = await retainFile(source, dir);
      try {
        await pruneSpills(dir);
      } catch (error: unknown) {
        // gates-allow: [silent-catch] 清理只是维护动作：失败的条目留给下一次触发，已经转存的文件仍要交出。
        log.warn(`[sentinel] gate spill prune failed: ${String(error)}`);
      }
      return { ...stream, spillPath: target };
    } catch (error: unknown) {
      log.warn(`[sentinel] gate spill retain failed: ${source}: ${String(error)}`);
      return stream;
    }
  };
  const stdout = await retainStream(result.stdout);
  const stderr = await retainStream(result.stderr);
  if (stdout === result.stdout && stderr === result.stderr) {
    return result;
  }
  return { ...result, stdout, stderr };
}
