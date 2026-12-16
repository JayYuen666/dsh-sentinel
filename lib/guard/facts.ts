// lib/guard/facts.ts —— 取证门的**结构面**：缺项是什么、证据长什么样、什么时候不可判定。
//
// 这一层只有类型与纯装配，没有状态机、没有配额、没有计数器。为什么：官方
// `fs-observation-policy` 行承担了「未读先改」这一支的拦截，本包不需要
// 一个记住"这是第几次拒绝"的对象——拒绝计数、配额与放行记录都只服务那一条 deny，
// 而那条 deny 不在本包的判定面里，留着就是死码。

import type { RefSearchPolicy } from "./ref-search-policy.ts";

/**
 * 未满足的取证项。host 按档位与层探测结果决定该文件"应当有哪些项"。
 * 没有 `read`：未读先改的拦截与版本新鲜度都归官方 `fs-observation-policy`，本包不再
 * 记读、也不再报这一项——两个判定面各说一套只会让同一条缺失被判两遍。
 */
export type FactNeed =
  // 项目级引用探查（谁 import/引用它）
  | "refs"
  // test 层触达探查（该层存在时要求）
  | "test"
  // e2e/集成层触达探查（该层存在时要求）
  | "e2e"
  // 文档层触达探查（该层存在时要求）
  | "docs";

/** 逐层探查项：被引用的发送水位规则不适用于层触达，单列出来。 */
export type LayerNeed = Exclude<FactNeed, "refs">;

/** 为什么缺——决定该给什么指令（核心：不同成因不同提示）。 */
export type NeedWhy =
  // 完全没做过
  | "never"
  // 做过但调用失败（路径不存在/无权限）
  | "failed"
  // 检索做过但作用域不对（搜文件自身/兄弟目录），看不到引用面
  | "narrow";

/** 一个缺项及其成因。 */
export interface FactGap {
  need: FactNeed;
  why: NeedWhy;
  /** 可选补充（host 注入具体细节，如"你上次 grep 的 path 是 lib/"）。 */
  hint?: string;
}

/** 消息渲染上下文（host 实时计算，让提示能落到具体路径而不是空泛模板）。 */
export interface FactGapContext {
  /** 目标文件名（含扩展名），如 `facts.ts`。 */
  targetName: string;
  /** 建议探查起点（项目根 / 最近祖先目录），如 `/w/proj`。 */
  searchPath: string;
  /**
   * 当次生效的检索取证判据（host 从设置运行时值实时计算）。refs 指令里的**工具名与参数名**
   * 都从这里派生：缺省回落内置默认名单。指令与实际认的工具不一致时，门禁的拒绝理由与
   * 模型能走的路就是两张皮——本字段正是为消除这层脱节而存在。
   */
  searchPolicy?: RefSearchPolicy;
}

/** 证据输入（host 实时计算）：本层不读事件、不碰 fs。 */
export interface FactEvidenceInput {
  /** 仍缺失的取证项（带成因）；空数组 = 取证齐备。 */
  gaps: readonly FactGap[];
  /** 已满足的项：写进消息，明示"做过的不再要求"（防重复劳动）。 */
  done?: readonly FactNeed[];
  /** 证据判定是否可行（false = 会话历史不可得 → 交互式确认）。 */
  determinate: boolean;
  /** 目标是否为新建（write/create 且 fs 不存在）。 */
  newFile?: boolean;
  /** 渲染提示用的具体上下文。 */
  ctx?: FactGapContext;
}

/** 预检 A 面的发送水位：refs 的**发送位次**（-1 = 从未发送）。
 *  A 面把引用面随读取结果交给模型；read 不再由预检代记——写类调用必须自己 read。 */
export interface DeliveryWatermark {
  readonly refsSeq: number;
}

/** 没有发送时的缺省水位：refs 为 -1——与"从未发送"在比较与短路下同形（比较永远不成立）。
 *  运行时也冻结：它被多个模块当共享常量传递，冻结让"谁把它改了一格"当场暴露。 */
export const NO_DELIVERY: DeliveryWatermark = Object.freeze({
  refsSeq: -1,
});

/** 无法判定证据时的退化输入。**read 不在这里**：先读后改策略归官方 `fs-observation-policy`，
 *  本包在历史不可得时再要求一次 read 只会得到"补完也被拒"——那条 deny 已经不归本包了。
 *  剩下唯一可能要的是 refs，而它可以由 A 面的发送水位豁免——那是插件自己的记录，
 *  不依赖会话日志。不剔除它就会出现"预检补完 → 仍按不可判定缺项拒 → 再补 → 再拒"的死循环。
 *  `done` 那格照本模块的规则带上，让拒绝文案能说清"已经给过的不再要求"。
 *  两格都空时返回空 gaps：调用方（`decideFactGate`）因此直接放行，而不是造一条无项可补的拒。 */
export function undeterminable(delivered: DeliveryWatermark): FactEvidenceInput {
  const gaps: FactGap[] = [];
  const done: FactNeed[] = [];
  if (delivered.refsSeq >= 0) {
    done.push("refs");
  } else {
    gaps.push({ need: "refs", why: "never" });
  }
  return { gaps, done, determinate: false };
}

/** 明确放行的文件类型：**文档格式**扩展名（md/markdown/rst/adoc）。
 *  `.txt` 不在其中：它是通用文本容器，`CMakeLists.txt` / `requirements.txt` 是构建与
 *  依赖逻辑，不是"无执行影响"的文档。`.md` 也可能被文档构建系统消费，所以这条豁免
 *  只表示"按后缀免取证"，不承诺目标没有执行影响。
 *  test/ 目录**不跳过**：若按目录跳过，模型可把改动挂到 test/ 下躲过取证——
 *  这条旁路必须堵死，测试文件编辑同样过门。
 *  不对称是故意的：改文档零摩擦，但改代码要探文档层。
 *  **导出**是给 host 侧 A 面用的（预检要在 attach 之前就决定"这次的读取面根本不判"）：
 *  两处各写一份正则迟早会漂——漂了就是"门禁不判、A 面却代跑了一次扫描"。 */
export const SKIP_EXT_RE = /\.(?:md|markdown|rst|adoc)$/iu;

/** 一次拒绝的全部渲染输入（host 算完证据后交给 `lib/guard/gaps.ts` 渲染）。 */
export interface FactDenial {
  /** 仍缺失的取证项（带成因）。 */
  gaps: readonly FactGap[];
  /** 已满足的项：写进消息，明示"做过的不再要求"（防重复劳动）。 */
  done: readonly FactNeed[];
  /** 目标是否新建（新建文件的头部文案不同：没有既有内容可读，但引用面仍要探）。 */
  newFile: boolean;
  /** host 实时计算的具体上下文（目标名/起点/生效检索名单）。 */
  ctx?: FactGapContext;
}
