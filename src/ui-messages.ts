// src/ui-messages.ts —— 客户端界面文案（两个内置语言各一份）。
//
// 面板文案住在这里而不是 `locale/*.json`：那两份 JSON 只承载插件页的 `meta` 三元组
// （标题、说明、详情文档路径），界面文案由客户端字典在 `ctx.locale.register` 时交出。

import type {
  LocaleNamespaceMap,
  TranslateNS as OfficialTranslateNS,
} from "@deepseek-ai/dsh-client-ui-slots/client";
import type { MessagesCatalog } from "@jayyuen66/dsh-plugin-shared/client";

/** 五个分区的导航标签、四段读数与全部字段文案。 */
export interface UiMessages {
  readonly navOverview: string;
  readonly navGuard: string;
  readonly navGate: string;
  readonly navRescue: string;
  readonly navLessons: string;

  readonly overviewTitle: string;
  readonly overviewHint: string;
  readonly kpiGuardDenied: string;
  readonly kpiGateRuns: string;
  readonly kpiGateFails: string;
  readonly manualGateLine: string;
  readonly manualGateWithCommand: string;
  readonly manualGateNone: string;
  readonly manualGateRunning: string;
  readonly manualGatePassed: string;
  readonly manualGateFailed: string;
  readonly manualGateNotRun: string;
  readonly kpiRescueResumes: string;
  readonly kpiRescueContinues: string;
  readonly kpiRescueReasks: string;
  readonly kpiLessonsArmed: string;
  readonly kpiLessonsInjected: string;
  readonly kpiResultsTotal: string;
  readonly kpiResultsSucceeded: string;
  readonly kpiResultsFailed: string;
  readonly yieldedTitle: string;
  readonly yieldedHint: string;
  readonly yieldedNone: string;
  readonly loadingLabel: string;
  readonly statsUnavailable: string;
  readonly statsFailed: string;
  readonly stockTitle: string;
  readonly stockHint: string;
  readonly stockArmed: string;
  readonly stockCandidate: string;
  readonly stockDemoted: string;
  readonly stockRejected: string;
  readonly stockArchived: string;
  readonly stockLessons: string;
  readonly stockUnavailable: string;
  readonly stockFailed: string;

  readonly saveLabel: string;
  readonly savingLabel: string;
  readonly revertLabel: string;
  readonly dirtyLabel: string;
  readonly cleanLabel: string;
  readonly readOnlyLabel: string;
  readonly invalidFields: string;
  readonly saveRejected: string;
  readonly saveFailed: string;
  readonly formLoading: string;
  readonly formUnavailable: string;
  readonly deploymentTitle: string;
  readonly deploymentHint: string;

  readonly restoreTitle: string;
  readonly restoreHint: string;
  readonly restoreUnavailable: string;
  readonly restoreEmpty: string;
  readonly restorePreviousSettled: string;
  readonly restorePreviousUnsettled: string;
  readonly restoreResumeLabel: string;
  readonly restoreDismissLabel: string;
  readonly restoreFailed: string;
  readonly restoreRefusedCode: string;
  readonly restoreUnreadable: string;
  readonly colSession: string;
  readonly colRestoreStatus: string;
  readonly colRestoreError: string;
  readonly restoreStatusFailed: string;
  readonly restoreStatusQueued: string;
  readonly restoreStatusAwaiting: string;
  readonly restoreStatusResuming: string;
  readonly restoreStatusResumed: string;
  readonly restoreStatusUnknown: string;

  readonly rulesTitle: string;
  readonly rulesHint: string;
  readonly rulesEmpty: string;
  readonly rulesUnavailable: string;
  readonly rulesUnreadable: string;
  readonly rulesFailed: string;
  readonly rulesRefusedCode: string;
  readonly rulesRefresh: string;
  readonly colProject: string;
  readonly colCategory: string;
  readonly colSignature: string;
  readonly colStatement: string;
  readonly colStatus: string;
  readonly colOccurrences: string;
  readonly colViolation: string;
  readonly colActions: string;
  readonly detailTitle: string;
  readonly detailEmpty: string;
  readonly detailMore: string;
  readonly detailUnreadable: string;
  readonly evidenceTitle: string;
  readonly actionArm: string;
  readonly actionReject: string;
  readonly actionDemote: string;
  readonly actionArchive: string;
  readonly actionRevive: string;
  readonly actionEdit: string;
  readonly actionDelete: string;
  readonly actionDeleteConfirm: string;
  readonly actionCancel: string;
  readonly actionSave: string;
  readonly actionEditPlaceholder: string;
  readonly actionFailedCode: string;
  readonly actionUnreadable: string;
  readonly actionFailed: string;
  readonly statusCandidate: string;
  readonly statusArmed: string;
  readonly statusDemoted: string;
  readonly statusRejected: string;
  readonly statusArchived: string;
  readonly undeterminable: string;

