// lib/settings-schema.ts —— 设置接口的**单一来源**：条目 schema + 内置默认底座 +
// 值快照函数（命名空间常量在 lib/settings-names.ts，客户端可零依赖引用）。

import Schema from "@deepseek-ai/schemastery";
import type { Volatile } from "@deepseek-ai/cordis";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import {
  DEFAULT_CHAIN_RESUME_DELAY_MS,
  DEFAULT_CONTINUE_COOLDOWN_MS,
  DEFAULT_CONTINUE_DELAY_MS,
  DEFAULT_DECAY_DAYS,
  DEFAULT_DECAY_INTERVAL_MS,
  DEFAULT_DEMOTE_MIN_SAMPLES,
  DEFAULT_DEMOTE_RATIO,
  DEFAULT_DEMOTE_THRESHOLD,
  DEFAULT_DIGEST_TIMEOUT_MS,
  DEFAULT_EVIDENCE_PAGE_SIZE,
  DEFAULT_GATE_BUDGET_MS,
  DEFAULT_GATE_STDOUT_MAX_BYTES,
  DEFAULT_MAX_CONTINUES,
  DEFAULT_MAX_INJECTED_RULES,
  DEFAULT_MAX_INJECTS_PER_TURN,
  DEFAULT_MAX_LESSONS_BYTES,
  DEFAULT_MAX_RESUMES,
  DEFAULT_MAX_ROOT_DEPTH,
  DEFAULT_MAX_STATEMENT_CHARS,
  DEFAULT_MAX_UNFINISHED,
  DEFAULT_PROMOTE_THRESHOLD,
  DEFAULT_RESUME_COOLDOWN_MS,
  DEFAULT_RESUME_DELAY_MS,
  DEFAULT_REVIVE_THRESHOLD,
  DEFAULT_UNFINISHED_COOLDOWN_MS,
  DEFAULT_UNFINISHED_DELAY_MS,
} from "./core/defaults.ts";

/** 消费侧（运行条目与全部判定链）看到的配置形状：plain 值，不含宿主引用。 */
export interface SentinelSettings {
  // ── 守卫（guard）：危险命令 / 网络 / 进程 / 密钥路径 ────────────────────────────
  /** 守卫总开关。关掉之后**不再拦截**任何命令——这是唯一能整体关闸的键。 */
  guardEnabled: boolean;
  /** 是否把每次判定的耗时与输入规模采样出去（传给统计与 `judge-cost` 经验）。
   *  关掉只是不再看分布，判定本身一字不变。 */
  guardJudgeStats: boolean;
  /** 追加的密钥路径模式（正则源串，加载期校验，非法串点名后忽略）。 */
  guardExtraSecretPatterns: string[];

  // ── 门禁（gate）：回合结束前跑检查 ─────────────────────────────────────────────
  /** 门禁总开关。关掉之后回合结束时不再跑任何检查。 */
  gateEnabled: boolean;
  /** 每个回合最多注入几次（超过就放行并写明原因；该回合批次通过时清零）。 */
  gateMaxInjectsPerTurn: number;
  /** 单个批次的预算（毫秒）：剩余预算低于下限时不再起新门禁。 */
  gateBudgetMs: number;
  /** 额外门禁脚本：空串 = 不启用。填 `check:all` 这类项目自己声明的脚本名才会发 `pnpm run`。 */
  gatePnpmScripts: string;
  /** 供应链扫描开关（默认关）：它要联网、要额外工具，不能在每个编辑回合替用户决定。 */
  gateSecurityAudit: boolean;
  /** 【部署值】向上找项目根的最大层数：调小会在深层仓里误判「没有项目根」。 */
  maxRootDepth: number;
  /** 【部署值】门禁命令 stdout 的捕获上限（字节）：超过之后宿主只保留尾部。 */
  gateStdoutMaxBytes: number;

