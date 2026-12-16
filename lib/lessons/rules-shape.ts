// lib/lessons/rules-shape.ts —— 规则读取面的线上形状（宿主与客户端两侧共用）。
//
// 零导入是硬约束：宿主与客户端分属两个产物，各自内联一份 lib/；形状放在这个叶子上，
// 两边引的是同一份声明，而 `import type` 对任一产物的字节数贡献为零。
// 字段逐个重述而不从 RuleCard 借：宿主把规则卡摊进这些字段时，改名或删字段会在编译期红。

/** 规则状态在读取面上的取值域。 */
export type RuleStatusView = "candidate" | "armed" | "demoted" | "rejected" | "archived";

/** 规则来源。 */
export type RuleOriginView = "threshold" | "lessons-digest" | "manual";

/** 证据时间线的一页（`lessonDetail` 的载荷）；`nextCursor === null` = 没有更多。 */
export interface RuleDetailReply {
  readonly ok: true;
  readonly id: string;
  readonly evidence: readonly RuleEvidenceView[];
  readonly nextCursor: number | null;
}

/** 单条证据投影：字段名必须与 lesson-store 的 RuleEvidence 逐字相同（原样透传）。 */
export interface RuleEvidenceView {
  readonly ts: number;
  readonly source: string;
  readonly detail: string;
  /** 折叠成稳定键之前的原始签名；只在确实发生过折叠时才有值。 */
  readonly signature?: string;
}

/** 证据时间线默认每页条数（宿主 schema 与读取面的夹取共用这一份）。 */
export const EVIDENCE_PAGE_SIZE_DEFAULT = 20;
/** 页大小合法下限。 */
export const EVIDENCE_PAGE_SIZE_MIN = 5;
/** 页大小合法上限。 */
export const EVIDENCE_PAGE_SIZE_MAX = 100;

/** 证据分页的失败回执：与网关的拒绝回执同形（400 = 参数不合法或缺 id、404 = 规则不存在、503 = 读面缺席）。 */
export interface RuleDetailFailure {
  readonly ok: false;
  readonly error: string;
  readonly status: 400 | 404 | 500;
}

/** 网关拒绝（如读面缺席）：与读失败同属「这次没读到」，形态是统一的拒绝回执。 */
export interface RuleDetailRefusal {
  readonly ok: false;
  readonly code: string;
  readonly status: 400 | 404 | 409 | 503;
}

/** 证据分页的完整回执。**客户端必须按三支读**：失败是以数据形式返回的，
 *  网关不会把它折成 rejected——只按 RuleDetailReply 读会让失败回执当成功 resolve。 */
export type RuleDetailReplyOrFailure = RuleDetailReply | RuleDetailFailure | RuleDetailRefusal;

/**
 * 一条规则卡的读取投影：证据正文**不在**线上（每条 detail 是整段工具输出，而卡片在轮询）。
 * `undeterminable` 是派生态：armed 后从没有过一次遵守，且要么挂满衰减窗口、要么复发已达阈值。
 */
export interface RuleView {
  readonly id: string;
  readonly project: string;
  readonly cwd?: string;
  readonly category: string;
  readonly signature: string;
  readonly statement: string;
  readonly status: RuleStatusView;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly armedAt?: number;
  readonly occurrences: number;
  readonly sources: readonly string[];
  readonly violation: number;
  readonly suppressed: number;
  readonly samples: number;
  readonly recurrences: number;
  readonly lastSeenAt?: number;
  readonly lastViolationAt?: number;
  readonly lastSuppressedAt?: number;
  readonly origin: RuleOriginView;
  readonly undeterminable: boolean;
}

/** 设置卡可接受的完整动作域（七个，含人工确认的 `delete`）。 */
export const RULE_REMOTE_ACTIONS = [
  "arm",
  "reject",
  "demote",
  "archive",
  "edit",
  "revive",
  "delete",
] as const;

/** 线上动作名的取值域。 */
export type RuleRemoteActionView = (typeof RULE_REMOTE_ACTIONS)[number];

/** 写入侧动作的取值域（六个，不含 `delete`）。`delete` 只留在设置卡的人工两段式确认里。 */
export type RuleActionView = Exclude<RuleRemoteActionView, "delete">;
