// lib/guard/gaps.ts —— 把缺项翻成**可照做的行动指令**（`need × why` 全表）。
//
// 为什么与状态机分开：那一半决定"还缺哪几项"，这一半决定"那几项分别该做什么"，两半的读者
// 并不相同——host 只记录结构、渲染在调用点现做。

import { ZVEC_GREP_SEARCH_TOOL } from "../core/defaults.ts";
import { fillTemplate } from "./messages.ts";
import type { DangerGuardMessages, MessageSlots } from "./messages.ts";
import { DEFAULT_REF_SEARCH_POLICY, toolsByCriterion } from "./ref-search-policy.ts";
import type { RefSearchPolicy } from "./ref-search-policy.ts";
import type { FactDenial, FactGap, FactGapContext, FactNeed, NeedWhy } from "./facts.ts";

/** 严格规则工具里 `zg_search` 受 zg 索引状态影响；判据带索引状态时追加对应引导。 */
const strictIndexNote = (
  policy: RefSearchPolicy,
  strictTools: readonly string[],
  messages: DangerGuardMessages,
): string => {
  if (!strictTools.includes(ZVEC_GREP_SEARCH_TOOL) || policy.zvecIndexed === undefined) {
    return "";
  }
  return policy.zvecIndexed ? messages.probeStrictIndexed : messages.probeStrictNoIndex;
};

/** 每种规则一句"用什么工具、起点参数叫什么、签名放什么"——与实际记录判据同形。 */
const probeClauses = (
  policy: RefSearchPolicy,
  name: string,
  root: string,
  messages: DangerGuardMessages,
): string[] => {
  const names = toolsByCriterion(policy);
  const clauses: string[] = [];
  if (names["pattern"].length > 0) {
    clauses.push(
      fillTemplate(messages.probePattern, {
        tools: names["pattern"].join(messages.listSeparator),
        root,
        name,
      }),
    );
  }
  if (names["strict-relative"].length > 0) {
    const strictClause = fillTemplate(messages.probeStrict, {
      tools: names["strict-relative"].join(messages.listSeparator),
      root,
      name,
    });
    clauses.push(`${strictClause}${strictIndexNote(policy, names["strict-relative"], messages)}`);
  }
  return clauses;
};

/** 计入取证的工具名清单（narrow 指令点名"该改哪一个工具的检索起点"）。
 *  空名单不是"没说"，而是"谁都不认"——必须讲明原因，否则模型会照着不存在的工具反复试。 */
const countedToolNames = (policy: RefSearchPolicy, messages: DangerGuardMessages): string =>
  policy.criteria.size === 0
    ? messages.countedToolsEmpty
    : [...policy.criteria.keys()].join(messages.listSeparator);

/** 引用探查行动指令：满足任一规则即计入（与 host 的引用取证判据一一对应）。 */
const refsNeverLine = (
  policy: RefSearchPolicy,
  name: string,
  root: string,
  messages: DangerGuardMessages,
): string => {
  const clauses = probeClauses(policy, name, root, messages);
  return clauses.length === 0
    ? fillTemplate(messages.gapRefsToolsEmpty, { name })
    : fillTemplate(messages.gapRefsNever, { clauses: clauses.join(messages.clauseSeparator) });
};

/** 全部 `need × why` 的行动指令文案表（惰性：只插值真正被取用的那一格）。
 *  **查表而不是 switch + default 回退**：新增 `NeedWhy` 字面量会在编译期要求补齐
 *  每一格；回退分支则是"永远不可达的运行时保险"——既测不到（覆盖率负债），
 *  又会在真正漏写时静默给出一条不相关的指令。
 *  每格是**工厂**而不是成品：`renderDenyMessage` 对每个缺项调一次 `gapLine`，
 *  成品表会让每次调用都插值 4×3 全部条目，实际只用到一格。 */
