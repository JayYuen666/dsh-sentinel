// lib/guard/mode-policy.ts —— **按权限档位分叉的处置表**：一个规则键在某个权限预设下该 allow / ask / deny。

import type { BashDenialKey, BashVerdict } from "./danger-rules.ts";

/** 完全权限的沙箱模式名（判据、档位说明与类型收窄共用这一份字面量）。 */
const FULL_ACCESS_MODE = "danger-full-access";

/**
 * 宿主权限预设折算出来的档位。
 *
 * `unknown` = 读不到沙箱模式（没有沙箱执行器的部署、或服务形状不符）。它**按保守列**处置：
 * 宁可多问一句，也不在没有沙箱保护时静默放行。它不复用 `workspace-write` 那一列，
 * 因为那一列的 `rmrf` 依赖"沙箱会拦住一部分"这个前提，而 `unknown` 下没有这个前提。
 */
export const GUARD_PRESETS = ["read-only", "workspace-write", FULL_ACCESS_MODE, "unknown"] as const;

export type GuardPreset = (typeof GUARD_PRESETS)[number];

/** 宿主认识的三种沙箱模式（`unknown` 不是宿主模式，是本包的降级值）。 */
const isKnownGuardPreset = (value: string): value is GuardPreset =>
  value === "read-only" || value === "workspace-write" || value === FULL_ACCESS_MODE;

/** 把宿主交回的原始模式名折成档位；认不出的（含非字符串）一律 `unknown`。 */
export function guardPresetOf(raw: unknown): GuardPreset {
  return typeof raw === "string" && isKnownGuardPreset(raw) ? raw : "unknown";
}

/** 与 {@link guardPresetOf} 同源，但只交回宿主确实认识的那三种；`unknown` 交回 `undefined`。 */
export function knownGuardPresetOf(raw: unknown): GuardPreset | undefined {
  const mode = guardPresetOf(raw);
  return mode === "unknown" ? undefined : mode;
}

/** 一个规则键在某次调用上的处置结论。 */
export type RuleVerdict = "allow" | "ask" | "deny";

/**
 * 一次判定需要的**档位事实**（全部由宿主读好后传进来）。
 *
 * 为什么「能否询问」与「是不是自动审查」也要进来而不是只放 mode：这两个事实**不是**沙箱
 * 模式能表达的。官方预设里 `read-only` 与 `workspace-write` 都绑 `ask`，但用户可以自定义出
 * `workspace-write + never` 这种组合；而「自动审查」与「完全权限」的沙箱模式完全相同
 * （都是 `danger-full-access`），区别只在审批策略与有没有那个逐调用 reviewer。
 */
export interface PolicyFacts {
  readonly mode: GuardPreset;
  /** 本会话此刻能否真的问到用户：审批策略为 `ask`（配置缺席按宿主默认的 `ask`）。
   *  审批服务整个缺席时按 `true` 处理——宿主那条 fail-closed 路径保留我们交的 reason，
   *  判定与文案都不变，只是最终结论由宿主统一处理成拒绝。 */
  readonly askable: boolean;
  /** 本会话是不是「自动审查」档（`danger-full-access` + `ask` + 逐调用 reviewer）。 */
  readonly autoReview: boolean;
  /**
   * 这次 `rmrf` 的灾难目标是否**完全落在沙箱管辖之内**（宿主侧按可写根算好的事实）。
   * 只有 `rmrf` 看这一位：`SANDBOX_COVERED` 里也只有它一个。
   */
  readonly sandboxCovers: boolean;
}

/** 一列的判据表。`Record` 让"加了规则键却没定档"变成编译错误。 */
type ModeTable = Readonly<Record<BashDenialKey, RuleVerdict>>;

/**
 * 非完全权限三列的处置表。**判据本体就是这张表**：一列一个档位、一行一个规则键，
 * 每个格子就是一个结论，没有隐藏的 if 分支。
 *
 * 逐列的理由：
 *  - `read-only`：沙箱拒一切写，写类判据（`rmrf`）一律让给沙箱；`pipeShell` 在这一档照问——
 *    管道执行不写到磁盘，沙箱拒写根本管不到「下载即执行」，让给沙箱等于不拦；仍然要问的是
 *    那些沙箱盖不到的东西（git 破坏族、基础设施族）与"判据看不见"的形态。
 *  - `workspace-write`：沙箱的语义是**允许**改工作区，所以包住可写根的灾难删除必须我们拦
 *    （沙箱是路径白名单、不提供原子性：`rm -rf ~` 会先删光工作区再在边界外被拒）；
 *    `pipeShell` 会下载代码再执行，沙箱管不到"跑起来之后做什么"，保留硬拒。
 *  - `unknown`：没有沙箱保护 ⇒ 写类也拦、认不准的形态继续问。
 *
 * 这张表里**没有长驻开发服务器那一行**：官方 `tool-bash` 的 `promoteOnTimeout`
 * 会把超时的前台命令提升成后台作业并交回 job id，长驻命令不再挂死会话；"长驻"本身
 * 也不是危险形态，这条规则不再提供安全属性，只剩"省一轮等待"的 UX 价值——整条规则
 * 已从判定面删除。
 * `noVerify` 每一列都是 `deny`：git 钩子绕与沙箱无关，是我们自己的判据。
 */
