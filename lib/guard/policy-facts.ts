// lib/guard/policy-facts.ts —— 把宿主的几个只读服务汇总成一张**档位事实**（`PolicyFacts`）。

import { guardPresetOf } from "./mode-policy.ts";
import type { GuardPreset, PolicyFacts } from "./mode-policy.ts";

/** `ctx.approval` 的读取：本包只读"当前策略"这一位。`config` 按未知形状收：
 *  宿主自带的 schema 会校验，但替身服务与未来形状仍可能交回非对象值。 */
interface ApprovalFace {
  readonly config?: unknown;
  overrideOf?: (session: unknown) => unknown;
}

/** 配置段里确实带 `policy` 字段的对象（值本身仍按未知收，下面用白名单判）。 */
const isPolicyConfig = (value: unknown): value is { readonly policy?: unknown } =>
  typeof value === "object" && value !== null && "policy" in value;

/** 覆盖位的形状守卫：宿主形状漂移（该位不是函数）时按"缺席"处理，
 *  绝不在同步 guard 谓词里抛 TypeError——那会让整道闸门变成调用错误。 */
const isOverrideOf = (value: unknown): value is (session: unknown) => unknown =>
  typeof value === "function";

/** `ctx.permissionPresets` 的读取：本包只读"当前预设名"这一位。 */
interface PermissionPresetsFace {
  current: (session: unknown) => unknown;
}

/** 一次判定要读的宿主事实与读法（原始值，形状由本模块判）。 */
export interface PolicyFactsInput {
  /** 可选服务读取（`ctx.get` 的投影：未提供的名字返回 `undefined`）。 */
  readonly get: ((name: string) => unknown) | undefined;
  /** 会话（逐会话的 `sandbox/mode` 与 `approval/policy` 覆盖按它解析）。 */
  readonly session: unknown;
  /** 嵌套工具调用的父执行令牌；父执行获准的临时沙箱升权必须计入当前调用。 */
  readonly parent?: symbol;
  /** 这次 `rmrf` 的灾难目标是否完全落在沙箱管辖之内（宿主侧算好的事实）。 */
  readonly sandboxCovers: boolean;
  /** 沙箱模式的读法（`lib/guard/sandbox-scope.ts` 的 `sandboxModeOf`，由宿主注入以免本模块碰 fs）。 */
  readonly sandboxMode: (
    shellRaw: unknown,
    policyRaw: unknown,
    session: unknown,
    parent?: symbol,
  ) => string | undefined;
}

const isApprovalFace = (value: unknown): value is ApprovalFace =>
  typeof value === "object" && value !== null;

const isPermissionPresetsFace = (value: unknown): value is PermissionPresetsFace =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { current?: unknown }).current === "function";

/**
 * 折一张档位事实。
 *
 * 三个事实各自的来源与缺席规则：
 *  - **模式**：执行器自报在拦 + 策略解析出的 `mode`。读不到 ⇒ `unknown`（保守列）。
 *  - **能否询问**：会话日志里最后一条 `approval/policy` 覆盖，回落到服务配置的默认值。
 *    **不调用** `approval.request()`——那会追加一对 `approval/asked` + `approval/decided`
 *    审计事件，等于为"判断能不能问"而先问一次。
 *
 *    只有策略确实是 `never` 才算"问不了"：那是宿主**不看应答者**就确定性返回
 *    `rejected` 并用自己的固定文案覆写理由的唯一一格。审批服务整个缺席是另一回事——那条
 *    降级路径是 fail-closed 拒绝但**保留我们交的 reason**，于是文案仍是我们那张带出路的说明。
 *    所以服务缺席按 `askable: true` 处理：判定与文案都不变，只是最终结论由宿主统一处理成拒绝。
 *  - **自动审查**：`permissionPresets.current(session) === "auto"`。这一位只影响
 *    "完全权限那一列要不要留两条硬拦"；读不到就是没装那个预设服务，也就不可能有 auto 档。
 *
 * @param input 四个原始事实与沙箱模式的读法。
 * @returns 档位事实。
 */
export function policyFactsOf(input: PolicyFactsInput): PolicyFacts {
  const { get, session, parent, sandboxCovers, sandboxMode } = input;
  const modeRaw = sandboxMode(get?.("shell"), get?.("sandboxPolicy"), session, parent);
  const mode: GuardPreset = guardPresetOf(modeRaw);
  // 两处服务调用都用这一位：把 session 的"缺席"判据收成一处，避免一边收 null、一边漏。
  const hasSession = session !== undefined && session !== null;
  const approvalRaw: unknown = get?.("approval");
  let askable = true;
  if (isApprovalFace(approvalRaw)) {
    const { overrideOf } = approvalRaw;
    const overridden =
      !hasSession || !isOverrideOf(overrideOf) ? undefined : overrideOf.call(approvalRaw, session);
    const configured = isPolicyConfig(approvalRaw.config) ? approvalRaw.config.policy : undefined;
    const policy = overridden ?? configured;
    askable = policy !== "never";
  }
  const presetsRaw: unknown = get?.("permissionPresets");
  const autoReview =
    isPermissionPresetsFace(presetsRaw) && hasSession && presetsRaw.current(session) === "auto";
  return { mode, askable, autoReview, sandboxCovers };
}
