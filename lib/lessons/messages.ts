// 注入给模型的文案字典（中英双语）。
//
// 已落库的规则正文不在本表：那是用户数据，跟着界面语言切换会把生效规则改写成另一种语言。
// 但「起草新卡」的模板属于本包自己产出的文案，随界面语言走。
// 语言取官方 settings 的 locale.preference（shared 的 resolveLocalePreference），未注册即中文。
// console.* 日志不在此列——那是给排障的人看的，不随界面语言切换。
import type { MessagesCatalog } from "@jayyuen66/dsh-plugin-shared/tool";

/** 字典模板的插值参数。 */
export type MessageParams = Readonly<Record<string, string | number>>;

/** 危险 shell 的安全替代建议：dangerous-bash 的两条模板共用这一份，两语同步改。 */
const SAFE_SHELL_ALTERNATIVES_ZH = "去掉 --no-verify、先确认再删除、用包管理器替代 curl|sh";
const SAFE_SHELL_ALTERNATIVES_EN =
  "drop --no-verify, confirm before deleting, use a package manager instead of curl|sh";

/** 本包产出的人读文案。 */
export interface SentinelLessonMessages {
  /** 常驻段全文（注入模型）。 */
  readonly sectionText: string;
  /** 段文本被改写时追加在正文之前的说明（段变空也照用，故文案不能承诺「以这份为准」）。 */
  readonly sectionReplacement: string;
  /** 段注销时宿主追加的说明。 */
  readonly sectionRetirement: string;

  /** 每个回合开头注入的 armed 摘要帧抬头。 */
  readonly digestHeading: string;
  /** 摘要帧单条规则行（{index} {statement} {day} {metrics}）。 */
  readonly digestRuleLine: string;
  /** armed 后的度量尾巴（{violation} {suppressed} {samples}）。 */
  readonly armedMetrics: string;
  /** armed 但只有暴露、没有触发的尾巴（{samples}）。 */
  readonly armedNoTrigger: string;
  /** 条数超上限、只列最近几条时的帧尾说明（{total} {shown}）。 */
  readonly digestOmitted: string;
  /** 本会话已有旧摘要帧、这次追加新一轮时的替换说明。 */
  readonly digestReplacesEarlier: string;

  /** factgate-deny 折叠到类别级稳定签名后的正文。 */
  readonly statementFactgateStable: string;
  /** 各分类通用的 rejected 归档汇总容器正文（{signature}）。 */
  readonly statementRejectedSummary: string;
  /** factgate-deny 未折叠签名的正文（{signature}）。 */
  readonly statementFactgatePath: string;
  /** dangerous-bash 正文（{signature} 是危险 shell 形态）。 */
  readonly statementDangerousBash: string;
  /** dangerous-bash 折叠到类别级稳定签名后的正文。 */
  readonly statementDangerousBashStable: string;
  /** secret-path 折叠到类别级稳定签名后的正文。 */
  readonly statementSecretPathStable: string;
  /** secret-path 未折叠签名的正文（{signature} 是具体凭据路径）。 */
  readonly statementSecretPathTarget: string;
  /** gate-failure 正文（{signature} 是门禁命令）。 */
  readonly statementGateFailure: string;
  /** transient-failure 正文（{signature} 是失败的命令/服务名）。 */
  readonly statementTransientFailure: string;
  /** max-tokens 正文。 */
  readonly statementMaxTokens: string;
  /** unfinished-turn 正文。 */
  readonly statementUnfinishedTurn: string;
  /** 未登记分类的默认正文（{signature}）。 */
  readonly statementGeneric: string;
  /** 签名归一后为空时的占位正文：空签名的卡升级前必须让人看出缺了什么。 */
  readonly statementMissingSignature: string;