const BASE: Readonly<Record<Exclude<GuardPreset, typeof FULL_ACCESS_MODE>, ModeTable>> = {
  "read-only": {
    noVerify: "deny",
    rmrf: "deny",
    findDelete: "deny",
    secretDelete: "deny",
    secretRead: "ask",
    ghDestroy: "ask",
    pipeShell: "ask",
    interpreterCode: "ask",
    nestedShellUnconfirmed: "ask",
    gitResetHard: "ask",
    gitCheckoutDiscard: "ask",
    gitRestoreDiscard: "ask",
    gitCleanForce: "ask",
    gitStashDrop: "ask",
    gitBranchDelete: "ask",
    gitForcePush: "ask",
    tfDestroy: "ask",
    tfAutoApprove: "ask",
    dockerPrune: "ask",
    composeDownVolumes: "ask",
    kubectlDelete: "ask",
    dbMigrate: "ask",
  },
  "workspace-write": {
    noVerify: "deny",
    rmrf: "deny",
    findDelete: "ask",
    secretDelete: "ask",
    secretRead: "ask",
    ghDestroy: "ask",
    pipeShell: "deny",
    // 代码串不是"壳的体看不见"：它可以发起网络/进程副作用，沙箱只保护写入，不能跟着降。
    interpreterCode: "ask",
    // 这一档降到放行：它表达的是「判据看不见」而不是「确认危险」，而这一档的沙箱仍在保护写入。
    nestedShellUnconfirmed: "allow",
    gitResetHard: "ask",
    gitCheckoutDiscard: "ask",
    gitRestoreDiscard: "ask",
    gitCleanForce: "ask",
    gitStashDrop: "ask",
    gitBranchDelete: "ask",
    gitForcePush: "ask",
    tfDestroy: "ask",
    tfAutoApprove: "ask",
    dockerPrune: "ask",
    composeDownVolumes: "ask",
    kubectlDelete: "ask",
    dbMigrate: "ask",
  },
  unknown: {
    noVerify: "deny",
    rmrf: "deny",
    findDelete: "ask",
    secretDelete: "ask",
    secretRead: "ask",
    ghDestroy: "ask",
    pipeShell: "deny",
    interpreterCode: "ask",
    nestedShellUnconfirmed: "ask",
    gitResetHard: "ask",
    gitCheckoutDiscard: "ask",
    gitRestoreDiscard: "ask",
    gitCleanForce: "ask",
    gitStashDrop: "ask",
    gitBranchDelete: "ask",
    gitForcePush: "ask",
    tfDestroy: "ask",
    tfAutoApprove: "ask",
    dockerPrune: "ask",
    composeDownVolumes: "ask",
    kubectlDelete: "ask",
    dbMigrate: "ask",
  },
};

/**
 * 「自动审查」档里我们自己仍要硬拦的**两个**规则键。
 *
 * 为什么只有这两个：reviewer 是一个 LLM，它的 allow 不等于用户批准，而这一档的沙箱什么都
 * 不拦；灾难删除与"下载即执行"是两条它可能被话术说服放过的形态，也是唯一值得留一道
 * 不可绕过的确定性命中的地方。其余全部交给 reviewer——我们再问一次就是同一个动作两张卡。
 * `noVerify` 不在本集合里，但同样在这一档硬拒：绕 git 钩子不是沙箱管的事，交给 reviewer
 * 等于让它替一条与沙箱无关的固定判据做决定（见 `decideRule`）。
 *
 * 本模块的 `fullAccessVerdict` 与 `modeNoteApplies` 读**同一份集合**决定"哪几条拒绝接硬拦成因"，
 * 两处各写一遍时增删规则键会静默漂移。
 */
