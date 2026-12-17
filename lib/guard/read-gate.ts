// lib/guard/read-gate.ts —— 原生/MCP 读取面的密钥读取闸：目标命中 `secretRead` 后，按**同一张
// 档位表**决定 allow / ask / deny，而不是让写类的密钥闸替读取面做无条件的硬拒。

import { isSecretPath } from "./danger-rules.ts";
import type { EditDangerOptions } from "./danger-rules.ts";
import { targetAskRequestOf } from "./confirm.ts";
import type { AskRequest } from "./confirm.ts";
import { decideRule } from "./mode-policy.ts";
import type { PolicyFacts } from "./mode-policy.ts";
import { policyDenyText } from "./policy-deny.ts";
import type { DangerGuardMessages } from "./messages.ts";

/** 一次读取面密钥判定的结果：`allow` 不返回本结构，只有 ask / deny 需要文案与目标。 */
export type ReadSecretDecision = ReadSecretAskDecision | ReadSecretDenyDecision;

/** ask 档的判定：审批请求就在这里，不需要调用方再判一次有没有。 */
export interface ReadSecretAskDecision {
  readonly verdict: "ask";
  /** 命中的目标（上报签名与审批请求的 `command` 位共用它）。 */
  readonly target: string;
  readonly ask: AskRequest;
}

/** deny 档的判定：没有任何可问的对象。 */
export interface ReadSecretDenyDecision {
  readonly verdict: "deny";
  readonly target: string;
  readonly reason: string;
  readonly ask?: undefined;
}

/**
 * 在读取目标清单里找第一个凭据路径，并按 `secretRead` 的档位表求处置。
 *
 * `allow` 档（完全权限且问不了、或自动审查）交回 `undefined`：调用方据此继续让读取执行。
 * 命中但判定为 `allow` 不产生审批/拒绝文案，也不在这里记统计——那是调用方的事。
 *
 * @param targets 已由 `readToolTargetsOf` 提取的读取目标（相对形按 `opts.cwd` 归一）。
 * @param facts 当前会话的档位事实（模式 / 能否询问 / 是否自动审查）。
 * @param messages 当次语言的文案表。
 * @param opts 与写类密钥闸同一份词表配置（额外模式、cwd、宿主解析形）。
 * @returns ask / deny 的完整决定；无凭据目标或 allow 档为 `undefined`。
 */
export function readSecretDecisionOf(
  targets: readonly string[],
  facts: PolicyFacts,
  messages: DangerGuardMessages,
  opts?: EditDangerOptions,
): ReadSecretDecision | undefined {
  let target: string | undefined;
  for (const candidate of targets) {
    if (isSecretPath(candidate, opts)) {
      target = candidate;
      break;
    }
  }
  let decision: ReadSecretDecision | undefined;
  if (target !== undefined) {
    const verdict = decideRule(facts, "secretRead");
    if (verdict === "ask") {
      decision = {
        verdict,
        target,
        ask: targetAskRequestOf("secretRead", target, facts, messages),
      };
    } else if (verdict === "deny") {
      decision = {
        verdict,
        target,
        reason: policyDenyText({ key: "secretRead", fix: undefined, facts, messages }),
      };
    }
  }
  return decision;
}