  // ── 中断恢复（rescue）：失败分类、续跑、重试 ───────────────────────────────────────
  /** 中断恢复总开关。关掉之后不再自动续跑任何被中断的回合。 */
  rescueEnabled: boolean;
  /** 排除的提供方名单（这些提供方的失败不做自动重试）。 */
  rescueProviderExcludes: string[];
  /** 中断恢复的延迟（毫秒）：中断之后等这么久再重激发，给宿主写完会话状态的时间。 */
  rescueResumeDelayMs: number;
  /** 中断恢复的冷却（毫秒）：同一会话两次自动重激发之间的最小间隔。 */
  rescueResumeCooldownMs: number;
  /** 中断恢复的配额：一轮里最多自动重激发几次（0 = 关掉这一路）。 */
  rescueMaxResumes: number;
  /** 链路续跑的延迟（毫秒）：多步任务被截断后接着跑的那一路，比 resume 更保守。 */
  rescueChainResumeDelayMs: number;
  /** max-tokens 续写的延迟（毫秒）：输出被长度截断后立刻续写。 */
  rescueContinueDelayMs: number;
  /** max-tokens 续写的冷却（毫秒）。 */
  rescueContinueCooldownMs: number;
  /** max-tokens 续写的配额（0 = 关掉）。 */
  rescueMaxContinues: number;
  /** 是否在时间线还有未开项（todos）时也自动续跑。 */
  rescueResumeOnOpenTodos: boolean;
  /** 未完成项驱动续跑的延迟（毫秒）。 */
  rescueUnfinishedDelayMs: number;
  /** 未完成项续跑的冷却（毫秒）。 */
  rescueUnfinishedCooldownMs: number;
  /** 未完成项续跑的配额（0 = 关掉）。 */
  rescueMaxUnfinished: number;
  /**
   * 未完成项走 steer 模式（默认**关**）：它在回合结束边界上改写宿主行为（turn-stopping +
   * steer），风险面比三类注入宽，默认交给用户显式打开。
   */
  rescueUnfinishedSteerMode: boolean;

  // ── 经验（lessons）：沉淀、注入、衰减 ──────────────────────────────────────────
  /** 经验闭环总开关。 */
  lessonsEnabled: boolean;
  /** 采集开关：是否从回合里识别并落盘经验。 */
  lessonsReportEnabled: boolean;
  /** 注入开关：每个回合开头是否把经验规则注入提示词。 */
  lessonsInjectEnabled: boolean;
  /** 设置卡是否显示经验分区（关掉只是不显示，采集与注入不受影响）。 */
  lessonsSectionEnabled: boolean;
  /** 升级阈值：同一模式被确认这么多次后从经验升为候选规则。 */
  lessonsPromoteThreshold: number;
  /** 降级阈值：连续命中这么多次坏行为后降级。 */
  lessonsDemoteThreshold: number;
  /** 降级所需的最小样本量：样本太少时比例不可信，宁可不降级。 */
  lessonsDemoteMinSamples: number;
  /** 降级比例阈值（0..1）：坏命中占比超过它才降级。 */
  lessonsDemoteRatio: number;
  /** 衰减天数：这么久没被命中就进入衰减。 */
  lessonsDecayDays: number;
  /** 恢复阈值：衰减中的规则被再次命中这么多次后恢复。 */
  lessonsReviveThreshold: number;
  /** 规则卡总字节上限（按保存前 JSON 载荷合计）：`0` = 不设上限；超限按状态淘汰卡片，流水不裁。 */
  lessonsMaxLessonsBytes: number;
  /** 规则正文的写入上限（字符）：armed 正文整段进提示词，没有这条上限时一次写请求就能塞满。 */
  lessonsMaxStatementChars: number;
  /** 证据时间线的页大小：服务端只读这个数，客户端只带 cursor。 */
  lessonsEvidencePageSize: number;
  /** 【部署值】提炼的单次超时上限（毫秒）：超时为 0 时提炼一帧都读不到。 */
  digestTimeoutMs: number;
  /** 【部署值】衰减定时器的间隔（毫秒）：零间隔会让它变成忙循环。 */
  decayIntervalMs: number;
  /** 【部署值】每回合注入的规则条数上限：`0` 是有语义的（不设上限）。 */
  maxInjectedRules: number;
}

