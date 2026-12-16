// lib/guard/disaster-target.ts —— 灾难目标用词 → 绝对路径（供沙箱包含性判断）。

import os from "node:os";
import path from "node:path";

import { asOsPath } from "./path-format.ts";
import type { OsPath } from "./path-format.ts";

/** 行首是 `~` 的用词：落到哪棵树要展开后才知道（`$` 由下面的 `includes("$")` 单独判）。 */
const LEADING_TILDE = "~";

/** Windows 盘符（`C:`）与前导 UNC（`//server/share`）：词法形不是 POSIX 绝对路径。 */
const WINDOWS_SHAPE = /^(?:[A-Za-z]:|\/\/)/u;

/** 控制字符（C0/C1 与 DEL）：命令词里出现时位置不可判，不能落到任何一条路径轨道。 */
const CONTROL_CHAR = /\p{Cc}/u;

/** 位置不可判的用词：glob、brace、反斜杠/Windows 字形、盘符与 UNC、反引号、引号、换行、变量与 `~user`。 */
function isOpaqueDisasterTarget(word: string): boolean {
  return (
    word.includes("*") ||
    word.includes("?") ||
    word.includes("[") ||
    word.includes("]") ||
    word.includes("{") ||
    word.includes("}") ||
    word.includes("\\") ||
    word.includes("`") ||
    word.includes('"') ||
    word.includes("'") ||
    CONTROL_CHAR.test(word) ||
    word.includes("$") ||
    WINDOWS_SHAPE.test(word) ||
    word.startsWith(LEADING_TILDE)
  );
}

/** 家目录子段（`~/x` 与 `$HOME/x` 的 `x`）；两种写法都不可用时 `undefined`。调用方已确认家目录可用。 */
function homeChildOf(word: string, dollarHomeUsable: boolean): string | undefined {
  let child: string | undefined;
  if (word.startsWith("~/")) {
    child = word.slice(2);
  } else if (dollarHomeUsable && word.startsWith("$HOME/")) {
    child = word.slice("$HOME/".length);
  }
  return child;
}

function homeTargetOf(
  word: string,
  home: string,
  homeUsable: boolean,
  dollarHomeUsable: boolean,
): string | undefined {
  let result: string | undefined;
  if (homeUsable) {
    if (word === "~" || (dollarHomeUsable && word === "$HOME")) {
      result = home;
    } else {
      const child = homeChildOf(word, dollarHomeUsable);
      if (child !== undefined && (child === "" || !isOpaqueDisasterTarget(child))) {
        result = path.join(home, child);
      }
    }
  }
  return result;
}

/** 家目录写法：无论家目录可不可用，这些词都不能再按相对路径落到 cwd。 */
function isHomeForm(word: string): boolean {
  return word.startsWith(LEADING_TILDE) || word.startsWith("$HOME");
}

/** 归一的主体：返回绝对路径形；空输入与判不出来的形态都交回 undefined。
 *  三个分支的坐标系是刻意的：家目录子段用原生 `path.join`（家目录是宿主真实路径），
 *  POSIX 绝对路径在它自己的坐标系里归一（宿主在 Windows 上时这种用词不落到某个盘，
 *  与可写根比较自然不成立，方向是保守的不让出），相对路径用原生 `path.resolve`。 */
function normalizedTargetOf(
  word: string,
  cwd: OsPath | undefined,
  hostSeparator: string,
): string | undefined {
  let result: string | undefined;
  if (word.length > 0) {
    const home = os.homedir();
    const homeUsable = path.isAbsolute(home);
    const dollarHomeUsable =
      typeof process.env["HOME"] === "string" && process.env["HOME"].length > 0;
    const homeTarget = homeTargetOf(word, home, homeUsable, dollarHomeUsable);
    if (homeTarget !== undefined) {
      result = homeTarget;
    } else if (!isHomeForm(word) && !isOpaqueDisasterTarget(word)) {
      if (path.posix.isAbsolute(word)) {
        // POSIX 词法形只有在宿主也用 `/` 时才落进宿主坐标系。Windows 上 `/etc` 的盘符是猜的，
        // 归一出来的串也不满足 OsPath 的契约——交回 undefined，由调用方按不可判处理（保守）。
        if (hostSeparator === "/") {
          result = path.posix.normalize(word);
        }
      } else if (cwd !== undefined && cwd.length > 0) {
        result = path.resolve(cwd, word);
      }
    }
  }
  return result;
}

/**
 * @param word - `Fix.offending` 里的用词。
 * @param cwd - 会话工作目录（相对形按它归一）；缺席时相对形交回 `undefined`。
 * @param hostSeparator - 宿主路径分隔符，默认取平台；测试可用它显式验两条轨道。
 * @returns 归一后的绝对路径；判不出来时 `undefined`。
 */
export function disasterTargetPathOf(
  word: string,
  cwd: OsPath | undefined,
  hostSeparator: string = path.sep,
): OsPath | undefined {
  const result = normalizedTargetOf(word, cwd, hostSeparator);
  return result === undefined ? undefined : asOsPath(result);
}