  readonly cardSubtitle: string;

  readonly f_guardEnabled: string;
  readonly f_guardJudgeStats: string;
  readonly f_guardExtraSecretPatterns: string;
  readonly h_guardExtraSecretPatterns: string;
  readonly f_gateEnabled: string;
  readonly f_gateMaxInjectsPerTurn: string;
  readonly f_gateBudgetMs: string;
  readonly f_gatePnpmScripts: string;
  readonly h_gatePnpmScripts: string;
  readonly f_gateSecurityAudit: string;
  readonly f_rescueEnabled: string;
  readonly f_rescueProviderExcludes: string;
  readonly f_rescueResumeDelayMs: string;
  readonly f_rescueResumeCooldownMs: string;
  readonly f_rescueMaxResumes: string;
  readonly f_rescueChainResumeDelayMs: string;
  readonly f_rescueContinueDelayMs: string;
  readonly f_rescueContinueCooldownMs: string;
  readonly f_rescueMaxContinues: string;
  readonly f_rescueResumeOnOpenTodos: string;
  readonly f_rescueUnfinishedDelayMs: string;
  readonly f_rescueUnfinishedCooldownMs: string;
  readonly f_rescueMaxUnfinished: string;
  readonly f_rescueUnfinishedSteerMode: string;
  readonly h_rescueUnfinishedSteerMode: string;
  readonly f_lessonsEnabled: string;
  readonly f_lessonsReportEnabled: string;
  readonly f_lessonsInjectEnabled: string;
  readonly f_lessonsSectionEnabled: string;
  readonly f_lessonsPromoteThreshold: string;
  readonly f_lessonsDemoteThreshold: string;
  readonly f_lessonsDemoteMinSamples: string;
  readonly f_lessonsDemoteRatio: string;
  readonly h_lessonsDemoteRatio: string;
  readonly f_lessonsDecayDays: string;
  readonly f_lessonsReviveThreshold: string;
  readonly f_lessonsMaxLessonsBytes: string;
  readonly h_lessonsMaxLessonsBytes: string;
  readonly f_lessonsMaxStatementChars: string;
  readonly f_lessonsEvidencePageSize: string;
  readonly f_maxRootDepth: string;
  readonly f_gateStdoutMaxBytes: string;
  readonly f_digestTimeoutMs: string;
  readonly f_decayIntervalMs: string;
  readonly f_maxInjectedRules: string;
}