/**
 * 内置默认底座：每个字段逐条落成下面 ConfigSchema 的 `.default(...)`（数组默认值必须是完整
 * 清单：数组整体替换、不做增量合并，settings 服务的写入路径如此）。唯一来源留在本处，schema
 * 与降级读取（numOf / strArray）都引用它，防两处漂移。
 *
 * ⚠ 设置条目 FAILED / 不在组合里时，运行条目就落回这份——它必须永远是「闸门开着」那一组值。
 * 整体与其数组都冻结：降级路径把这份实例**直接**交给下游当判定配置，任何一处直接改写
 * （push / sort / 改字段）都会永久污染全局默认底座，后续所有降级判定读到坏值。
 */
export const BUILTIN_BASE: SentinelSettings = {
  guardEnabled: true,
  guardJudgeStats: true,
  guardExtraSecretPatterns: [],

  gateEnabled: true,
  gateMaxInjectsPerTurn: DEFAULT_MAX_INJECTS_PER_TURN,
  gateBudgetMs: DEFAULT_GATE_BUDGET_MS,
  gatePnpmScripts: "",
  gateSecurityAudit: false,
  maxRootDepth: DEFAULT_MAX_ROOT_DEPTH,
  gateStdoutMaxBytes: DEFAULT_GATE_STDOUT_MAX_BYTES,

  rescueEnabled: true,
  rescueProviderExcludes: [],
  rescueResumeDelayMs: DEFAULT_RESUME_DELAY_MS,
  rescueResumeCooldownMs: DEFAULT_RESUME_COOLDOWN_MS,
  rescueMaxResumes: DEFAULT_MAX_RESUMES,
  rescueChainResumeDelayMs: DEFAULT_CHAIN_RESUME_DELAY_MS,
  rescueContinueDelayMs: DEFAULT_CONTINUE_DELAY_MS,
  rescueContinueCooldownMs: DEFAULT_CONTINUE_COOLDOWN_MS,
  rescueMaxContinues: DEFAULT_MAX_CONTINUES,
  rescueResumeOnOpenTodos: true,
  rescueUnfinishedDelayMs: DEFAULT_UNFINISHED_DELAY_MS,
  rescueUnfinishedCooldownMs: DEFAULT_UNFINISHED_COOLDOWN_MS,
  rescueMaxUnfinished: DEFAULT_MAX_UNFINISHED,
  rescueUnfinishedSteerMode: false,

  lessonsEnabled: true,
  lessonsReportEnabled: true,
  lessonsInjectEnabled: true,
  lessonsSectionEnabled: true,
  lessonsPromoteThreshold: DEFAULT_PROMOTE_THRESHOLD,
  lessonsDemoteThreshold: DEFAULT_DEMOTE_THRESHOLD,
  lessonsDemoteMinSamples: DEFAULT_DEMOTE_MIN_SAMPLES,
  lessonsDemoteRatio: DEFAULT_DEMOTE_RATIO,
  lessonsDecayDays: DEFAULT_DECAY_DAYS,
  lessonsReviveThreshold: DEFAULT_REVIVE_THRESHOLD,
  lessonsMaxLessonsBytes: DEFAULT_MAX_LESSONS_BYTES,
  lessonsMaxStatementChars: DEFAULT_MAX_STATEMENT_CHARS,
  lessonsEvidencePageSize: DEFAULT_EVIDENCE_PAGE_SIZE,
  digestTimeoutMs: DEFAULT_DIGEST_TIMEOUT_MS,
  decayIntervalMs: DEFAULT_DECAY_INTERVAL_MS,
  maxInjectedRules: DEFAULT_MAX_INJECTED_RULES,
};
for (const value of Object.values(BUILTIN_BASE)) {
  if (Array.isArray(value)) {
    Object.freeze(value);
  }
}
Object.freeze(BUILTIN_BASE);

