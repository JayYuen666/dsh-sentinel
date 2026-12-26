// 本包的两处模型可见文案。
//   1. 常驻 systemPrompt 段（静态、与项目无关）；
//   2. 每个回合开头注入的 armed 规则摘要（规则正文完整注入，不设 token 上限；条数上限见 maxInjectedRules）。
//
// 文案的语言由调用点注入（入参 messages）：本文件是纯函数，不读设置、不知道当前语言。
// 规则卡的 statement 因此原样透传——那是用户数据，绝不随界面语言改写。
// 不可信正文一律经 fenceUntrusted 定界：经验正文来自工具错误原文/模型输出/人工备注，
// 裸拼进编号列表或 Markdown 分节里就能伪造条目。
import type { ContextFormed } from "@deepseek-ai/dsh-llm";
import type { RuleCard } from "./lesson-schema.ts";
import { fill } from "./messages.ts";
import type { SentinelLessonMessages } from "./messages.ts";

/** 常驻 systemPrompt 段的名字与位次。 */
export const SECTION_NAME = "sentinel-lessons";
export const SECTION_ORDER = 1560;

/** 本包注入消息的 source.kind：注入与读回共用同一份，不另写第二个字面量。 */
export const LESSON_SOURCE_KIND = "plugin:dsh-sentinel";

/** 注入消息的 source 载荷：`form` 是本包自有的上下文语义位。 */
type LessonMessageSource = {
  readonly kind: typeof LESSON_SOURCE_KIND;
} & ContextFormed;

/** 把本包的 producer kind 声明进官方 MessageSourceMap，注入载荷才收得下。 */
declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "plugin:dsh-sentinel": LessonMessageSource;
  }
}

/** 常驻段正文（取自消息表；关闭时段文本由调用点返空串）。 */
export function renderSectionText(messages: SentinelLessonMessages): string {
  return messages.sectionText;
}

/** 不可信正文的引用标记：每行行前置一个帧本身永不使用的字符。
 *
 *  定界的可证性就来自这一点——帧的结构符（抬头、编号行、分节、背景条目）都在行首，
 *  而经本函数处理的正文行一律以引用标记开头。 */
const QUOTE_MARK = "│ ";

/** 行终止符：多数渲染器把孤立 CR、LS、PS 也当换行，只按 \n 切行会让它们之间的内容
 *  拿不到引用标记，定界在那里断掉。 */
const LINE_TERMINATOR = /\r\n|[\n\r\u2028\u2029\u0085\v\f]/u;

/** 行首结构符：编号、分隔线、标题、标签、列表与引用符。 */
const STRUCTURAL_LEAD =
  /^[│\s]*(?:\d{1,9}[.)、]|-{3,}|\*{3,}|_{3,}|={3,}|#{1,6}|\[[^\]]*\]|[-*+>](?=[ \t]))/u;

/** 把行首结构符整段包进全角方括号（只增不减，绝不截断正文）。 */
function defuseLead(line: string): string {
  return line.replace(STRUCTURAL_LEAD, (matched: string): string => `【${matched}】`);
}

/** 把不可信文本嵌入注入帧前的定界改写：逐行加引用标记并改写行首结构符，零截断。 */
export function fenceUntrusted(text: string): string {
  return text
    .split(LINE_TERMINATOR)
    .map((line) => `${QUOTE_MARK}${defuseLead(line)}`)
    .join("\n");
}

/** armed 规则的度量尾巴：复发/被遵守是测到过的证据，暴露只是在场；
 *  两者皆零时明说尚无证据，而不是伪造百分比。 */
function armedMetric(messages: SentinelLessonMessages, rule: RuleCard): string {
  if (rule.violation + rule.suppressed > 0) {
    return fill(messages.armedMetrics, {
      violation: rule.violation,
      suppressed: rule.suppressed,
      samples: rule.samples,
    });
  }
  if (rule.samples > 0) {
    return fill(messages.armedNoTrigger, { samples: rule.samples });
  }
  return "";
}

/** armedAt 的有效性归一：排序与日期渲染共用一套判据（缺值/非有限一律无效）。 */
function armedTimeOf(rule: RuleCard): number | undefined {
  let result: number | undefined;
  if (rule.armedAt !== undefined) {
    const time = new Date(rule.armedAt).getTime();
    if (Number.isFinite(time)) {
      result = time;
    }
  }
  return result;
}

/** 比较器：缺值与非法 armedAt 都视为最早并排在最前；两者都无效时保持入参顺序。 */
function compareArmedAt(left: RuleCard, right: RuleCard): number {
  const leftAt = armedTimeOf(left);
  const rightAt = armedTimeOf(right);
  if (leftAt === undefined && rightAt === undefined) {
    return 0;
  }
  if (leftAt === undefined) {
    return -1;
  }
  if (rightAt === undefined) {
    return 1;
  }
  return leftAt - rightAt;
}

/** 本项目当前生效的 armed 规则，按 armedAt 升序（缺值视为最早）。 */
export function armedRulesOf(rules: readonly RuleCard[], project: string): RuleCard[] {
  return rules
    .filter((rule) => rule.status === "armed" && rule.project === project)
    .toSorted(compareArmedAt);
}

/** 按 armedAt 升序排列后，本回合实际会注入的规则（`maxRules > 0` 取最新几条）。 */
export function shownArmedRules(armed: readonly RuleCard[], maxRules = 0): RuleCard[] {
  const ordered = armed.toSorted(compareArmedAt);
  return maxRules > 0 ? ordered.slice(-maxRules) : ordered;
}

/** 面向用户的日期按宿主本地时区显示，避免 UTC+ 时区把日期显示成前一天。 */
function localDayOf(time: number): string {
  const date = new Date(time);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** 已经筛过的 armed 规则摘要。入参顺序不作要求：这里自己按 armedAt 升序排，
 *  「最新 N 条」的语义才不依赖调用方是否先排过。 */
export function renderArmedDigest(
  armed: readonly RuleCard[],
  messages: SentinelLessonMessages,
  maxRules = 0,
): string {
  const ordered = armed.toSorted(compareArmedAt);
  const shown = shownArmedRules(ordered, maxRules);
  const lines: string[] = [messages.digestHeading];
  for (const [index, rule] of shown.entries()) {
    // 越界时间戳会让 toISOString 抛 RangeError：一张坏卡不该让全部注入失败。
    const armedTime = armedTimeOf(rule);
    const armedDay = armedTime === undefined ? "?" : localDayOf(armedTime);
    lines.push(
      fill(messages.digestRuleLine, {
        index: index + 1,
        statement: fenceUntrusted(rule.statement),
        day: armedDay,
        metrics: armedMetric(messages, rule),
      }),
    );
  }
  if (shown.length < ordered.length) {
    lines.push(fill(messages.digestOmitted, { total: ordered.length, shown: shown.length }));
  }
  return lines.join("\n");
}

/** 每个回合开头注入的 armed 规则摘要；无 armed 规则返回 null（零噪音，不注入空块）。
 *
 *  maxRules > 0 时只注入最新的那几条（0 = 不设上限）：armed 只能由人工升级，
 *  没有任何自动收敛路径，全量全文注入等于让历史决定单调地吃上下文。 */
export function renderRulesDigest(
  rules: readonly RuleCard[],
  project: string,
  messages: SentinelLessonMessages,
  maxRules = 0,
): string | null {
  const armed = armedRulesOf(rules, project);
  if (armed.length === 0) {
    return null;
  }
  return renderArmedDigest(armed, messages, maxRules);
}
