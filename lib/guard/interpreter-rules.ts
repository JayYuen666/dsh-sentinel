// lib/guard/interpreter-rules.ts —— 非 shell 解释器的代码串识别（从 danger-rules 拆出）。

import { DANGER_RE } from "./danger-regexes.ts";

/** 本模块的 bin 名读法：剥路径前缀、剥 `.exe`。
 *  与 `danger-rules` 的同名函数读**同一份正则表**（`DANGER_RE.pathSeparatorPrefix` /
 *  `DANGER_RE.executableSuffix`），而不是各写一份字面量：两模块互相 import 会成环，
 *  但正则单向从 `danger-regexes` 取没有这个问题。共用一份的理由是「命令头认不认 `.exe`」
 *  这条判据一旦有两份副本，补一处漏一处时没有任何门会响——症状是同一个解释器在
 *  其中一条规则上静默放行。
 *  路径前缀同时认正斜杠与反斜杠：`C:\Python313\python.exe -c` 是 Windows 上最常见的写法。 */
const binNameOf = (word: string): string =>
  word.replace(DANGER_RE.pathSeparatorPrefix, "").replace(DANGER_RE.executableSuffix, "");

/** Python 解释器的命令名（含版本化拼法与 `t`/`m` 后缀）：`python`、`python2`、
 *  `python3`、`python3.14`、`python3.14t`、`python3.6m`。版本号不是"另一个命令"，
 *  而是同一个解释器的同一套 `-c`/`-` 语义；只认字面 `python`/`python2`/`python3` 的词表，
 *  于是 `python3.14 -c` 从整条判定链上掉出去。 */
export const PYTHON_BIN_NAME = String.raw`python(?:\d+(?:\.\d+)*)?(?:t|m)?`;
export const PYPY_BIN_NAME = String.raw`pypy(?:\d+(?:\.\d+)*)?`;
const PYTHON_INTERPRETER_RE = new RegExp(`^(?:${PYTHON_BIN_NAME}|${PYPY_BIN_NAME})$`, "iu");

/** 命令名是否是 Python/PyPy 解释器（去路径、去 `.exe`、忽略大小写）。
 *  `.exe` 已由 `binNameOf` 剥掉，这里不再重复。 */
export function isPythonInterpreterName(name: string): boolean {
  return PYTHON_INTERPRETER_RE.test(binNameOf(name));
}

/** 非 Python 的代码串解释器家族 → 其"代码串"旗标（值旗标取紧跟的那一个）。
 *  按家族正则而不是精确字面量表认命令名：Debian 的 `nodejs`、`lua5.4`、`luajit`、
 *  `perl5.36.0`、`php8.2`、`ruby3.2` 与裸名是同一个解释器的同一套语义，逐版本落表会让
 *  这些真实拼法整条掉出代码串面。`stdin` 表示该解释器用 `-` 从标准输入读代码。
 *  这些语言的动作不在词法层面可见（`node -e "require('child_process')…"` 里 rm 是字符串片段），
 *  判据看不见就是真看不见——按本族「执行上下文不享受认不准就放行」的例外一律升级。
 *  已知不收的同类写法：子命令形态（`deno eval …`）与脚本文件（`bash deploy.sh`）。 */
interface EvalFamily {
  readonly pattern: RegExp;
  readonly flags: readonly string[];
  readonly stdin: boolean;
}

const CODE_EVAL_FAMILIES: readonly EvalFamily[] = [
  { pattern: /^node(?:js)?$/u, flags: ["-e", "--eval", "-p", "--print"], stdin: true },
  { pattern: /^bun$/u, flags: ["-e", "--eval", "-p", "--print"], stdin: false },
  { pattern: /^perl(?:5(?:\.\d+)*)?$/u, flags: ["-e", "-E"], stdin: true },
  { pattern: /^ruby(?:\d+(?:\.\d+)*)?$/u, flags: ["-e"], stdin: true },
  { pattern: /^php(?:\d+(?:\.\d+)*)?$/u, flags: ["-r", "-B", "-R", "-E"], stdin: true },
  { pattern: /^(?:lua(?:\d+(?:\.\d+)*)?|luajit)$/u, flags: ["-e", "-ex"], stdin: true },
  { pattern: /^osascript$/u, flags: ["-e"], stdin: false },
];