/**
 * 设置条目 apply 收到的值：**volatile 字段**以 `Volatile<T>` 引用交付（引用即「实时读取」：
 * 卡片改完，下一次 `.get()` 就是新值，不需要重载插件）；**非 volatile 的 5 个部署值**
 * 以普通值交付（宿主只把 volatile 字段包成引用）。
 *
 * 这两类必须分开写：把部署值也标成 `Volatile<number>` 会让 `snapshot` 的 `.get()` 在
 * plain number 上抛错；反过来把 volatile 写成 plain 会让卡片改完不生效（读到的是装载时的
 * 旧快照）。官方同型声明见 `packages/core/agent-default-model` 的配置声明。
 */
export type ConfigRefs = {
  [Field in keyof Omit<SentinelSettings, DeploymentField>]: Volatile<SentinelSettings[Field]>;
} & Pick<SentinelSettings, DeploymentField>;

/** 部署值（非 volatile）的字段名联合：它们是「两个部署可能想设不同值」的调优参数，
 *  按官方 config.md 的判据属于行 config，不属于设置卡。宿主只投影 volatile 字段，
 *  所以这些键在卡片上只读展示、不进表单白名单。
 *
 *  它只服务**类型面**；运行期的同一份事实由下面的 `VOLATILE_KEYS` 从 schema 读回来——
 *  两处都不手抄清单，抄一份就多一处会漂的真相。 */
const DEPLOYMENT_FIELDS = [
  "maxRootDepth",
  "gateStdoutMaxBytes",
  "digestTimeoutMs",
  "decayIntervalMs",
  "maxInjectedRules",
] as const;

type DeploymentField = (typeof DEPLOYMENT_FIELDS)[number];

/**
 * 把值（引用）落成一次判定用的 plain Config：下游判定链因此一行不改、也不持有宿主引用。
 * 官方同款读法见 `lib/settings-read.ts` 的 `settingsOf(config)`（逐字段 `.get()`）。
 * 数组字段一律 `[...]` 复制：`Volatile<T>.get()` 对对象返回只读快照，而消费侧要的是可变
 * 数组；复制顺带保证「每次调用实时获取」的读数不被下游直接改写。
 */
export function snapshot(config: ConfigRefs): SentinelSettings {
  return {
    guardEnabled: config.guardEnabled.get(),
    guardJudgeStats: config.guardJudgeStats.get(),
    guardExtraSecretPatterns: [...config.guardExtraSecretPatterns.get()],

    gateEnabled: config.gateEnabled.get(),
    gateMaxInjectsPerTurn: config.gateMaxInjectsPerTurn.get(),
    gateBudgetMs: config.gateBudgetMs.get(),
    gatePnpmScripts: config.gatePnpmScripts.get(),
    gateSecurityAudit: config.gateSecurityAudit.get(),
    maxRootDepth: config.maxRootDepth,
    gateStdoutMaxBytes: config.gateStdoutMaxBytes,

    rescueEnabled: config.rescueEnabled.get(),
    rescueProviderExcludes: [...config.rescueProviderExcludes.get()],
    rescueResumeDelayMs: config.rescueResumeDelayMs.get(),
    rescueResumeCooldownMs: config.rescueResumeCooldownMs.get(),
    rescueMaxResumes: config.rescueMaxResumes.get(),
    rescueChainResumeDelayMs: config.rescueChainResumeDelayMs.get(),
    rescueContinueDelayMs: config.rescueContinueDelayMs.get(),
    rescueContinueCooldownMs: config.rescueContinueCooldownMs.get(),
    rescueMaxContinues: config.rescueMaxContinues.get(),
    rescueResumeOnOpenTodos: config.rescueResumeOnOpenTodos.get(),
    rescueUnfinishedDelayMs: config.rescueUnfinishedDelayMs.get(),
    rescueUnfinishedCooldownMs: config.rescueUnfinishedCooldownMs.get(),
    rescueMaxUnfinished: config.rescueMaxUnfinished.get(),
    rescueUnfinishedSteerMode: config.rescueUnfinishedSteerMode.get(),

    lessonsEnabled: config.lessonsEnabled.get(),
    lessonsReportEnabled: config.lessonsReportEnabled.get(),
    lessonsInjectEnabled: config.lessonsInjectEnabled.get(),
    lessonsSectionEnabled: config.lessonsSectionEnabled.get(),
    lessonsPromoteThreshold: config.lessonsPromoteThreshold.get(),
    lessonsDemoteThreshold: config.lessonsDemoteThreshold.get(),
    lessonsDemoteMinSamples: config.lessonsDemoteMinSamples.get(),
    lessonsDemoteRatio: config.lessonsDemoteRatio.get(),
    lessonsDecayDays: config.lessonsDecayDays.get(),
    lessonsReviveThreshold: config.lessonsReviveThreshold.get(),
    lessonsMaxLessonsBytes: config.lessonsMaxLessonsBytes.get(),
    lessonsMaxStatementChars: config.lessonsMaxStatementChars.get(),
    lessonsEvidencePageSize: config.lessonsEvidencePageSize.get(),
    digestTimeoutMs: config.digestTimeoutMs,
    decayIntervalMs: config.decayIntervalMs,
    maxInjectedRules: config.maxInjectedRules,
  };
}

