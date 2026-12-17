// lib/core/defaults.ts —— **全部数值默认值的唯一来源**。

/** 编辑窗口下沿（字符）：写入 ≤ 此值且不含签名关键字 → low 档（只要 read 过）。 */
export const DEFAULT_SMALL_EDIT_CHARS = 200;
/** 编辑窗口上沿（字符）：写入 > 此值 → high 档（大段重写，按全探查取证）。 */
export const DEFAULT_BIG_EDIT_CHARS = 2000;

/** zvec-grep 注册的检索工具名：默认引用检索名单、严格规则子集与索引引导开关共用这一处。 */
export const ZVEC_GREP_SEARCH_TOOL = "zg_search";
/**
 * 可作为**引用取证**凭证的检索工具名。
 * 只有列在这里的名字才给凭证：第三方检索工具要计入取证，就把它的工具名加进来。
 */
export const DEFAULT_REF_SEARCH_TOOLS: readonly string[] = Object.freeze([
  "grep",
  "glob",
  ZVEC_GREP_SEARCH_TOOL,
]);
/** `DEFAULT_REF_SEARCH_TOOLS` 里改走「严格相对路径」规则（root + query/fts/vector）的子集。 */
export const DEFAULT_REF_SEARCH_STRICT_TOOLS: readonly string[] = Object.freeze([
  ZVEC_GREP_SEARCH_TOOL,
]);
/** 宿主自带的 stock 检索工具名：无需探测注册表，始终计入引用取证。 */
export const STOCK_REF_SEARCH_TOOLS: readonly string[] = Object.freeze(["grep", "glob"]);

/** 同一回合内最多注入几次修复反馈（超过就放行并写明原因，防止门禁把回合耗在修一处小错上）。 */
export const DEFAULT_MAX_INJECTS_PER_TURN = 2;
/** 单个门禁批次的预算（毫秒）：低于下限的剩余预算不再起新门禁（必然超时 = 假失败）。 */
export const DEFAULT_GATE_BUDGET_MS = 300_000;
/** 向上找项目根的最大层数（深嵌套 monorepo 的查找深度）：调小会在深层仓里误判「没有项目根」。 */
export const DEFAULT_MAX_ROOT_DEPTH = 10;
/** 门禁命令 stdout 的捕获上限（字节）：超过之后宿主只保留尾部。 */
export const DEFAULT_GATE_STDOUT_MAX_BYTES = 64 * 1024;

/** 读取后预检与爆炸半径预演共用的**终止截止时间**（毫秒）：到点由执行器杀进程、
 *  等待侧同时被同一个取消信号叫停，所以这两个附加证据面都不会把回合挂住。
 *  这是**工程上界，不是产品策略** —— 它不进设置接口：调大只会让一次预检跑得更久，
 *  调小的代价是证据缺失，两种都不是用户想配的东西。 */
export const DEFAULT_PREFLIGHT_TIMEOUT_MS = 3000;

/** 中断恢复的延迟（毫秒）：中断之后等这么久再重激发，给宿主把会话状态写完的时间。 */
export const DEFAULT_RESUME_DELAY_MS = 10_000;
/** 中断恢复的冷却（毫秒）：同一会话两次自动重激发之间的最小间隔，防止抖动时反复点火。 */
export const DEFAULT_RESUME_COOLDOWN_MS = 120_000;
/** 中断恢复的配额：一轮里最多自动重激发几次（0 = 关掉这一路）。 */
export const DEFAULT_MAX_RESUMES = 3;
/** 链路续跑的延迟（毫秒）：多步任务被截断后接着跑的那一路，比 resume 更保守。 */
export const DEFAULT_CHAIN_RESUME_DELAY_MS = 60_000;
/** max-tokens 续写的延迟（毫秒）：输出被长度截断后立刻续写，所以比 resume 短得多。 */
export const DEFAULT_CONTINUE_DELAY_MS = 3000;
/** max-tokens 续写的冷却（毫秒）。 */
export const DEFAULT_CONTINUE_COOLDOWN_MS = 60_000;
/** max-tokens 续写的配额（0 = 关掉）。 */
export const DEFAULT_MAX_CONTINUES = 3;
/** 未完成项（timeline/todos）驱动的续跑延迟（毫秒）。 */
export const DEFAULT_UNFINISHED_DELAY_MS = 5000;
/** 未完成项续跑的冷却（毫秒）。 */
export const DEFAULT_UNFINISHED_COOLDOWN_MS = 120_000;
/** 未完成项续跑的配额（0 = 关掉）。 */
export const DEFAULT_MAX_UNFINISHED = 2;