/** 两个内置语言的文案。缺键在编译期就红：`MessagesCatalog` 要求每个语言给全同一批键。 */
export const UI_MESSAGES: MessagesCatalog<UiMessages> = {
  zh: {
    navOverview: "总览",
    navGuard: "守卫",
    navGate: "门禁",
    navRescue: "中断恢复",
    navLessons: "经验",
    overviewTitle: "四段读数",
    overviewHint:
      "进程内计数从宿主启动起累计，重启后归零；规则库存从经验库持久化读取，重启不归零。",
    kpiGuardDenied: "拦截",
    kpiGateRuns: "门禁轮次",
    kpiGateFails: "门禁未过",
    manualGateLine: "最近一次手动门禁：{state}",
    manualGateWithCommand: "最近一次手动门禁：{state} · {command}",
    manualGateNone: "尚未手动运行",
    manualGateRunning: "运行中",
    manualGatePassed: "通过",
    manualGateFailed: "未通过",
    manualGateNotRun: "未执行",
    kpiRescueResumes: "续跑",
    kpiRescueContinues: "续写",
    kpiRescueReasks: "重问",
    kpiLessonsArmed: "上次注入生效规则",
    kpiLessonsInjected: "上次注入条数",
    kpiResultsTotal: "工具结果",
    kpiResultsSucceeded: "工具成功",
    kpiResultsFailed: "工具失败",
    yieldedTitle: "让出的段",
    yieldedHint: "同一宿主里另装同能力插件时，那一段交给它，本包不再出第二份意见。",
    yieldedNone: "四段都在本包手里。",
    loadingLabel: "读取中…",
    statsUnavailable: "数据面不可用：宿主没有挂上 sentinel 命名空间。",
    statsFailed: "四段计数没有读到：{message}",
    stockTitle: "规则库存",
    stockHint: "从经验库持久化读取；候选规则需在经验页人工确认后才会生效注入。",
    stockArmed: "已生效",
    stockCandidate: "待确认",
    stockDemoted: "已降级",
    stockRejected: "已驳回",
    stockArchived: "已归档",
    stockLessons: "经验流水",
    stockUnavailable: "规则库存没有读到：回执形状不符合契约。",
    stockFailed: "规则库存没有读到：{message}",
    saveLabel: "保存",
    savingLabel: "保存中…",
    revertLabel: "撤销修改",
    dirtyLabel: "已修改 {count} 项",
    cleanLabel: "没有未保存的修改",
    readOnlyLabel: "当前设置接口只读",
    invalidFields: "有字段越界，先改回范围内再保存。",
    saveRejected: "宿主拒绝了这次写入：修订号已被别处推进，刷新后重试。",
    saveFailed: "保存失败：{message}",
    formLoading: "正在读取这份设置…",
    formUnavailable: "设置接口不可用：profile 里那条 sentinel-settings 条目没有加载起来。",
    deploymentTitle: "部署值",
    deploymentHint:
      "这里只读展示，不进表单；改设置行的 config: 块后热重载生效，越界值会告警并回落内置默认。",
    restoreTitle: "官方恢复队列",
    restoreHint:
      "进程重启后的续跑由官方的 session-auto-resume 负责，本页只展示它的队列并转发裁决。",
    restoreUnavailable: "官方恢复服务未启用：这个 profile 没有装 session-auto-resume。",
    restoreEmpty: "没有待裁决的会话。",
    restorePreviousSettled: "上次进程正常结束。",
    restorePreviousUnsettled: "上次进程没有正常结束。",
    restoreResumeLabel: "恢复",
    restoreDismissLabel: "忽略",
    restoreFailed: "裁决没有送达：{message}",
    restoreRefusedCode: "宿主拒收这次裁决（{code}）",
    restoreUnreadable: "裁决回执形状对不上。",
    colSession: "会话",
    colRestoreStatus: "状态",
    colRestoreError: "原因",
    restoreStatusFailed: "失败",
    restoreStatusQueued: "排队中",
    restoreStatusAwaiting: "待裁决",
    restoreStatusResuming: "恢复中",
    restoreStatusResumed: "已恢复",
    restoreStatusUnknown: "未知状态",
    rulesTitle: "规则库",
    rulesHint:
      "候选规则经人工确认后才生效；证据够多次也会标为可确认。复发再降级，谁都不碰的按天数衰减。",
    rulesEmpty: "这个项目下还没有规则。",
    rulesUnavailable: "经验库不可用：本包在这一轮没有拿到 lessonLoop 服务。",
    rulesUnreadable: "规则库存读不出来：回执形状对不上。",
    rulesFailed: "规则库存读取失败。",
    rulesRefusedCode: "宿主拒收这次规则查询（{code}）",
    rulesRefresh: "刷新",
    colProject: "项目",
    colCategory: "类别",
    colSignature: "签名",
    colStatement: "规则正文",
    colStatus: "状态",
    colOccurrences: "复发",
    colViolation: "违规",
    colActions: "操作",
    detailTitle: "证据",
    detailEmpty: "选一条规则看它的证据。",
    detailMore: "加载更多",
    detailUnreadable: "证据读不出来：回执形状对不上。",
    evidenceTitle: "最近证据",
    actionArm: "确认生效",
    actionReject: "驳回",
    actionDemote: "降级",
    actionArchive: "归档",
    actionRevive: "恢复候选",
    actionEdit: "编辑",
    actionDelete: "删除",
    actionDeleteConfirm: "确认删除",
    actionCancel: "取消",
    actionSave: "保存",
    actionEditPlaceholder: "规则正文",
    actionFailedCode: "宿主拒绝这次规则操作（{code}）",
    actionUnreadable: "规则操作回执形状对不上。",
    actionFailed: "规则操作没有送出去：{message}",
    statusCandidate: "候选",
    statusArmed: "生效",
    statusDemoted: "降级",
    statusRejected: "驳回",
    statusArchived: "归档",
    undeterminable: "待定",
    cardSubtitle: "危险命令拦截、回合门禁、会话中断恢复与经验闭环",
    f_guardEnabled: "启用守卫",
    f_guardJudgeStats: "记录判定耗时",
    f_guardExtraSecretPatterns: "额外的密钥路径模式",
    h_guardExtraSecretPatterns: "每行一条正则片段，只与路径比较；写错的那条会被跳过并记一条日志。",
    f_gateEnabled: "启用回合门禁",
    f_gateMaxInjectsPerTurn: "每回合最多注入",
    f_gateBudgetMs: "单批预算（毫秒）",
    f_gatePnpmScripts: "额外 pnpm 脚本",
    h_gatePnpmScripts: "逗号分隔；只跑同根 package.json scripts 中存在且被点名的脚本。",
    f_gateSecurityAudit: "跑联网安全审计",
    f_rescueEnabled: "启用中断恢复",
    f_rescueProviderExcludes: "不接手的 provider",
    f_rescueResumeDelayMs: "续跑延迟（毫秒）",
    f_rescueResumeCooldownMs: "续跑冷却（毫秒）",
    f_rescueMaxResumes: "续跑上限（次）",
    f_rescueChainResumeDelayMs: "链式续跑延迟（毫秒）",
    f_rescueContinueDelayMs: "续写延迟（毫秒）",
    f_rescueContinueCooldownMs: "续写冷却（毫秒）",
    f_rescueMaxContinues: "续写上限（次）",
    f_rescueResumeOnOpenTodos: "todo 未完成也续跑",
    f_rescueUnfinishedDelayMs: "未完成待办延迟（毫秒）",
    f_rescueUnfinishedCooldownMs: "未完成待办冷却（毫秒）",
    f_rescueMaxUnfinished: "未完成待办上限（次）",
    f_rescueUnfinishedSteerMode: "待办用 steer 合流",
    h_rescueUnfinishedSteerMode: "打开时把待办清单并入下一回合的检查消息，而不是另起一个回合。",
    f_lessonsEnabled: "启用经验闭环",
    f_lessonsReportEnabled: "消费人工差评",
    f_lessonsInjectEnabled: "注入生效规则",
    f_lessonsSectionEnabled: "常驻系统提示段",
    f_lessonsPromoteThreshold: "升级阈值（次）",
    f_lessonsDemoteThreshold: "降级阈值（次）",
    f_lessonsDemoteMinSamples: "降级最小样本数",
    f_lessonsDemoteRatio: "降级复发占比",
    h_lessonsDemoteRatio: "违规次数占证据的比例达到这一档才降级，避免一次偶发就推翻一条规则。",
    f_lessonsDecayDays: "衰减窗口（天）",
    f_lessonsReviveThreshold: "恢复阈值（次）",
    f_lessonsMaxLessonsBytes: "规则卡总字节上限",
    h_lessonsMaxLessonsBytes:
      "0 表示不设上限；超限时按状态淘汰规则卡（已归档、已拒绝先走，armed 最后），事件流水不裁。",
    f_lessonsMaxStatementChars: "规则正文上限（字符）",
    f_lessonsEvidencePageSize: "证据一页条数",
    f_maxRootDepth: "项目根向上查找层数",
    f_gateStdoutMaxBytes: "门禁输出上限（字节）",
    f_digestTimeoutMs: "提炼超时（毫秒）",
    f_decayIntervalMs: "衰减定时器间隔（毫秒）",
    f_maxInjectedRules: "每回合注入的规则条数",
  },
  en: {
    navOverview: "Overview",
    navGuard: "Guard",
    navGate: "Gate",
    navRescue: "Rescue",
    navLessons: "Lessons",
    overviewTitle: "Four readings",
    overviewHint:
      "In-process counters start at Host startup and reset on restart; rule stock is read from the persistent lesson store.",
    kpiGuardDenied: "Denied",
    kpiGateRuns: "Gate runs",
    kpiGateFails: "Gate failures",
    manualGateLine: "Last manual gate run: {state}",
    manualGateWithCommand: "Last manual gate run: {state} · {command}",
    manualGateNone: "Not run manually yet",
    manualGateRunning: "Running",
    manualGatePassed: "Passed",
    manualGateFailed: "Failed",
    manualGateNotRun: "Not run",
    kpiRescueResumes: "Resumes",
    kpiRescueContinues: "Continues",
    kpiRescueReasks: "Re-asks",
    kpiLessonsArmed: "Armed at last digest",
    kpiLessonsInjected: "Injected last digest",
    kpiResultsTotal: "Tool results",
    kpiResultsSucceeded: "Succeeded",
    kpiResultsFailed: "Failed",
    yieldedTitle: "Yielded segments",
    yieldedHint: "When a plugin with the same capability is installed, that segment is left to it.",
    yieldedNone: "All four segments are served here.",
    loadingLabel: "Loading…",
    statsUnavailable: "No data plane: the Host did not mount the sentinel namespace.",
    statsFailed: "Segment counters were not read: {message}",
    stockTitle: "Rule stock",
    stockHint:
      "Read from the persistent lesson store; candidate rules inject only after manual confirmation on the Lessons page.",
    stockArmed: "Armed",
    stockCandidate: "Pending",
    stockDemoted: "Demoted",
    stockRejected: "Rejected",
    stockArchived: "Archived",
    stockLessons: "Lesson records",
    stockUnavailable: "Rule stock was not read: the reply shape does not match the contract.",
    stockFailed: "Rule stock was not read: {message}",
    saveLabel: "Save",
    savingLabel: "Saving…",
    revertLabel: "Discard changes",
    dirtyLabel: "{count} changed",
    cleanLabel: "No unsaved changes",
    readOnlyLabel: "This form is read-only",
    invalidFields: "A field is out of range; fix it before saving.",
    saveRejected: "The Host refused the write: the revision moved on. Reload and retry.",
    saveFailed: "Save failed: {message}",
    formLoading: "Reading these settings…",
    formUnavailable: "No settings form: the sentinel-settings entry is not loaded in this profile.",
    deploymentTitle: "Deployment values",
    deploymentHint:
      "Shown read-only; edits to the entry's config: block hot-reload, and out-of-range values warn and fall back to the built-in default.",
    restoreTitle: "Official recovery queue",
    restoreHint:
      "Post-restart continuation belongs to session-auto-resume; this page shows its queue and forwards decisions.",
    restoreUnavailable:
      "The official recovery service is not enabled: session-auto-resume is not installed in this profile.",
    restoreEmpty: "No Session is waiting for a decision.",
    restorePreviousSettled: "The previous Host process ended cleanly.",
    restorePreviousUnsettled: "The previous Host process did not end cleanly.",
    restoreResumeLabel: "Restore",
    restoreDismissLabel: "Dismiss",
    restoreFailed: "The decision was not delivered: {message}",
    restoreRefusedCode: "The host rejected this decision ({code})",
    restoreUnreadable: "The decision reply did not match the expected shape.",
    colSession: "Session",
    colRestoreStatus: "Status",
    colRestoreError: "Reason",
    restoreStatusFailed: "Failed",
    restoreStatusQueued: "Queued",
    restoreStatusAwaiting: "Awaiting decision",
    restoreStatusResuming: "Resuming",
    restoreStatusResumed: "Resumed",
    restoreStatusUnknown: "Unknown status",
    rulesTitle: "Rule library",
    rulesHint:
      "Candidate rules wait for human confirmation before arming; enough recurrences mark them ready, later violations demote them, untouched rules decay.",
    rulesEmpty: "No rule for this project yet.",
    rulesUnavailable: "Lesson library unavailable: no lessonLoop service was provided this round.",
    rulesUnreadable: "Rule library unreadable: the reply shape did not match.",
    rulesFailed: "Rule library read failed.",
    rulesRefusedCode: "The host refused this rules query ({code})",
    rulesRefresh: "Refresh",
    colProject: "Project",
    colCategory: "Category",
    colSignature: "Signature",
    colStatement: "Statement",
    colStatus: "Status",
    colOccurrences: "Recurrences",
    colViolation: "Violations",
    colActions: "Actions",
    detailTitle: "Evidence",
    detailEmpty: "Pick a rule to see its evidence.",
    detailMore: "Load more",
    detailUnreadable: "Evidence unreadable: the reply shape did not match.",
    evidenceTitle: "Recent evidence",
    actionArm: "Arm",
    actionReject: "Reject",
    actionDemote: "Demote",
    actionArchive: "Archive",
    actionRevive: "Restore candidate",
    actionEdit: "Edit",
    actionDelete: "Delete",
    actionDeleteConfirm: "Confirm delete",
    actionCancel: "Cancel",
    actionSave: "Save",
    actionEditPlaceholder: "Rule statement",
    actionFailedCode: "The host refused this rule action ({code})",
    actionUnreadable: "Rule action reply did not match the expected shape.",
    actionFailed: "The rule action was not delivered: {message}",
    statusCandidate: "Candidate",
    statusArmed: "Armed",
    statusDemoted: "Demoted",
    statusRejected: "Rejected",
    statusArchived: "Archived",
    undeterminable: "Undeterminable",
    cardSubtitle: "Destructive-command guard, turn-end gates, session rescue, and a lessons loop",
    f_guardEnabled: "Enable the guard",
    f_guardJudgeStats: "Record judgement timings",
    f_guardExtraSecretPatterns: "Extra secret-path patterns",
    h_guardExtraSecretPatterns:
      "One regex fragment per line, matched against paths only; a broken line is skipped and logged.",
    f_gateEnabled: "Enable turn-end gates",
    f_gateMaxInjectsPerTurn: "Injections per turn",
    f_gateBudgetMs: "Batch budget (ms)",
    f_gatePnpmScripts: "Extra pnpm scripts",
    h_gatePnpmScripts:
      "Comma separated; only scripts that exist in the same root package.json scripts and are named here.",
    f_gateSecurityAudit: "Run the networked security audit",
    f_rescueEnabled: "Enable rescue",
    f_rescueProviderExcludes: "Providers to leave alone",
    f_rescueResumeDelayMs: "Resume delay (ms)",
    f_rescueResumeCooldownMs: "Resume cooldown (ms)",
    f_rescueMaxResumes: "Resume limit",
    f_rescueChainResumeDelayMs: "Chained resume delay (ms)",
    f_rescueContinueDelayMs: "Continue delay (ms)",
    f_rescueContinueCooldownMs: "Continue cooldown (ms)",
    f_rescueMaxContinues: "Continue limit",
    f_rescueResumeOnOpenTodos: "Resume past open todos",
    f_rescueUnfinishedDelayMs: "Open-todo delay (ms)",
    f_rescueUnfinishedCooldownMs: "Open-todo cooldown (ms)",
    f_rescueMaxUnfinished: "Open-todo limit",
    f_rescueUnfinishedSteerMode: "Merge open todos with steer",
    h_rescueUnfinishedSteerMode:
      "When on, the open-todo list joins the next turn's check message instead of starting a turn.",
    f_lessonsEnabled: "Enable the lessons loop",
    f_lessonsReportEnabled: "Consume human feedback",
    f_lessonsInjectEnabled: "Inject armed rules",
    f_lessonsSectionEnabled: "Standing system prompt section",
    f_lessonsPromoteThreshold: "Promotion threshold",
    f_lessonsDemoteThreshold: "Demotion threshold",
    f_lessonsDemoteMinSamples: "Demotion minimum samples",
    f_lessonsDemoteRatio: "Demotion violation ratio",
    h_lessonsDemoteRatio:
      "A rule is demoted only when violations reach this share of its evidence, so one bad day never overturns it.",
    f_lessonsDecayDays: "Decay window (days)",
    f_lessonsReviveThreshold: "Revive threshold",
    f_lessonsMaxLessonsBytes: "Rule card cap (bytes)",
    h_lessonsMaxLessonsBytes:
      "0 means no cap; when exceeded, rule cards are evicted by status (archived/rejected first, armed last); the event log is not trimmed.",
    f_lessonsMaxStatementChars: "Statement cap (characters)",
    f_lessonsEvidencePageSize: "Evidence page size",
    f_maxRootDepth: "Project-root lookup depth",
    f_gateStdoutMaxBytes: "Gate output cap (bytes)",
    f_digestTimeoutMs: "Digest timeout (ms)",
    f_decayIntervalMs: "Decay interval (ms)",
    f_maxInjectedRules: "Rules injected per turn",
  },
};

/** locale 命名空间键。 */
const LOCALE_NS_KEY = "sentinel" as const satisfies keyof LocaleNamespaceMap;

/** 本包客户端字典的命名空间。 */
export type LocaleNs = typeof LOCALE_NS_KEY;

/** 绑定到本包命名空间的取文案函数。 */
export type Translate = OfficialTranslateNS<LocaleNs>;

declare module "@deepseek-ai/dsh-client-ui-slots/client" {
  interface LocaleNamespaceMap {
    sentinel: keyof UiMessages;
  }
}

/** 命名空间字面量：注册与 bind 都用它，避免两处各写一份。 */
export const SENTINEL_LOCALE_NS: LocaleNs = LOCALE_NS_KEY;