/**
 * 设置条目的 Config schema（= 设置命名空间的表单投影 + 行 config 的校验条件）。
 *
 * 每一档约束都对应一条**运行期真实后果**，不是装饰：
 *  - `gateBudgetMs` 的下限 10000：低于它跑任何门禁都必然超时，等于把门禁写成假失败；
 *  - 各 `*CooldownMs` 的下限 5000：再小就等于抖动时反复点火；
 *  - `lessonsDemoteRatio` 的 0.05 步进：比例要能表达出「5% 的坏命中」这一档；
 *  - `recall` 类 0 值坑：`rescueMaxResumes` / `rescueMaxContinues` / `rescueMaxUnfinished`
 *    的 0 是**有语义的**（关掉那一路），所以它们没有 `.min(1)`；
 *  - `lessonsMaxLessonsBytes` 与 `maxInjectedRules` 的 0 同样有语义（不设上限）。
 *
 * ⚠ 这份严格 schema 现在**只**挂在设置条目上：它校验失败只可能让设置接口下线，
 * 拦危险命令的是另一个条目（host.ts），那条路上没有任何用户可编辑的 Config。
 */
const SETTINGS_SHAPE = {
  // ── 守卫 ──
  guardEnabled: Schema.boolean().default(BUILTIN_BASE.guardEnabled).volatile(),
  guardJudgeStats: Schema.boolean().default(BUILTIN_BASE.guardJudgeStats).volatile(),
  guardExtraSecretPatterns: Schema.array(String)
    .default([...BUILTIN_BASE.guardExtraSecretPatterns])
    .volatile(),

  // ── 门禁 ──
  gateEnabled: Schema.boolean().default(BUILTIN_BASE.gateEnabled).volatile(),
  gateMaxInjectsPerTurn: Schema.natural()
    .min(1)
    .max(5)
    .default(BUILTIN_BASE.gateMaxInjectsPerTurn)
    .volatile(),
  gateBudgetMs: Schema.natural()
    .min(10_000)
    .max(600_000)
    .default(BUILTIN_BASE.gateBudgetMs)
    .volatile(),
  gatePnpmScripts: Schema.string().default(BUILTIN_BASE.gatePnpmScripts).volatile(),
  gateSecurityAudit: Schema.boolean().default(BUILTIN_BASE.gateSecurityAudit).volatile(),
  // 部署值：不标 volatile ⇒ 不进设置卡（宿主只投影 volatile 字段），以普通值交进 apply。
  maxRootDepth: Schema.natural().min(0).default(BUILTIN_BASE.maxRootDepth),
  gateStdoutMaxBytes: Schema.natural()
    .min(4096)
    .max(1_048_576)
    .default(BUILTIN_BASE.gateStdoutMaxBytes),

  // ── 中断恢复 ──
  rescueEnabled: Schema.boolean().default(BUILTIN_BASE.rescueEnabled).volatile(),
  rescueProviderExcludes: Schema.array(String)
    .default([...BUILTIN_BASE.rescueProviderExcludes])
    .volatile(),
  rescueResumeDelayMs: Schema.natural()
    .min(1000)
    .max(300_000)
    .default(BUILTIN_BASE.rescueResumeDelayMs)
    .volatile(),
  rescueResumeCooldownMs: Schema.natural()
    .min(5000)
    .max(3_600_000)
    .default(BUILTIN_BASE.rescueResumeCooldownMs)
    .volatile(),
  rescueMaxResumes: Schema.natural()
    .min(0)
    .max(20)
    .default(BUILTIN_BASE.rescueMaxResumes)
    .volatile(),
  rescueChainResumeDelayMs: Schema.natural()
    .min(1000)
    .max(300_000)
    .default(BUILTIN_BASE.rescueChainResumeDelayMs)
    .volatile(),
  rescueContinueDelayMs: Schema.natural()
    .min(500)
    .max(300_000)
    .default(BUILTIN_BASE.rescueContinueDelayMs)
    .volatile(),
  rescueContinueCooldownMs: Schema.natural()
    .min(5000)
    .max(3_600_000)
    .default(BUILTIN_BASE.rescueContinueCooldownMs)
    .volatile(),
  rescueMaxContinues: Schema.natural()
    .min(0)
    .max(20)
    .default(BUILTIN_BASE.rescueMaxContinues)
    .volatile(),
  rescueResumeOnOpenTodos: Schema.boolean()
    .default(BUILTIN_BASE.rescueResumeOnOpenTodos)
    .volatile(),
  rescueUnfinishedDelayMs: Schema.natural()
    .min(1000)
    .max(300_000)
    .default(BUILTIN_BASE.rescueUnfinishedDelayMs)
    .volatile(),
  rescueUnfinishedCooldownMs: Schema.natural()
    .min(5000)
    .max(3_600_000)
    .default(BUILTIN_BASE.rescueUnfinishedCooldownMs)
    .volatile(),
  rescueMaxUnfinished: Schema.natural()
    .min(0)
    .max(20)
    .default(BUILTIN_BASE.rescueMaxUnfinished)
    .volatile(),
  rescueUnfinishedSteerMode: Schema.boolean()
    .default(BUILTIN_BASE.rescueUnfinishedSteerMode)
    .volatile(),

  // ── 经验 ──
  lessonsEnabled: Schema.boolean().default(BUILTIN_BASE.lessonsEnabled).volatile(),
  lessonsReportEnabled: Schema.boolean().default(BUILTIN_BASE.lessonsReportEnabled).volatile(),
  lessonsInjectEnabled: Schema.boolean().default(BUILTIN_BASE.lessonsInjectEnabled).volatile(),
  lessonsSectionEnabled: Schema.boolean().default(BUILTIN_BASE.lessonsSectionEnabled).volatile(),
  lessonsPromoteThreshold: Schema.natural()
    .min(1)
    .max(20)
    .default(BUILTIN_BASE.lessonsPromoteThreshold)
    .volatile(),
  lessonsDemoteThreshold: Schema.natural()
    .min(1)
    .max(50)
    .default(BUILTIN_BASE.lessonsDemoteThreshold)
    .volatile(),
  lessonsDemoteMinSamples: Schema.natural()
    .min(1)
    .max(100)
    .default(BUILTIN_BASE.lessonsDemoteMinSamples)
    .volatile(),
  lessonsDemoteRatio: Schema.number()
    .min(0.05)
    .max(1)
    .step(0.05)
    .default(BUILTIN_BASE.lessonsDemoteRatio)
    .volatile(),
  lessonsDecayDays: Schema.natural()
    .min(1)
    .max(365)
    .default(BUILTIN_BASE.lessonsDecayDays)
    .volatile(),
  lessonsReviveThreshold: Schema.natural()
    .min(2)
    .max(20)
    .default(BUILTIN_BASE.lessonsReviveThreshold)
    .volatile(),
  // 0 = 不设上限：用户拍板「不为省 token 截断内容」。保险丝只在显式要求时给，
  // 所以这里没有 `.min(1)`。
  lessonsMaxLessonsBytes: Schema.natural()
    .max(1024 * 1024 * 1024)
    .default(BUILTIN_BASE.lessonsMaxLessonsBytes)
    .volatile(),
  lessonsMaxStatementChars: Schema.natural()
    .min(1)
    .max(100_000)
    .default(BUILTIN_BASE.lessonsMaxStatementChars)
    .volatile(),
  lessonsEvidencePageSize: Schema.natural()
    .min(5)
    .max(100)
    .default(BUILTIN_BASE.lessonsEvidencePageSize)
    .volatile(),
  digestTimeoutMs: Schema.natural().min(1000).default(BUILTIN_BASE.digestTimeoutMs),
  decayIntervalMs: Schema.natural().min(1000).default(BUILTIN_BASE.decayIntervalMs),
  maxInjectedRules: Schema.natural().max(1000).default(BUILTIN_BASE.maxInjectedRules),
};

