// lib/guard/secret-patterns.ts —— 用户扩展密钥模式的**校验与编译**（零宿主依赖、零词表依赖）。

import { isSlashPatternLiteral } from "./danger-regexes.ts";
import { lruPut } from "./lru.ts";

/** 用户扩展模式的编译结果（合法的要能用、非法的要知道是哪条——静默跳过等于让用户以为保护已生效）。 */
export interface SecretPatternPartition {
  accepted: string[];
  rejected: string[];
}

/** 单条扩展模式的长度上限：正则本身的病（灾难回溯）没法静态判定，但"超长"是配置写错的
 *  最强信号，先按长度收一道；回溯等其余健康风险由配置者自负。 */
const MAX_SECRET_PATTERN_LENGTH = 512;

/**
 * 是不是被写成了 JS 正则**字面量**（`/…/` 或 `/…/gi`）。
 *
 * 判据刻意窄到"只认整串被一对斜杠包住"这一种形状：模式本身常含斜杠（`secrets/prod\.env$`），
 * 所以不能只看到斜杠就拒。这里要求「首字符是 `/`、末字符是 `/`」——那是把路径分隔符写在
 * 两端的写法（如 `/etc/shadow`），而用户要的语义正是"匹配这个片段"，
 * 此时该写 `^/etc/shadow$` 而不是用斜杠当定界符。真正带 flags 的形状（`/x/i`）与
 * 「首尾都是斜杠」两种都拒，且都给出同一条可读理由。
 */
function looksLikeRegexLiteral(pattern: string): boolean {
  // 判据只认带合法 flags 的 `/…/flags` 形：`/etc/ssl/` 这种以目录分隔符结尾的写法是
  // 合法模式（匹配目录前缀），不能因为首尾都是斜杠就拒掉。
  return pattern.startsWith("/") && isSlashPatternLiteral(pattern);
}

/** 一份清单的校验结果与编译好的匹配正则（不含内置那一个，由调用方前缀）。 */
interface CompiledSecretPatterns extends SecretPatternPartition {
  readonly regexes: readonly RegExp[];
}

/** 内容相同的清单只编译一次：判定链每次实时读取设置值，逐次重编译就是把加载期的活儿搬到
 *  工具调用的同步主路径上重做。键是清单的 JSON 形（模式串里的任何字符都参与成键，不存在
 *  拼分隔符才会撞键的那种形状），换值即换键、自然重编，所以这里没有「改了配置不生效」那一档。
 *  容量按「一次会话里被反复读到的那几份清单」取，淘汰交给 `lruPut`。 */
const compiledByPatterns = new Map<string, CompiledSecretPatterns>();
const SECRET_PATTERN_CACHE_CAP = 8;

function buildCompiledSecretPatterns(patterns: readonly string[]): CompiledSecretPatterns {
  const accepted: string[] = [];
  const rejected: string[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== "string") {
      rejected.push("non-string");
    } else if (pattern.length === 0 || pattern.length > MAX_SECRET_PATTERN_LENGTH) {
      rejected.push(pattern);
    } else if (looksLikeRegexLiteral(pattern)) {
      rejected.push(pattern);
    } else {
      try {
        const regex = new RegExp(pattern, "u");
        // 能匹配空串的模式（`^`、`.*`、`a*`、`(x|)`）对被判的任意路径恒为真，
        // 等于把全部目标都判成密钥路径；按无效处理，不进入生效清单。
        if (regex.test("")) {
          rejected.push(pattern);
        } else {
          accepted.push(regex.source);
        }
      } catch {
        // gates-allow: 单条模式编译失败只记入 rejected，不中断其余模式的校验
        rejected.push(pattern);
      }
    }
  }
  const regexes: readonly RegExp[] = accepted.map((pat) => new RegExp(pat, "iu"));
  return { accepted, rejected, regexes };
}

function compileSecretPatterns(patterns: readonly string[]): CompiledSecretPatterns {
  const key = JSON.stringify(patterns);
  const hit = compiledByPatterns.get(key);
  if (hit !== undefined) {
    lruPut(compiledByPatterns, key, hit, SECRET_PATTERN_CACHE_CAP);
    return hit;
  }
  const compiled = buildCompiledSecretPatterns(patterns);
  lruPut(compiledByPatterns, key, compiled, SECRET_PATTERN_CACHE_CAP);
  return compiled;
}

/**
 * 逐条试编译用户给的密钥模式：`new RegExp(pat, "u")` 抛错、长度为空或超限、或写成正则字面量的
 * 进 `rejected`。这是**加载期校验**的谓词（设置条目 apply 时由 `secret-pattern-report.ts`
 * 的 `reportRejectedSecretPatterns` 把 rejected 报出来；判定链里的补报走同一份编译结果，
 * 两侧不可能给出不一致的模式集合）。
 *
 * 交回的是新数组——调用方直接改写不会污染同一份清单的下一次读数。
 */
export function partitionSecretPatterns(patterns: readonly string[]): SecretPatternPartition {
  const compiled = compileSecretPatterns(patterns);
  return { accepted: [...compiled.accepted], rejected: [...compiled.rejected] };
}

/** 用户配置的密钥正则（`iu` 标志），按清单内容复用编译结果；内置那一个由调用方前缀。 */
export function userSecretRegexes(patterns: readonly string[]): readonly RegExp[] {
  return compileSecretPatterns(patterns).regexes;
}