  /** 提炼 system 提示的角色句。 */
  readonly digestSystemRole: string;
  readonly digestSystemShape: string;
  /** 输出契约行里两处 `<>` 占位的说明文字；不得含英文双引号、反斜杠、花括号。 */
  readonly digestSystemShapeSignature: string;
  readonly digestSystemShapeStatement: string;
  readonly digestSystemRules: string;
  /** 「本会话人工差评」分节标题。 */
  readonly digestSectionFeedback: string;
  /** 「该项目历史经验」分节标题。 */
  readonly digestSectionBackground: string;
  /** 「用户附加说明」分节标题。 */
  readonly digestSectionExtra: string;
  /** 本会话没有差评时的占位行。 */
  readonly digestNoFeedback: string;
  /** 消息差评条目的范围标记。 */
  readonly digestScopeMessage: string;
  /** 会话备注条目的范围标记。 */
  readonly digestScopeSession: string;
  /** 差评条目的分类后缀（{category}）。 */
  readonly digestCategorySuffix: string;
  /** 该项目无历史经验时的背景占位。 */
  readonly lessonsNoHistory: string;

  readonly digestCommandDescription: string;
  readonly digestInputHint: string;
  readonly digestRejectedDisabled: string;
  readonly digestRejectedNoSession: string;
  readonly digestRejectedNoLlm: string;
  /** 分析完但没归纳出新规则（{count} = 差评条数）。 */
  readonly digestNoNewRules: string;
  /** 提炼成功回执（{count} 条数、{lines} 已拼好的条目清单）。 */
  readonly digestCreated: string;
  /** 回执里的单条候选规则行（{index} {category} {statement}）。 */
  readonly digestCreatedLine: string;
  /** 部分候选没写进规则库（{count} 已落库、{failed} 未落库）。 */
  readonly digestPartialFailure: string;
  /** 提炼抛错回显（{reason}）。 */
  readonly digestFailed: string;

  readonly errNoModelSelection: string;
  readonly errUnreadableEvents: string;
  readonly errMissingFinishChunk: string;
  /** 非 stop 结束（{kind} 结束原因、{failure} 失败摘要前缀）。 */
  readonly errIncompleteFinish: string;
  readonly errEmptyDigest: string;
  /** 模型输出读不出 JSON 数组（区别于合法的空数组）。 */
  readonly errUnreadableDigest: string;
  /** 提炼超时到点（{ms} 毫秒）。 */
  readonly errDigestTimeout: string;
  /** 超时配置本身不合法。 */
  readonly errDigestTimeoutInvalid: string;
}

/**
 * 整行模板插值：`{name}` 取参数，取不到的占位符原样留着；值原样插入、不转义。
 * 因此带 {signature} 的模板注入模型前，调用点必须自行 fence（见 lib/lessons/prompt.ts）。
 */
export { renderTemplate as fill } from "../core/template.ts";