export const ConfigSchema = Schema.object(SETTINGS_SHAPE);

/** 部署字段越界回落的告警：字段名与宿主报的原因一起点名，用户才知道该改哪一格。 */
function warnDeploymentFallback(field: DeploymentField, reason: string): void {
  console.warn(
    `[sentinel] settings 数值字段 ${field} ${reason}；回落内置默认 ${String(BUILTIN_BASE[field])}`,
  );
}

const DEPLOYMENT_FIELD_SET: ReadonlySet<string> = new Set(DEPLOYMENT_FIELDS);

/** schemastery 的标准校验是同步的；标准类型允许 Promise，这里先收窄成同步结果。 */
interface SyncConfigIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
}
type SyncConfigResult =
  | { readonly value: unknown }
  | { readonly issues: readonly SyncConfigIssue[] };

function isDeploymentField(value: unknown): value is DeploymentField {
  return typeof value === "string" && DEPLOYMENT_FIELD_SET.has(value);
}

/** 从标准校验的 issues 里找第一条落在部署字段上的；路径首段不是部署字段时返回 undefined。 */
function deploymentIssueOf(
  issues: readonly SyncConfigIssue[],
): { field: DeploymentField; message: string } | undefined {
  let found: { field: DeploymentField; message: string } | undefined;
  for (const issue of issues) {
    const head: unknown = issue.path?.[0];
    /* v8 ignore next 2 —— schemastery 的 issues 路径只放字符串键；`{ key }` 形态是标准类型允许的写法，这里只做防御收窄 */
    const key: unknown =
      typeof head === "object" && head !== null && "key" in head ? head.key : head;
    if (isDeploymentField(key)) {
      found = { field: key, message: issue.message };
      break;
    }
  }
  return found;
}

