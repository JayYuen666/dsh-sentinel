// lib/guard/danger-regexes.ts —— danger-rules 判定层反复用到的正则字面量。

/** danger-rules 的模块级正则表。 */
export const DANGER_RE = {
  /** 词首的单个 `$`（shell 变量前缀）。 */
  leadingDollar: /^\$/u,
  /** 路径里最后一个分隔符之前的部分（bin 名剥路径用）。 */
  pathSeparatorPrefix: /^.*[\\/]/u,
  /** Windows 可执行后缀。命令头比对前必须剥掉：词表里存的是不带后缀的名字，
   *  而 `rm.exe -rf /`、`npm.cmd install`、`tool.ps1` 在 Windows 上就是 `rm`、`npm`、`tool`。
   *  单列一个而不是各文件各写：「命令头认不认 `.exe`」这条判据一旦出现两份副本，
   *  补一处漏一处时没有任何门会响，症状是同一类命令在其中一条规则上静默放行。 */
  executableSuffix: /\.(?:exe|cmd|bat|com|ps1)$/iu,
  /** 带符号十进制整数（`nice` 的 niceness 取值）。 */
  signedInteger: /^[+-]?\d+$/u,
  /** 单独的 `.` / `..` 段。 */
  dotSegment: /^\.{1,2}$/u,
  /** 行首连续的分隔符（全局版，**仅供 `replaceAll`/`matchAll`**：带 `g`，勿直接 `.test()`/`.exec()` 复用）。 */
  leadingSeparators: /^[/\\]+/gu,
  /** 任意连续的分隔符（split 用）。 */
  separatorRuns: /[/\\]+/u,
  /** 尾随正斜杠（**仅用于 POSIX 归一形态的 glob**；`\\` 分隔符走 Windows 轨道另判）。 */
  trailingSlashes: /\/+$/u,
  /** `{1..3}` / `{1..3..2}` 数字序列。 */
  braceNumeric: /^(?<start>-?\d+)\.\.(?<end>-?\d+)(?:\.\.(?<step>-?\d+))?$/u,
  /** `{a..c}` / `{a..z..2}` 字母序列；步长由 expandAlphaSequence 一并消费。 */
  braceAlpha: /^(?<start>[A-Za-z])\.\.(?<end>[A-Za-z])(?:\.\.(?<step>-?\d+))?$/u,
  /** glob 末尾的 `*`（可带一个前导 `/`）。 */
  trailingGlobStars: /\/?\*+$/u,
  /** 段尾的闭括号/分号/空白。 */
  trailingSegmentSeparators: /[;\s}]*$/u,
  /** 段首的 `!` 与随后的空白（shell 历史展开/取反前置）。 */
  leadingBangs: /^!+\s*/u,
};

/** JS 正则的合法 flag 字符。重复与 `u`+`v` 并存都是语法错误，不能只按字符集放行。 */
const REGEX_FLAG_CHARS: ReadonlySet<string> = new Set(["d", "g", "i", "m", "s", "u", "v", "y"]);

function validRegexFlags(flags: string): boolean {
  const seen = new Set<string>();
  for (const flag of flags) {
    if (!REGEX_FLAG_CHARS.has(flag) || seen.has(flag)) {
      return false;
    }
    seen.add(flag);
  }
  return !(seen.has("u") && seen.has("v"));
}

/** `/…/flags` 形态的正则字面量（密钥模式判据）。
 *  用扫描而不是正则：字符类里允许未转义的 `/`，而能覆盖它的正则会被
 *  `no-super-linear-backtracking` 判成可指数回溯（用户输入直接传入）。 */
export function isSlashPatternLiteral(pattern: string): boolean {
  if (!pattern.startsWith("/") || pattern.length < 2) {
    return false;
  }
  let close = -1;
  let inClass = false;
  let i = 1;
  while (i < pattern.length && close === -1) {
    const char = pattern[i];
    if (char === "\\") {
      i += 2;
    } else {
      if (char === "[") {
        inClass = true;
      } else if (char === "]") {
        inClass = false;
      } else if (char === "/" && !inClass) {
        close = i;
      }
      i += 1;
    }
  }
  return close !== -1 && validRegexFlags(pattern.slice(close + 1));
}