const gapLines = (
  name: string,
  root: string,
  hint: string,
  policy: RefSearchPolicy,
  messages: DangerGuardMessages,
): Record<FactNeed, Record<NeedWhy, () => string>> => {
  const slots: MessageSlots = { name, root, hint };
  return {
    refs: {
      never: () => `${refsNeverLine(policy, name, root, messages)}${hint}`,
      narrow: () =>
        fillTemplate(messages.gapRefsNarrow, {
          ...slots,
          tools: countedToolNames(policy, messages),
        }),
      failed: () => fillTemplate(messages.gapRefsFailed, slots),
    },
    test: {
      never: () => fillTemplate(messages.gapTestBase, slots),
      failed: () => fillTemplate(messages.gapTestBase, slots),
      narrow: () => fillTemplate(messages.gapTestNarrow, slots),
    },
    e2e: {
      never: () => fillTemplate(messages.gapE2e, slots),
      failed: () => fillTemplate(messages.gapE2e, slots),
      narrow: () => fillTemplate(messages.gapE2e, slots),
    },
    docs: {
      never: () => fillTemplate(messages.gapDocs, slots),
      failed: () => fillTemplate(messages.gapDocs, slots),
      narrow: () => fillTemplate(messages.gapDocs, slots),
    },
  };
};

/** 按 `need` + `why` 定制行动指令——只有"照做即可通过"的句子才有价值。
 *  渲染口由 `renderDenyMessage` 逐条调用；测试另枚举 FactNeed×NeedWhy 全组合，断言每条都
 *  产出具操作性的文案，堵住"分支可达但永不产出（falsy/garbage）"的盲区。
 *  @param gap      缺项（含成因与 host 注入的具体补充）。
 *  @param ctx      host 实时计算的渲染上下文；缺省按"目标文件/项目根"占位。
 *  @param messages 当前语言的文案表（宿主在调用点取）。 */
export function gapLine(
  gap: FactGap,
  ctx: FactGapContext | undefined,
  messages: DangerGuardMessages,
): string {
  const hint = gap.hint?.trim() ?? "";
  return gapLines(
    ctx?.targetName ?? messages.defaultTargetName,
    ctx?.searchPath ?? messages.defaultSearchPath,
    hint.length === 0 ? "" : fillTemplate(messages.hintWrap, { hint }),
    ctx?.searchPolicy ?? DEFAULT_REF_SEARCH_POLICY,
    messages,
  )[gap.need][gap.why]();
}

/** 内部 need 键 → 文案表里的可读名字段。`satisfies` 让新增 FactNeed 在编译期必须补表。 */
const NEED_LABEL_KEYS = {
  refs: "needLabelRefs",
  test: "needLabelTest",
  e2e: "needLabelE2e",
  docs: "needLabelDocs",
} as const satisfies Record<FactNeed, keyof DangerGuardMessages>;

const needLabelOf = (messages: DangerGuardMessages, need: FactNeed): string =>
  messages[NEED_LABEL_KEYS[need]];

/** 渲染拒绝消息：正文只列仍缺项且按成因定制，尾巴是要模型同步声明的那部分
 *  （机器核动作，结论仍归文字·双轨）。
 *
 *  没有"第 N 次"的头部：本包不计数（文件级未读强制已交给官方那一行，收敛计数只服务
 *  那条 deny）。同一份缺项清单反复渲染时，文案逐字相同——这正是想要的：
 *  它描述的是**当前缺什么**，不是"你已经试了几回"。 */
export function renderDenyMessage(denial: FactDenial, messages: DangerGuardMessages): string {
  const { gaps, done, newFile, ctx } = denial;
  const head = newFile ? messages.headNewFile : messages.headFirst;
  const lines = gaps.map((gap) => `· ${gapLine(gap, ctx, messages)}`);
  if (done.length > 0) {
    const labels = done.map((need) => needLabelOf(messages, need)).join(messages.listSeparator);
    lines.push(fillTemplate(messages.confirmedLine, { done: labels }));
  }
  return [head, ...lines, messages.declareTail].join("\n");
}
