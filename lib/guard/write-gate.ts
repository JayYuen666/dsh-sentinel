// lib/guard/write-gate.ts —— 写类调用的判定顺序：apply_patch 目标核对 → 密钥检查 → 事实门。

import type { JudgeCost } from "./judge-stats.ts";
import type { WriteTarget, WriteTargetScan } from "./write-targets.ts";
import { isReadOnlyToolCall } from "./edit-targets.ts";
import { isApplyPatchToolName, isEditToolName, isReadLikeToolName } from "./tool-names.ts";

export interface SecretDecision {
  readonly reason: string | undefined;
  readonly cost: JudgeCost;
}

/** host 侧注入的判定。`scan` 解析目标，`secret`/`fact` 是已经绑定会话与配置的函数。 */
export interface WriteGateHooks {
  readonly scan: (name: string, args: Record<string, unknown>) => WriteTargetScan;
  readonly secret: (name: string, args: Record<string, unknown>) => SecretDecision;
  readonly fact: (
    name: string,
    args: Record<string, unknown>,
    targets: readonly WriteTarget[],
  ) => string | undefined;
  /** apply_patch 的目标无法完整核对时的拒绝文案。 */
  readonly opaquePatch: string;
  /** 普通写工具解析不出目标时的拒绝文案。 */
  readonly opaqueWrite: string;
}

export interface WriteGateDecision {
  readonly deny: string | undefined;
  /** 密钥判定确实发生时交回成本样本；apply_patch 的空/超限 fail-closed 不产生样本。 */
  readonly secretCost: JudgeCost | undefined;
}

export function writeGateDecisionOf(
  hooks: WriteGateHooks,
  name: string,
  args: Record<string, unknown>,
): WriteGateDecision {
  // 纯读取形态（`str_replace_editor view` / MCP 的 `action:"read"`）不写盘也不判密钥：
  // 读取面的密钥闸走另一条路；这里提前退出，避免被下面的不透明写闸误判。
  if (isReadLikeToolName(name, args["command"]) && isReadOnlyToolCall(args)) {
    return { deny: undefined, secretCost: undefined };
  }
  const scan = hooks.scan(name, args);
  // 写类工具解析不出目标时同样不能放行：补丁溢出与普通 edit 的畸形参数都属这一类。
  if (isEditToolName(name) && (scan.targets.length === 0 || scan.overflow)) {
    return {
      deny: isApplyPatchToolName(name) ? hooks.opaquePatch : hooks.opaqueWrite,
      secretCost: undefined,
    };
  }
  const secret = hooks.secret(name, args);
  return {
    deny: secret.reason ?? hooks.fact(name, args, scan.targets),
    secretCost: secret.cost,
  };
}