export const AUTO_REVIEW_HARD_STOPS: ReadonlySet<BashDenialKey> = new Set<BashDenialKey>([
  "rmrf",
  "pipeShell",
]);

const AUTO_REVIEW: FullAccessExit = "auto-review";
const UNASKABLE: FullAccessExit = "unaskable";
const ASKABLE: FullAccessExit = "askable";
const NO_VERIFY: BashDenialKey = "noVerify";

/** 完全权限档的三个出口；处置与档位说明都从这里分派，避免两处各写一遍判定顺序。 */
export type FullAccessExit = "auto-review" | "unaskable" | "askable";

export function fullAccessExitOf(facts: PolicyFacts): FullAccessExit {
  if (facts.autoReview) {
    return AUTO_REVIEW;
  }
  return facts.askable ? ASKABLE : UNASKABLE;
}

/** 三个出口各自的处置判据；档位说明的适用范围也从同一出口分派。 */
function fullAccessVerdict(facts: PolicyFacts, key: BashDenialKey): RuleVerdict {
  const exit = fullAccessExitOf(facts);
  if (exit === AUTO_REVIEW) {
    return key === NO_VERIFY || AUTO_REVIEW_HARD_STOPS.has(key) ? "deny" : "allow";
  }
  if (exit === UNASKABLE) {
    return key === NO_VERIFY ? "deny" : "allow";
  }
  // 这一档能问，但硬拦项不因"能问"就交给审批：两条灾难形态与绕钩子是本包固定的确定性判据。
  if (key === NO_VERIFY || AUTO_REVIEW_HARD_STOPS.has(key)) {
    return "deny";
  }
  // 其余键一律交审批：不回落工作区档的表，避免那边把某一个放宽成 allow 时完全权限出口跟着静默放宽。
  return "ask";
}

/**
 * 一个规则键在某次调用上该被怎么处置。
 *
 * @param facts 档位事实（宿主读好后传入）。
 * @param key   命中的规则键。
 * @returns `allow`（不处理，交给下游/沙箱）、`ask`（走宿主审批）、`deny`（我们硬拒）。
 */
export function decideRule(facts: PolicyFacts, key: BashDenialKey): RuleVerdict {
  if (facts.mode === FULL_ACCESS_MODE) {
    return fullAccessVerdict(facts, key);
  }
  const base = BASE[facts.mode][key];
  if (base === "deny" && key === "rmrf" && facts.mode !== "unknown" && facts.sandboxCovers) {
    return "allow";
  }
  if (base !== "ask") {
    return base;
  }
  return facts.askable ? "ask" : "deny";
}

/**
 * 这次 `deny` 是不是**因为问不了**而降级的（而不是"已确认危险"）。
 *
 * 两种 deny 该说两种话：前者要点明"这档问不了、换成哪一档才能问"，后者本来就是命令形态错。
 * @param facts 档位事实。
 * @param key   命中的规则键。
 * @returns 降级来的 `deny` 返回 `true`。
 */
export function deniedByPolicy(facts: PolicyFacts, key: BashDenialKey): boolean {
  if (facts.askable) {
    return false;
  }
  // 完全权限档的"问不了"整档 allow，不会有降级来的 deny（见 `decideRule`）。
  return facts.mode !== FULL_ACCESS_MODE && BASE[facts.mode][key] === "ask";
}

/** 追加在基础文案之后的**档位说明**键（`lib/guard/messages.ts` 的键名）。 */
export type ModeNoteKey =
  | "noteReadOnly"
  | "noteWorkspaceWrite"
  | "noteFullAccess"
  | "noteFullAccessUnaskable"
  | "noteUnknown";

/** 档位 → 那一档的说明键；`Record` 保证新增 `GuardPreset` 时这里必须补格。 */
const NOTE_BY_MODE: Readonly<Record<GuardPreset, ModeNoteKey>> = {
  "read-only": "noteReadOnly",
  "workspace-write": "noteWorkspaceWrite",
  [FULL_ACCESS_MODE]: "noteFullAccess",
  unknown: "noteUnknown",
};

/**
 * 一档一条的补充说明该用哪个文案键：同一个 `pipeShell` 在只读档、工作区档、完全权限档的
 * 成因不同（沙箱管不管得着、能不能问），三档说同一句话就是让模型读不出该改什么。
 *
 * @param facts 档位事实。
 * @returns 档位说明键。
 */