/**
 * 宿主热重载会把改过的行 config 重新送进 `~standard.validate`。五个部署值越界原本会让
 * sentinel-settings 条目 FAILED、整组设置读数下线；这里删掉报错的部署字段重新校验，让它们
 * 回落内置默认并告警，其余字段（设置卡表单值）的越界仍按 schema 拒绝。
 *
 * 只包 `~standard.validate`：宿主 `resolveConfig` 只走这一条路；`ConfigSchema.dict` 的逐键
 * 边界（bounds 测试读取的 min/max/step）不改，表单投影也不受影响。
 */
const standardConfig = ConfigSchema["~standard"];

function validateConfigValue(value: unknown): SyncConfigResult {
  const result = standardConfig.validate(value);
  /* v8 ignore next 3 —— schemastery 的标准校验同步返回，标准类型里的 Promise 分支不可触发 */
  if (result instanceof Promise) {
    throw new TypeError("settings schema validation must be synchronous");
  }
  return result;
}

Object.defineProperty(ConfigSchema, "~standard", {
  configurable: true,
  enumerable: false,
  value: {
    ...standardConfig,
    validate(value: unknown): SyncConfigResult {
      let candidate = value;
      let result = validateConfigValue(candidate);
      while (!("value" in result)) {
        if (!isRecord(candidate)) {
          return result;
        }
        const issue = deploymentIssueOf(result.issues);
        if (issue === undefined) {
          return result;
        }
        warnDeploymentFallback(issue.field, issue.message);
        const next: Record<string, unknown> = { ...candidate };
        Reflect.deleteProperty(next, issue.field);
        candidate = next;
        result = validateConfigValue(candidate);
      }
      return result;
    },
  },
});

