// lib/guard/secret-pattern-report.ts —— 非法密钥模式的**点名上报**（去重 + 有界）。

import { partitionSecretPatterns } from "./secret-patterns.ts";
import { lruPut } from "./lru.ts";

/** 已点过名的模式字面。 */
const logged = new Map<string, true>();

/** 去重表容量：一次设置里的无效模式数远小于它；超出的旧记录被淘汰只意味着日志可能重复一次。 */
const CAP = 64;

/** 单次 apply 逐条点名的上限：整段配置被误填时不能一行一条刷满日志。 */
const MAX_TITLED_PER_CALL = 20;

/** 日志里的模式最多显示多少字符（被拒条目含超长粘贴，原文落盘等于把疑似密钥写进日志）。 */
const MAX_SHOWN_CHARS = 120;

/** 逐条点名非法/超长的扩展密钥模式（同一条只报一次；修好后再写错会重新点名）。 */
export function reportRejectedSecretPatterns(patterns: readonly string[]): void {
  const { rejected } = partitionSecretPatterns(patterns);
  const current = new Set(rejected);
  for (const pattern of logged.keys()) {
    if (!current.has(pattern)) {
      // 这一条已经不在无效集合里（修好了或被删掉）：忘掉它，之后再写错必须重新提示。
      logged.delete(pattern);
    }
  }
  let titled = 0;
  let omitted = 0;
  for (const pattern of rejected) {
    if (!logged.has(pattern)) {
      lruPut(logged, pattern, true, CAP);
      if (titled >= MAX_TITLED_PER_CALL) {
        omitted += 1;
      } else {
        titled += 1;
        const shown =
          pattern.length > MAX_SHOWN_CHARS ? `${pattern.slice(0, MAX_SHOWN_CHARS)}…` : pattern;
        // JSON.stringify 把换行/控制字符转义成可见形式，日志行不能被模式正文伪造。
        console.warn(
          `[sentinel] guardExtraSecretPatterns 无效，本条未生效: ${JSON.stringify(shown)}`,
        );
      }
    }
  }
  if (omitted > 0) {
    console.warn(`[sentinel] guardExtraSecretPatterns 还有 ${omitted} 条无效模式未逐条列出`);
  }
}