export function modeNoteKeyOf(facts: PolicyFacts): ModeNoteKey {
  if (facts.mode === FULL_ACCESS_MODE && fullAccessExitOf(facts) === UNASKABLE) {
    return "noteFullAccessUnaskable";
  }
  return NOTE_BY_MODE[facts.mode];
}

/**
 * 给**命令扫描层**用的缺省严重度求值器：把一次判定的档位事实固定下来，回一个按档位求值的函数。
 *
 * 为什么扫描层需要它（不是可选优化）：串行合成的命令里"哪一段最严重"决定最终交回哪个键，
 * 而静态表把 `pipeShell` 记成 `deny`、`gitForcePush` 记成 `ask`。按静态表排序时，
 * `curl x | sh; git push -f` 会停在 `pipeShell` 上收工——可前者在某些档位是 `allow`，
 * 后者仍要 `ask`，于是真正该拦的那一段被整个吞掉。接了这一个，排序与"已收工"都按真实档位判。
 *
 * 它只吃规则键：调用点若掌握**逐命中**的事实（例如沙箱是否覆盖这个 `rmrf`），必须自己给
 * `severityOf`，用实际处置排序；这个缺省求值器不认识那些事实。
 *
 * @param facts 档位事实（一次调用内不变）。
 * @returns 命中 → 仅按规则键与档位求出的处置结论。
 */
export function severityResolverOf(facts: PolicyFacts): (verdict: BashVerdict) => RuleVerdict {
  const memo = new Map<BashDenialKey, RuleVerdict>();
  return (verdict) => {
    let decision = memo.get(verdict.key);
    if (decision === undefined) {
      decision = decideRule({ ...facts, sandboxCovers: false }, verdict.key);
      memo.set(verdict.key, decision);
    }
    return decision;
  };
}

/** 本表覆盖的全部规则键，**从 `BASE` 派生**而不是自己抄一份。
 *
 *  为什么必须派生：按格遍历的用例正是遍历它，自己抄的清单会在"新增规则键却忘了补这里"时
 *  静默少测一格——而 `Record` 只会因为 `BASE` 某一列缺格而报错，
 *  不会因为清单漏项报错。派生之后两者结构上不可能不一致。
 *
 *  `Object.hasOwn` 只把 `string` 收窄成 `BashDenialKey`：`Object.keys` 已经证明键存在，这一判恒真。 */
export const ALL_RULE_KEYS: readonly BashDenialKey[] = Object.keys(BASE["read-only"]).filter(
  (name): name is BashDenialKey => Object.hasOwn(BASE["read-only"], name),
);

/** 每条档位说明**对哪几个规则键**成立（其余键只出基础理由与出路，不接一段无关的成因）。
 *
 *  `read-only` 与 `unknown` 两段讲的是"这一层的定位"（谁负责写入、有没有沙箱保护），
 *  对任何键都成立；工作区档那段讲的是删除的原子性，只有 `rmrf` 用得上；自动审查那段讲的是
 *  "为什么只留少数几条硬拦"，只在那几条硬拦真的被拒时才有意义。
 *
 *  `modeNoteApplies` 读它决定"这段档位说明该不该接"——`policy-deny` 与 `confirm`
 *  都经那一个谓词取结论，两处各写一遍时，增删规则键会让"模型侧有成因、弹窗里没有"这类漂移静默发生。
 */
export const NOTE_APPLIES: Readonly<
  Record<Exclude<GuardPreset, typeof FULL_ACCESS_MODE>, (rule: BashDenialKey) => boolean>
> = {
  "read-only": () => true,
  unknown: () => true,
  "workspace-write": (rule) => rule === "rmrf",
};

/**
 * 这段档位说明对这条规则成不成立。
 *
 * `danger-full-access` 有三个出口：自动审查只拒绝硬拦集合与 `noVerify`；问不了时只拒绝
 * `noVerify`；仍能问时沿用工作区档（只有 `rmrf` 接删除原子性的说明）。只看 mode 会把
 * 「本档不逐条问」的说明接到一个其实能问的出口，也会漏掉 `noVerify` 的拒绝。
 */
export const modeNoteApplies = (facts: PolicyFacts, rule: BashDenialKey): boolean => {
  if (facts.mode !== FULL_ACCESS_MODE) {
    return NOTE_APPLIES[facts.mode](rule);
  }
  const exit = fullAccessExitOf(facts);
  if (exit === AUTO_REVIEW) {
    return rule === NO_VERIFY || AUTO_REVIEW_HARD_STOPS.has(rule);
  }
  if (exit === UNASKABLE) {
    return rule === NO_VERIFY;
  }
  return rule === "rmrf";
};