/** 命令名是否是可能执行代码串的解释器（含 Python 家族与非 Python 家族）；只认命令名本身，不要求携带代码串旗标。 */
export function isCodeInterpreterName(name: string): boolean {
  const bin = binNameOf(name).toLowerCase();
  return (
    PYTHON_INTERPRETER_RE.test(bin) || CODE_EVAL_FAMILIES.some((family) => family.pattern.test(bin))
  );
}

/** 执行上下文旗标的位置与词形：段头不参与匹配（真实形态里 `-c`/`-e` 必在命令名之后），
 *  合写形态（`-lc`/`-ic`）同义。 */
export function codeFlagOf(
  words: readonly string[],
  isCodeFlag: (word: string) => boolean,
): { readonly index: number; readonly word: string } | undefined {
  let found: { readonly index: number; readonly word: string } | undefined;
  for (const [index, word] of words.entries()) {
    if (index > 0 && isCodeFlag(word)) {
      found = { index, word };
      break;
    }
  }
  return found;
}

/** 包管理器/环境管理器在解释器前面的 `run`：`uv run python -c`、`poetry run python -c`。
 *  它们不是"另一个命令"，只是把同一个解释器启动起来；拆分前的实现只看段头，于是整条掉出代码串面。 */
const RUN_LAUNCHERS: ReadonlySet<string> = new Set([
  "uv",
  "poetry",
  "pipenv",
  "pdm",
  "hatch",
  "rye",
]);

/** 以子命令启动另一条命令的包管理器：`pnpm exec` / `npm exec` / `yarn exec`。 */
const EXEC_LAUNCHERS: ReadonlySet<string> = new Set(["pnpm", "npm", "yarn", "bun"]);
const EXEC_SUBCOMMANDS: ReadonlySet<string> = new Set(["exec", "dlx"]);

/** 启动器自己的带值旗标：跳过它们时连取值一起跳过，否则 `uv run --project . python -c`
 *  会把 `.` 当成要执行的命令，整条漏掉。只收会吃掉下一词的旗标；布尔旗标不在此列。 */
const LAUNCHER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--project",
  "-p",
  "--with",
  "--python",
  "--index",
  "--extra",
  "--group",
  "--directory",
  "--config-file",
  "--toolchain",
  "--env-file",
  "--python-platform",
  "--cache-dir",
  "--link-mode",
  "--package",
  "--prefix",
  "--dir",
  "--workspace",
  "-w",
  "-C",
  "--filter",
  "--registry",
  "--cache",
]);

/** 跳过启动器自己的旗标（含带值旗标的取值）；`--` 之后直接就是命令。 */
function skipLauncherOptions(words: readonly string[], start: number): number {
  let index = start;
  while (index < words.length) {
    const word = words[index];
    if (word?.startsWith("-") !== true) {
      break;
    }
    if (word === "--") {
      return index + 1;
    }
    index += !word.includes("=") && LAUNCHER_VALUE_FLAGS.has(word) ? 2 : 1;
  }
  return index;
}

/** 剥掉 `uv run` / `poetry run` / `pnpm exec` 一类启动器，留下真正要执行的命令词。
 *  启动器自己的全局选项可以出现在子命令之前（`uv --directory /tmp run …`、
 *  `npm --prefix /tmp exec …`）：先按旗标表走到子命令位再认 `run`/`exec`，
 *  否则整条命令会停在启动器上，后面的解释器与代码串旗标一起漏掉。 */