/**
 * 哪些设置键由宿主以 `Volatile` 引用交付——**从交给 schema 的同一份字段表读回来**，不另抄一份清单。
 *
 * 这个区分是承重的：宿主只把声明了 `.volatile()` 的顶层字段包成引用，其余字段原样
 * 交 plain 值（官方同款读法见 client-modules 的 `config-projection.ts`，它以
 * `isReference(raw) ? raw.get() : raw` 取每一种）。所以「哪些键有 `.get()`」是 schema
 * 的因，不是可以有第二份真相的配置。
 *
 * 抄一份手写名单会漂在两个方向：名单多一个 ⇒ 校验要求一个永远不来的引用；少一个 ⇒
 * 校验放行一个运行期会抛错的 `.get()`。两向都在**装配期**埋一颗雷，而不是在改 schema 的
 * 那一刻。故这里只读 `SETTINGS_SHAPE` 各节点的 `meta.volatile`——`meta` 是 schemastery
 * 接口里公开的成员，不需要绕开类型；字段表本身也就是 `ConfigSchema` 构造时的同一批节点。
 */
export const VOLATILE_KEYS: readonly string[] = Object.entries(SETTINGS_SHAPE)
  .filter(([, node]) => node.meta.volatile === true)
  .map(([key]) => key);

const PLAIN_KEYS: readonly string[] = Object.keys(BUILTIN_BASE).filter(
  (key) => !VOLATILE_KEYS.includes(key),
);

/** 校验部署字段表与非 volatile 键逐名对齐：改一侧漏改另一侧时在装配期点名。
 *  独立成函数是为了让这条判据本身有可执行的回归面（模块加载只走成功那一支）。 */
export function assertDeploymentFields(
  plainKeys: readonly string[],
  fields: readonly string[],
): void {
  if (
    plainKeys.length === fields.length &&
    plainKeys.every((key) => fields.some((field) => field === key))
  ) {
    return;
  }
  throw new TypeError(
    "settings schema: the deployment field list drifted from the non-volatile keys; both must be changed together",
  );
}

assertDeploymentFields(PLAIN_KEYS, DEPLOYMENT_FIELDS);

/** 值守卫：**只有 volatile 字段**必须是带 `get()` 的引用，其余字段按设计是 plain 值。
 *
 *  这条区分是官方契约（client-modules 的 `config-projection.ts` 以
 *  `isReference(raw) ? raw.get() : raw` 取每一种），而形状错必须在 apply 阶段点名：
 *  漏到运行条目第一次工具调用才抛错的话，那条路径没有 try/catch，等于闸门每次调用都抛。
 *  设置条目 FAILED 后不 provide 取值接口，运行条目自然回落 BUILTIN_BASE（分家设计的既定路径）。
 *
 *  volatile 名单取自 `VOLATILE_KEYS`（schema 自己读回来的），两边不各写一份。 */
const ARRAY_FIELDS: ReadonlySet<string> = new Set(
  Object.entries(BUILTIN_BASE)
    .filter(([, base]) => Array.isArray(base))
    .map(([key]) => key),
);

export function isConfigRefs(value: unknown): value is ConfigRefs {
  if (!isRecord(value)) {
    return false;
  }
  return Object.keys(BUILTIN_BASE).every((key) => {
    const raw: unknown = value[key];
    if (VOLATILE_KEYS.includes(key)) {
      if (!isRecord(raw)) {
        return false;
      }
      const get: unknown = raw["get"];
      if (typeof get !== "function") {
        return false;
      }
      if (!ARRAY_FIELDS.has(key)) {
        return true;
      }
      try {
        const read: unknown = Reflect.apply(get, raw, []);
        return Array.isArray(read);
      } catch {
        return false;
      }
    }
    return typeof raw === "number" && Number.isFinite(raw);
  });
}
