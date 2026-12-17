// lib/guard/fact-gate.ts —— 取证门的**判决面**：拿着实时计算好的缺项，决定放行、拒绝还是不可判定。
//
// 为什么这里没有状态机：官方的 `fs-observation-policy` 行接管了「未读先改」这一支，于是本包
// 不再需要一张"这是第几次拒绝"的记录。拒绝计数、配额放行与免检水位三样东西都只服务那一条
// deny——deny 不在了，它们就成了永远攒不满、也永远兑现不了的死码。留一张纯函数表，读者不
// 必再问"这条规则是第几轮生效"。
//
// 只剩两类证据要求：**引用面**（谁 import 它）与**层触达**（test / e2e / docs）。这两项都是
// "做过一次就够"的客观动作，用会话日志里的事实判，不需要跨调用记忆。
//
// 不可判定（会话日志拿不到）时给 `indeterminate` 而不是 deny：没有证据面就无从证明"没做过"，
// 而按 deny 处理会让模型补完也仍被拒——那是旧配额机制存在的唯一理由，配额既已删除，这条
// 出口必须显式非拒。装配处据此放行（官方先读后改策略仍在位）并计入统计。

import type { FactDenial, FactEvidenceInput } from "./facts.ts";
import { NO_DELIVERY, SKIP_EXT_RE, undeterminable } from "./facts.ts";
import { isEditToolName } from "./tool-names.ts";

/** 判定结果。deny 带的是**渲染输入**而不是成品文案：语言由装配处在调用点决定。 */
export type FactDecision =
  // 取证齐备、不适用、或该后缀按约定免取证
  | { kind: "allow" }
  // 拒绝：按成因列出仍缺项，文案由装配处现渲染
  | { kind: "deny"; denial: FactDenial }
  // 证据不可判定——装配处放行并记录（见文件头）
  | { kind: "indeterminate" };

/** 组装一次拒绝的渲染输入。`ctx` 缺席时**不写该键**：`exactOptionalPropertyTypes` 下
 *  `ctx: undefined` 与"没有 ctx"是两回事，而后者正好让渲染侧走默认占位文案。
 *  数组取副本：判决不把调用方可变的数组借给事后渲染。 */
export function factDenialOf(evidence: FactEvidenceInput): FactDenial {
  const denied: FactDenial = {
    gaps: [...evidence.gaps],
    done: [...(evidence.done ?? [])],
    newFile: evidence.newFile === true,
  };
  return evidence.ctx === undefined ? denied : { ...denied, ctx: evidence.ctx };
}

/**
 * 编辑工具调用判定。
 *
 * @param name     工具名（只有写类工具才判定，判据见 `tool-names.ts`）
 * @param filePath 目标文件路径；空或缺失放行（不猜）。调用方应传**归一化后的绝对目标**，
 *                 否则同一文件的不同写法会分裂成两个判定。
 * @param input    装配处实时计算的取证输入；缺席按"不可判定"归一。
 */
export function decideFactGate(
  name: string | undefined,
  filePath: string | undefined | null,
  input?: FactEvidenceInput,
): FactDecision {
  if (!isEditToolName(name)) {
    return { kind: "allow" };
  }
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return { kind: "allow" };
  }
  // 文档后缀零摩擦：改文档不该要引用面探查。不对称是故意的——改代码仍要探文档层。
  if (SKIP_EXT_RE.test(filePath)) {
    return { kind: "allow" };
  }
  const evidence = input ?? undeterminable(NO_DELIVERY);
  if (evidence.gaps.length === 0) {
    return { kind: "allow" };
  }
  return evidence.determinate
    ? { kind: "deny", denial: factDenialOf(evidence) }
    : { kind: "indeterminate" };
}