function afterRunLauncher(words: readonly string[]): readonly string[] {
  const [head] = words;
  if (head === undefined) {
    return words;
  }
  const base = binNameOf(head).toLowerCase();
  if (base === "npx" || base === "bunx") {
    return words.slice(skipLauncherOptions(words, 1));
  }
  const subAt = skipLauncherOptions(words, 1);
  const sub = words[subAt];
  if (RUN_LAUNCHERS.has(base) && sub === "run") {
    return words.slice(skipLauncherOptions(words, subAt + 1));
  }
  if (EXEC_LAUNCHERS.has(base) && sub !== undefined && EXEC_SUBCOMMANDS.has(sub)) {
    return words.slice(skipLauncherOptions(words, subAt + 1));
  }
  return words;
}

/** 代码串/标准输入执行器的旗标：Python 按家族名现判，其余语言查静态表。
 *  `python -` 是从 stdin 读并执行，不是 `-c`，由 `codeInterpreterHead` 单列一条。 */
function codeEvalFlagsOf(head: string | undefined): readonly string[] {
  if (head === undefined) {
    return [];
  }
  const bin = binNameOf(head).toLowerCase();
  if (PYTHON_INTERPRETER_RE.test(bin)) {
    return ["-c"];
  }
  return CODE_EVAL_FAMILIES.find((family) => family.pattern.test(bin))?.flags ?? [];
}

/** 该解释器把 `-` 当"从标准输入读整段代码"：与 `-c` 同属语言层动作。
 *  只认家族表里标了 `stdin` 的那些，避免把 `bun -x` 之类无关形态也算进来。 */
function isStdinScriptBin(head: string | undefined): boolean {
  if (head === undefined) {
    return false;
  }
  const bin = binNameOf(head).toLowerCase();
  return (
    PYTHON_INTERPRETER_RE.test(bin) ||
    CODE_EVAL_FAMILIES.some((family) => family.stdin && family.pattern.test(bin))
  );
}

/** 短旗标合写/附着：`-cprint(1)`（Python getopt 把 `c` 的参数取 `print(1)`）、
 *  `-lc`（c 在簇里，取值是下一个词）、`-econsole.log(1)`（node 的 `-e` 附着形）。
 *  只认以该短旗标字母开头的簇；长旗标另按 `--flag=` 判。 */
function shortFlagAttached(word: string, flag: string): boolean {
  if (!flag.startsWith("-") || flag.startsWith("--") || !word.startsWith("-")) {
    return false;
  }
  return (
    word.startsWith(flag) ||
    (flag.length === 2 && !word.startsWith("--") && word.slice(1).includes(flag.slice(1)))
  );
}

/** 是否在解释器之后出现代码串旗标（含合写/附着形态）。 */
function hasCodeFlag(words: readonly string[], flags: readonly string[]): boolean {
  return words.some((word, index) => {
    if (index === 0) {
      return false;
    }
    return flags.some((flag) =>
      flag.startsWith("--")
        ? word === flag || word.startsWith(`${flag}=`)
        : shortFlagAttached(word, flag),
    );
  });
}

/** 实际执行词是不是"取代码串再执行"的非 shell 解释器（先剥掉 `uv run` / `pnpm exec`
 *  一类启动器；它的动作看不见 ⇒ 需确认）。
 *  `python -` / `python3.14 -` 从 stdin 读代码，与 `-c` 同属"语言层动作不在词法上"，
 *  所以一并归到这里；`python script.py` 仍是文件执行，不在这条面上（内容不在输入里）。 */
export function codeInterpreterHead(words: readonly string[]): boolean {
  const face = afterRunLauncher(words);
  const [head] = face;
  const flags = codeEvalFlagsOf(head);
  return (
    (flags.length > 0 && hasCodeFlag(face, flags)) ||
    (isStdinScriptBin(head) && face.slice(1).some((word) => word === "-"))
  );
}