/**
 * 请求级 429 重试的次数上限与退避阶梯。
 * 注意它与官方 `llm-retry` 的分工：官方那条在 base 层已挂且默认就含 `RATE_LIMIT`，所以这里
 * **只在官方 `next()` 返回 undefined（放弃）之后**才开工——不是抢在它前面。
 */
export const DEFAULT_REQUEST_RETRY_MAX = 5;
/** 退避阶梯（毫秒）：第 n 次重试等 `BACKOFF_MS[n]`；提供方 `Retry-After` 优先于它。 */
const REQUEST_RETRY_BACKOFF_MS = [2000, 5000, 10_000, 20_000, 30_000] as const;
/** 末级同时是封顶：改阶梯不会让两处各说一套。 */
const REQUEST_RETRY_BACKOFF_CAP = Math.max(...REQUEST_RETRY_BACKOFF_MS);
export const DEFAULT_REQUEST_RETRY_BACKOFF_MS: readonly number[] =
  Object.freeze(REQUEST_RETRY_BACKOFF_MS);
/** 本插件愿意代等的上限（= 阶梯封顶）：`Retry-After` 超过它就不等，请求按终态收束。 */
export const DEFAULT_REQUEST_RETRY_BACKOFF_CAP_MS: number = REQUEST_RETRY_BACKOFF_CAP;

/** 规则升级阈值：同一模式被确认这么多次后从经验升为候选规则。 */
export const DEFAULT_PROMOTE_THRESHOLD = 3;
/** 规则降级阈值：累计违规命中达到这个次数，且样本量与坏命中比例都达标时降级。 */
export const DEFAULT_DEMOTE_THRESHOLD = 3;
/** 降级所需的最小样本量：样本太少时比例不可信，宁可不降级。 */
export const DEFAULT_DEMOTE_MIN_SAMPLES = 5;
/** 降级比例阈值（0..1）：坏命中占比达到或超过它才降级（恰好等于阈值也降级）。 */
export const DEFAULT_DEMOTE_RATIO = 0.5;
/** 规则衰减天数：这么久没被命中就进入衰减。 */
export const DEFAULT_DECAY_DAYS = 30;
/** 恢复阈值：衰减中的规则被再次命中这么多次后恢复。 */
export const DEFAULT_REVIVE_THRESHOLD = 3;
/**
 * 规则卡总字节上限；`0` = 不设上限。超限时按状态淘汰卡片（已归档、已拒绝先走，armed 最后），
 * 事件流水不受该上限约束。注入路径的真实边界由 `DEFAULT_MAX_INJECTED_RULES` 与
 * `DEFAULT_MAX_STATEMENT_CHARS` 相乘决定（当前 50 × 4000 字符）。
 */
export const DEFAULT_MAX_LESSONS_BYTES = 0;
/** 规则正文的写入上限（字符）：armed 正文整段注入提示词，没有这条上限时一次写请求就能塞满。 */
export const DEFAULT_MAX_STATEMENT_CHARS = 4000;
/** 证据时间线的页大小：服务端只读这个数，客户端只带 cursor。 */
export const DEFAULT_EVIDENCE_PAGE_SIZE = 20;
/** 提炼（把经验折成规则）的单次超时上限：超时为 0 时提炼一帧都读不到。 */
export const DEFAULT_DIGEST_TIMEOUT_MS = 120_000;
/** 衰减定时器的间隔（毫秒）：零间隔会让它变成忙循环。 */
export const DEFAULT_DECAY_INTERVAL_MS = 24 * 60 * 60_000;
/** 每回合注入的规则条数上限：`0` 是**有语义的**（不设上限，与 maxLessonsBytes 同义）；
 *  非零时与单条正文上限相乘，就是一次注入的最大正文量。 */
export const DEFAULT_MAX_INJECTED_RULES = 50;
