// lib/core/evidence-wiring.ts —— 取证链的**宿主侧装配**：把"读设置运行时值 / 实时获取文案 / 会话
// cwd / 记录读取接口 / 检索工具在位"这几样凑成 `evidenceFor` 要的入参，并按写入风险定档。
//
// 为什么单独一层：`lib/guard/evidence.ts` 是纯结算（不读设置、不取文案，两者都从入参来），
// 而这一层恰恰相反——它只做取值与装箱，不做任何判定。事实门（写闸）与预检（读后 A 面）
// 走的是同一条认定链，所以两处必须吃**同一份**箱：各自实时获取一次 settings 会让同一个调用在
// 两处看到不同档位，那是本包最不该有的那种漂。
//
// 与 `host-faces.ts` 的分工：那一层管"宿主服务长什么形状"（检索工具探针、语言缓存、realpath），
// 这一层管"判据要的四个值从哪儿取"。两者都不认识 `ctx.tools` 的 guard 入口。

import type { SentinelSettings } from "../settings-schema.ts";
import { evidenceFor } from "../guard/evidence.ts";
import type { EvidenceGating, LedgerReader, SessionLogFace } from "../guard/evidence.ts";
import type { FactEvidenceInput } from "../guard/facts.ts";
import type { ToolPresent } from "../guard/guard.ts";
import type { DangerGuardMessages } from "../guard/messages.ts";
import { refSearchPolicyForHost } from "../guard/ref-search-policy.ts";
import type { RefSearchPolicy } from "../guard/ref-search-policy.ts";
import { riskFactsOf, tierOf } from "../guard/write-targets.ts";
import type { FactTier } from "../guard/write-targets.ts";
import { DEFAULT_REF_SEARCH_STRICT_TOOLS, DEFAULT_REF_SEARCH_TOOLS } from "./defaults.ts";

/** 一次认定要读的宿主事实。收成一个是因为 `factEvidenceOf` 已经吃两位（读数 + 查询），
 *  再摊开就会撞 `max-params=5`。`cfg` 由预检与隔离词表消费，不是每个目标都读。 */
export interface EvidenceReadings {
  readonly cfg: SentinelSettings;
  readonly messages: DangerGuardMessages;
  /** 会话**当前**工作目录（与 guard 同一个值，见 `effectiveCwdOf`）。 */
  readonly cwd: string | undefined;
  /** 记录读取接口；注册表缺席时为 `undefined` ⇒ 结算退回全量扫描。 */
  readonly ledger: LedgerReader | undefined;
  /** 检索工具名在位探测（指令点名与引用取证映射共用）。 */
  readonly present: ToolPresent;
  /** 当前目录或其祖先是否存在 zvec-grep 生成的索引（`.zvec-grep/manifest.json`）。 */
  readonly zvecIndexed: boolean;
}

/** 一次认定链的查询面：哪次调用、改哪个目标、在哪个会话里。 */
export interface FactEvidenceQuery {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly target: string;
  readonly session: SessionLogFace | undefined;
  /** `apply_patch` 的每个目标按操作类型给（Add/Move 目的可创建）；其余工具留给 `riskFactsOf` 实时计算。 */
  readonly creatableOverride?: boolean;
  /** 只有预检的读后 A 面用：此刻还没有写参数，无从按写入风险定档，只能按"要 refs 的最低必要档"
   *  （mid）问一次。按 high 问会顺带要层证据（那不是 A 面的职责），按 low 问则根本没有 refs 这项。 */
  readonly tierOverride?: FactTier;
  /** 同一次调用里判多个目标时复用同一份映射：`present` 探测与名单构建不必按目标重来。 */
  readonly refPolicy?: RefSearchPolicy;
}

/** 追加的测试层目录名：**没有**设置入口（层名词表是唯一来源）。
 *  收成一处不是省事：写闸算缺项与 A 面走同一条认定链，两边各写一遍 `[]` 时，
 *  任何一侧改了读法都会让同一个调用看到不同的层集合，判定随之分叉。
 * @returns 追加层目录名（当前恒为空，保留调用形状） */
export function extraTestDirsOf(): string[] {
  return [];
}

/**
 * 引用取证的工具名 → 判据映射。
 *
 * 名单依一次收窄：内置全表 → 剥掉宿主上不存在的（stock 两位免探）。`zg_search` 只要宿主已注册
 * 就入列（"有 zvec-grep 就提示使用"），当前目录的 zg 索引状态一并带进判据，供指令区分布局。
 * 名单不再进设置接口：它属于判据本体，用户改它等于改「什么算引用证据」，那不是设置卡该提供的能力。
 * 判据按名字查 Map，不按顺序取第一个，所以名单顺序无意义。
 * @param present 检索工具在位探测
 * @param zvecIndexed 当前目录或其祖先是否存在 zg 索引
 * @returns 判据映射与索引状态
 */
export function refPolicyOf(present: ToolPresent, zvecIndexed: boolean): RefSearchPolicy {
  return refSearchPolicyForHost(
    DEFAULT_REF_SEARCH_TOOLS,
    DEFAULT_REF_SEARCH_STRICT_TOOLS,
    present,
    zvecIndexed,
  );
}

/**
 * 按写入风险定档，再按档要求实时计算缺项清单。
 *
 * 档位与缺项由**同一条**认定链给出：先由 `riskFactsOf` 从参数提取风险事实，`tierOf` 定档
 * （缺信息一律升档），再交给 `evidenceFor` 结算会话日志。三处都说"缺信息就严"，所以调用点
 * 不必再补任何后备——补了反而是第二条判据。
 * @param readings 五样宿主事实
 * @param query 哪次调用、改哪个目标
 * @returns 档位与证据输入（拒绝文案由调用点按当次语言现渲染）
 */
export function factEvidenceOf(
  readings: EvidenceReadings,
  query: FactEvidenceQuery,
): { tier: FactTier; input: FactEvidenceInput } {
  const facts = riskFactsOf(query.name, query.args, query.target, query.creatableOverride);
  const tier = query.tierOverride ?? tierOf(facts);
  const gating: EvidenceGating = {
    tier,
    extraTestDirs: extraTestDirsOf(),
    cwd: readings.cwd,
    refPolicy: query.refPolicy ?? refPolicyOf(readings.present, readings.zvecIndexed),
    messages: readings.messages,
    ledger: readings.ledger,
  };
  const input = evidenceFor(query.session, query.target, facts.creatable, gating);
  return { tier, input };
}
