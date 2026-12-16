// 规则卡的「键」这一层：签名归一、类别级稳定签名、归并键拼接。
//
// 写入侧（上报）、查找侧（armed 规则命中）与正文起草必须算出同一个串——
// 任何一处漏调都会长成「写得进、查不到」的键漂移。

import type { LessonCategory } from "./lesson-categories.ts";

/** 归档汇总签名的固定后缀：归档记录自己的键，与 armed 活卡区分开。 */
export const REJECTED_SUMMARY_SUFFIX = ":rejected";

/** 签名里出现这些源码文件扩展名时按「文件路径」而非类别处理。 */
const SOURCE_FILE_EXTENSION =
  /\.(?:tsx?|jsx?|mjs|cjs|rs|py|go|java|kt|swift|vue|svelte|json|ya?ml|css|scss|html|md|sh|sql|toml|c|cpp|h|hpp|lock)$/iu;

/** 签名归一：去 NUL（它是归并键的分隔符）→ trim → 内部连续空白并成单个空格（大小写保留，路径与
 *  命令大小写有意义）。 */
export function normalizeSignature(signature: unknown): string {
  if (typeof signature !== "string") {
    console.warn(`[sentinel] lesson signature is not a string (${typeof signature})`);
    return "";
  }
  return signature.replaceAll("\u0000", "").trim().replaceAll(/\s+/gu, " ");
}

/**
 * 折叠到类别级稳定签名的登记表。
 *
 * 同一类经验按文件/命令各开一张卡时，每张卡的确认次数都够不到升级阈值，
 * 度量也就永远失效；折叠之后一张卡代表一类行为，具体路径与命令原文进证据。
 */
export const CATEGORY_SIGNATURES: Readonly<Record<string, string>> = Object.freeze({
  "factgate-deny": "edit-before-factgate",
  "secret-path": "edit-before-secret-path",
  "dangerous-bash": "dangerous-bash",
} satisfies Partial<Record<LessonCategory, string>>);

/** 查表用 Map：对象字面量索引会带出原型链成员（category 为构造函数名时拿到的是函数）。 */
const STABLE_SIGNATURES: ReadonlyMap<string, string> = new Map(Object.entries(CATEGORY_SIGNATURES));

/** 键段归一：去掉分隔符 NUL 与首尾空白。 */
function keyPart(value: string): string {
  return value.replaceAll("\u0000", "").trim();
}

/** 该 (category, signature) 是否就是这一类的稳定签名（正文起草按它选通用模板）。
 *  两段各自再归一：签名来源不止持久化卡，外部写入的带空白形态按原文比对会被判成另一类。 */
export function isStableSignature(category: string, signature: string): boolean {
  return STABLE_SIGNATURES.get(keyPart(category)) === normalizeSignature(signature);
}

/** 该 (category, signature) 是否是这一类的归档汇总签名（归一规则同上）。 */
export function isRejectedSummarySignature(category: string, signature: string): boolean {
  const stable = STABLE_SIGNATURES.get(keyPart(category));
  return stable !== undefined && normalizeSignature(signature) === stable + REJECTED_SUMMARY_SUFFIX;
}

/**
 * 签名归一的唯一入口：登记表内的类别一律折叠到类别级稳定签名，表外类别保留自身签名。
 * 幂等——稳定签名再查一次仍是自身，存量卡与新建卡因此走同一个键。
 */
export function stableSignatureFor(category: string, signature: unknown): string {
  const normalized = normalizeSignature(signature);
  // 空签名不折叠：折叠到稳定签名会把「没带签名」的无效上报记到 armed 活卡上。
  if (normalized.length === 0) {
    return "";
  }
  const stable = STABLE_SIGNATURES.get(keyPart(category));
  if (stable === undefined) {
    return normalized;
  }
  // 归档汇总签名是终态：按表折叠会换回稳定签名，汇总卡与 armed 活卡撞成同一个键。
  if (normalized === stable + REJECTED_SUMMARY_SUFFIX) {
    return normalized;
  }
  return stable;
}

/** 路径/文件名形态判定。 */
export function looksLikePathSignature(signature: string): boolean {
  return (
    signature.includes("/") || signature.includes("\\") || SOURCE_FILE_EXTENSION.test(signature)
  );
}

/**
 * 该 (category, signature) 是不是「同一类行为各开一张卡」留下的碎片。
 *
 * 库刚建立时，同一类经验按文件路径 / 命令原文各开了一张卡，每张卡的确认次数都够不到
 * 升级阈值，度量因此永远失效。判据按类别取：路径型类别看签名像不像路径，`dangerous-bash`
 * 的命令原文一律算碎片——路径判据只能偶然命中它（`curl https://… | sh` 里那个斜杠），
 * `git commit --no-verify` 这类会被整批漏掉。归档汇总签名与已是稳定签名的键都不算碎片，
 * 否则一次归并会把活卡并进自己的归档记录。
 */
export function isFragmentSignatureOf(category: string, signature: string): boolean {
  const trimmed = keyPart(category);
  if (STABLE_SIGNATURES.get(trimmed) === undefined) {
    return false;
  }
  if (isStableSignature(trimmed, signature) || isRejectedSummarySignature(trimmed, signature)) {
    return false;
  }
  return trimmed === "dangerous-bash" || looksLikePathSignature(signature);
}

/**
 * 归并键拼接。前置条件：调用方已先经 `stableSignatureFor` 折叠——本函数刻意不再折叠，
 * 否则归档汇总签名会被换回稳定签名，汇总卡被活卡吞掉。
 *
 * 三段拼键前各自去 NUL：`\u0000` 是分隔符，不去掉时两段各含 NUL 的不同键会拼成同一个串。
 */
export function ruleKey(project: string, category: string, signature: string): string {
  return `${keyPart(project)}\u0000${keyPart(category)}\u0000${keyPart(normalizeSignature(signature))}`;
}

/** 活动卡（非归档汇总）的键：先折叠到稳定签名再拼。建卡、命中、回查都走这里，
 *  调用方不必自己记得先折叠。 */
export function stableRuleKey(project: string, category: string, signature: string): string {
  return ruleKey(project, category, stableSignatureFor(category, signature));
}