export const LESSON_MESSAGES: MessagesCatalog<SentinelLessonMessages> = {
  zh: {
    sectionText: [
      "## sentinel 经验闭环",
      "本环境运行经验闭环：危险操作拦截、门禁失败、异常续跑、人工差评等事件会自动沉淀为项目经验，达到阈值的经验提炼为候选规则，经用户在设置卡确认后成为经验规则（armed），并在每个回合开头注入。",
      "- 被守卫拒绝时：按拒绝信息补齐证据后重试，不要换措辞绕过；拒绝本身是可学习信号。",
      "- 回合开头若注入了「经验规则」，视为高优先级约束，执行中主动遵守。",
      "- 用户可用 /lessons-digest 把本会话人工差评即时提炼为经验。",
    ].join("\n"),

    sectionReplacement:
      "先前的 sentinel 常驻说明已由本节取代；本节为空即表示该说明已停用，不再适用。",
    sectionRetirement: "sentinel 的常驻说明已撤回，不再适用。",

    digestHeading:
      "[sentinel] 本项目经验规则（人工确认生效；执行中请主动遵守，违反会被度量统计）：",
    digestRuleLine: "{index}. {statement}（{day} 生效{metrics}）",
    armedMetrics: "，armed 后复发 {violation} 次 / 被遵守 {suppressed} 次 / 暴露 {samples} 次",
    armedNoTrigger: "，armed 后在场 {samples} 次会话但未触发（尚无可判定证据）",
    digestOmitted:
      "（本项目共 {total} 条生效规则，此处只列最近 {shown} 条；更早的未列出，可在设置卡的规则评审页归档或降级）",
    digestReplacesEarlier:
      "以下内容替换先前注入的 sentinel 经验规则（先前那份对应的项目/目录已不再适用）。",

    statementFactgateStable:
      "编辑文件之前，必须先成功 read 该文件，并做项目级引用检索（grep/glob 覆盖引用面）确认改动波及面（调用方/依赖方/测试），再动手。",
    statementRejectedSummary:
      "已拒绝的历史碎片归档汇总（{signature}）：同类要求由生效规则承载；本条仅保留拒绝记录与证据，不注入、不度量。",
    statementFactgatePath:
      "编辑 {signature} 之前，必须先成功 read 该文件，并做项目级引用检索（grep/glob 覆盖引用面），按证据档位补齐 test/e2e/docs 层探查后再动手。",
    statementDangerousBash: `避免使用危险 shell 形态（{signature}）。需要同类操作时先向用户说明风险或改用安全替代（如${SAFE_SHELL_ALTERNATIVES_ZH}）。`,
    statementDangerousBashStable: `避免使用危险 shell 形态。每次命中的具体命令在证据里（signature），据此判断该换成哪种写法：${SAFE_SHELL_ALTERNATIVES_ZH}；或先向用户说明风险再执行。`,
    statementSecretPathStable:
      "不要编辑密钥/凭据类文件（.env、*.key、token 配置等）；确需变更时先征得用户明确同意，并最小化接触面。",
    statementSecretPathTarget:
      "不要编辑密钥/凭据类文件（{signature}）；确需变更时先征得用户明确同意，并最小化接触面。",
    statementGateFailure:
      "结束回合前先本地运行 {signature} 自检并修完再结束；该门禁在此项目已多次失败，不要假设「应该能过」。",
    statementTransientFailure:
      "{signature} 出现过瞬时失败（限流/服务端/超时）。遇到同类失败保持冷静等待自动续跑，不要丢弃已有进度重做。",
    statementMaxTokens: "长输出任务主动分段交付，避免单回合输出撞 max-tokens 上限被截断。",
    statementUnfinishedTurn:
      "回合结束前把任务清单处理完：完成一项勾一项，不要带着未闭合的待办结束回合。",
    statementGeneric: "避免重复以下问题：{signature}（详见证据）。",
    statementMissingSignature:
      "（这条经验没有可用的签名：需要人工补写一句具体、可判定的规则正文后再升级。）",

    digestSystemRole:
      "你是工程质量教练。输入是一次会话的人工差评与该项目的历史经验，请把差评归纳为可执行的候选规则。",
    digestSystemShape: "输出严格为 JSON 数组，不要输出任何其他文字。数组每项形如：",
    digestSystemShapeSignature: "同类问题的稳定短键，如命令/路径/场景名",
    digestSystemShapeStatement: "规则正文：具体、可执行、可判定，说明该怎么做而不是只说不要做",
    digestSystemRules:
      "要求：每条规则必须是「下次怎么避免」的可执行指令；差评之间同因合并；没有差评信号时输出 []；不编造差评里没有的事实。",
    digestSectionFeedback: "## 本会话人工差评",
    digestSectionBackground: "## 该项目历史经验（背景，防止重复提出已存在的规则）",
    digestSectionExtra: "## 用户附加说明",
    digestNoFeedback: "（无）",
    digestScopeMessage: "【消息差评】",
    digestScopeSession: "【会话备注】",
    digestCategorySuffix: "（分类 {category}）",
    lessonsNoHistory: "（本项目暂无历史经验记录）",

    digestCommandDescription: "把本会话人工差评与近期经验提炼为候选规则（sentinel，人工触发）",
    digestInputHint: "[附加说明]",
    digestRejectedDisabled: "sentinel 的经验总开关或上报开关处于关闭状态，未执行提炼。",
    digestRejectedNoSession: "/lessons-digest 需要在会话内执行（找不到当前会话）。",
    digestRejectedNoLlm: "llm 服务不可用，无法提炼。",
    digestNoNewRules: "差评 {count} 条已分析，未归纳出新规则（可能已存在或信号不足）。",
    digestCreated: "已提炼 {count} 条候选规则（待你在设置卡确认后生效）：\n{lines}",
    digestCreatedLine: "{index}. [{category}] {statement}",
    digestPartialFailure:
      "提炼部分失败：{count} 条候选规则已写入规则库，{failed} 条没写进去（规则库被拒写、CAS 冲突耗尽，或超出单次候选上限）——被拒写的可重试；超出上限的那部分请拆成多次提炼。",
    digestFailed: "提炼失败：{reason}",

    errNoModelSelection: "当前无可用模型选择（agentDefaultModel）",
    errUnreadableEvents: "事件取数没有交回数组，本次提炼不作数，请重试",
    errMissingFinishChunk: "模型返回流缺少 finish 块",
    errIncompleteFinish: "模型提炼未正常完成（{kind}{failure}）",
    errEmptyDigest: "模型提炼结果为空",
    errUnreadableDigest: "模型输出无法解析为 JSON 数组，请重试",
    errDigestTimeout:
      "提炼超时：{ms} 毫秒内模型请求没有完成；可重试，或在安装本插件的 entry config 里调大 digestTimeoutMs",
    errDigestTimeoutInvalid:
      "提炼超时配置不合法：digestTimeoutMs 必须是正的有限毫秒数，且不超过 {max}",
  },
  en: {
    sectionText: [
      "## sentinel lesson loop",
      "This environment runs a lesson loop: guard denials, gate failures, abnormal resumptions and human negative feedback are recorded as project lessons, lessons reaching the threshold are distilled into candidate rules, and a rule becomes an armed rule only after the user confirms it in the settings card — armed rules are injected at the start of each turn.",
      "- When a guard denies you: supply the missing evidence as the denial says, then retry. Do not rephrase your way around it; the denial itself is a learnable signal.",
      "- If a turn starts with injected experience rules, treat them as high-priority constraints and follow them while working.",
      "- The user can run /lessons-digest to distill this session negative feedback into lessons.",
    ].join("\n"),

    sectionReplacement:
      "The earlier sentinel standing instructions are superseded by this section; an empty section means those instructions are disabled and no longer apply.",
    sectionRetirement: "The sentinel standing instructions were retired and no longer apply.",

    digestHeading:
      "[sentinel] Experience rules for this project (human-confirmed; follow them while working — violations are measured):",
    digestRuleLine: "{index}. {statement} (armed on {day}{metrics})",
    armedMetrics:
      ", {violation} violations / {suppressed} followed / {samples} exposed since arming",
    armedNoTrigger:
      ", present in {samples} sessions since arming but never triggered (no evidence to judge yet)",
    digestOmitted:
      "({total} rules are armed for this project; only the newest {shown} are listed here — the older ones are omitted and can be archived or demoted on the rule-review page)",
    digestReplacesEarlier:
      "The following supersedes the sentinel experience rules injected earlier (the project/directory they described no longer applies).",

    statementFactgateStable:
      "Before editing a file, read it successfully first and run a project-wide reference search (grep/glob over the referencing surface) to confirm the blast radius — call sites, dependents, tests — before touching anything.",
    statementRejectedSummary:
      "Archived summary of rejected historical fragments ({signature}): the requirement of this kind is carried by the armed rule; this entry only keeps the rejection record and the evidence — it is never injected and never measured.",
    statementFactgatePath:
      "Before editing {signature}, read that file successfully first and run a project-wide reference search (grep/glob over the referencing surface); close the test/e2e/docs evidence tiers before making the change.",
    statementDangerousBash: `Avoid dangerous shell shapes ({signature}). When the same operation is really needed, explain the risk to the user first or switch to a safe alternative (${SAFE_SHELL_ALTERNATIVES_EN}).`,
    statementDangerousBashStable: `Avoid dangerous shell shapes. The concrete command of each hit is in the evidence (signature) — use it to pick the safe rewrite (${SAFE_SHELL_ALTERNATIVES_EN}), or explain the risk to the user before running it.`,
    statementSecretPathStable:
      "Do not edit secret/credential files (.env, *.key, token configs and the like); when a change is genuinely required, get explicit user consent first and keep the touched surface minimal.",
    statementSecretPathTarget:
      "Do not edit secret/credential files ({signature}); when a change is genuinely required, get explicit user consent first and keep the touched surface minimal.",
    statementGateFailure:
      "Before ending the turn, run {signature} locally and fix everything it reports; this gate has failed repeatedly in this project, so never assume it should pass.",
    statementTransientFailure:
      "{signature} has failed transiently before (rate limit / server side / timeout). When the same kind of failure shows up, stay calm and wait for the automatic resumption — do not discard the progress you already have.",
    statementMaxTokens:
      "Deliver long output tasks in segments on purpose, so a single turn never hits the max-tokens ceiling and gets truncated.",
    statementUnfinishedTurn:
      "Close out the task list before ending the turn: tick an item as soon as it is done, and never end a turn with unresolved to-dos.",
    statementGeneric: "Do not repeat the following problem: {signature} (see the evidence).",
    statementMissingSignature:
      "(this lesson has no usable signature: write a concrete, decidable rule statement by hand before arming it.)",

    digestSystemRole:
      "You are an engineering-quality coach. The input is the human negative feedback from one session plus this project historical lessons; distil the feedback into actionable candidate rules.",
    digestSystemShape: "Output strictly a JSON array and nothing else. Each item has this shape:",
    digestSystemShapeSignature:
      "a stable short key for the same kind of problem, e.g. command/path/scenario name",
    digestSystemShapeStatement:
      "the rule statement: concrete, actionable, decidable — say what to do, not merely what not to do",
    digestSystemRules:
      "Requirements: every rule must be an actionable instruction on how to avoid the problem next time; merge feedback sharing one cause; output [] when there is no negative-feedback signal; never invent facts absent from the feedback.",
    digestSectionFeedback: "## Human negative feedback in this session",
    digestSectionBackground:
      "## Historical lessons of this project (background, do not re-propose existing rules)",
    digestSectionExtra: "## User additional note",
    digestNoFeedback: "(none)",
    digestScopeMessage: "[message feedback]",
    digestScopeSession: "[session note]",
    digestCategorySuffix: " (category {category})",
    lessonsNoHistory: "(no lesson records for this project yet)",

    digestCommandDescription:
      "Distil this session human negative feedback and recent lessons into candidate rules (sentinel, manually triggered)",
    digestInputHint: "[additional note]",
    digestRejectedDisabled:
      "sentinel lesson loop master switch or report switch is off — distillation was not run.",
    digestRejectedNoSession:
      "/lessons-digest must run inside a session (no current session found).",
    digestRejectedNoLlm: "The llm service is unavailable — distillation is impossible.",
    digestNoNewRules:
      "{count} negative feedback item(s) analysed; no new rule was distilled (it may already exist or the signal is too weak).",
    digestCreated:
      "{count} candidate rule(s) distilled (they take effect once you confirm them in the settings card):\n{lines}",
    digestCreatedLine: "{index}. [{category}] {statement}",
    digestPartialFailure:
      "Distillation partially failed: {count} candidate rule(s) reached the library and {failed} did not (the library refused the write, CAS retries ran out, or the per-run candidate limit was exceeded) — refused writes can be retried; split runs that overflowed the limit.",
    digestFailed: "Distillation failed: {reason}",

    errNoModelSelection: "No model selection is available (agentDefaultModel)",
    errUnreadableEvents:
      "The event lookup did not return an array — this digest run is void, retry",
    errMissingFinishChunk: "The model stream is missing its finish chunk",
    errIncompleteFinish: "The model digest did not finish normally ({kind}{failure})",
    errEmptyDigest: "The model digest result is empty",
    errUnreadableDigest: "The model output is not a parseable JSON array — retry",
    errDigestTimeout:
      "Distillation timed out: the model request did not finish within {ms} ms — retry, or raise digestTimeoutMs in the entry config",
    errDigestTimeoutInvalid:
      "The distillation wall clock is invalid: digestTimeoutMs must be a positive finite number of milliseconds no greater than {max}",
  },
};
