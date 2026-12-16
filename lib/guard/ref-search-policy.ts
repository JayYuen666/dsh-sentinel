// lib/guard/ref-search-policy.ts —— 引用取证的**判据规则**：哪些检索工具算取证、各自按哪些参数判。
//
// 为什么单列：这一族回答的是"怎样算探过引用面"，与状态机决定"还缺哪几项"无关。生产侧的两个
// 消费者是 `lib/core/evidence-wiring.ts` 的 `refPolicyOf`（每场判定现装配）与 `lib/guard/gaps.ts`
// 的缺省回退；`lib/settings-schema.ts` 的默认底座与客户端卡的回退显示只取默认名单的取值。默认名单的**取值**留在
// `lib/core/defaults.ts`（那里是所有数值/名单默认值的唯一来源），这里只放把它们装配成判据的逻辑。
// 宿主 stock 工具（grep/glob）始终在列；`zg_search` 只要宿主已注册就在列，索引状态只影响引导文案。

import {
  DEFAULT_REF_SEARCH_STRICT_TOOLS,
  DEFAULT_REF_SEARCH_TOOLS,
  STOCK_REF_SEARCH_TOOLS,
} from "../core/defaults.ts";

/**
 * 检索取证的判据种类（按工具名配置）。修复前这两套规则是 host 里
 * `call.name === "zg_search"` 与其余分支的硬编码，等于把门禁凭证只发给"本机另一插件注册的
 * 那个工具名"——第三方检索工具（rg_search / semgrep_scan…）无论怎么搜都不被计入，拒绝理由
 * 与模型能走的路彻底脱节。规则本身一字未改，改的是"谁来选"：
 *  - `"pattern"`：签名取 `pattern` / `include`，作用域取 `path` / `file_path`（原生 grep/glob 形态）。
 *  - `"strict-relative"`：签名取 `query` / `queries` / `fts` / `vector`，作用域取 `root`，且签名
 *    可凭**目标相对路径**命中（语义检索的命中情况宽，只比 basename 会让 index.ts 到处顶包
 *    ——修复前 zg_search 那条严格判据）。
 */
export type RefSearchCriterion = "pattern" | "strict-relative";

/** 生效的检索取证判据：工具名 → 规则的映射。**记录与给模型的指令共用同一份**（唯一来源）。 */
export interface RefSearchPolicy {
  /** 计入取证的工具名 → 规则；名单之外的工具不给凭证。 */
  readonly criteria: ReadonlyMap<string, RefSearchCriterion>;
  /** 当前目录或其祖先是否存在 zvec-grep 索引；宿主未探测（自定义判据）时缺省。 */
  readonly zvecIndexed?: boolean | undefined;
}

/** 按判据分区的工具名，只从 `criteria` 派生（Map 键序 = 配置插入序）。 */
export function toolsByCriterion(policy: RefSearchPolicy): Record<RefSearchCriterion, string[]> {
  const out: Record<RefSearchCriterion, string[]> = { pattern: [], "strict-relative": [] };
  for (const [name, criterion] of policy.criteria) {
    out[criterion].push(name);
  }
  return out;
}

/**
 * 由两份名单构造判据映射。**只有 `tools` 里的名字计入取证**，严格名单只切换规则：
 * 把陌生名字只写进严格名单不会给它开任何凭证——否则"顺手配上一个还没装的插件名"就会
 * 静默扩大凭证面（本包是安全拦截插件，配置表只能收紧不能放宽）。
 *
 * 同一名字只记一次、空串与纯空白整条丢弃：设置层只校验 string，重复项与空串会原样进入
 * 渲染指令（"grep、grep"、空项），而 criteria 作为 Map 键本就去重——两侧不同步时，
 * 不同来源的指令会互相矛盾。名字先 `trim` 归一，`" grep "` 与 `"grep"` 不再算两个工具。
 */
export const refSearchPolicyOf = (
  tools: readonly string[],
  strict: readonly string[],
  zvecIndexed?: boolean,
): RefSearchPolicy => {
  const strictNames = new Set(strict.map((name) => name.trim()));
  const criteria = new Map<string, RefSearchCriterion>();
  for (const tool of tools) {
    const name = tool.trim();
    if (name.length > 0 && !criteria.has(name)) {
      criteria.set(name, strictNames.has(name) ? "strict-relative" : "pattern");
    }
  }
  const criteriaView: ReadonlyMap<string, RefSearchCriterion> & {
    readonly [Symbol.toStringTag]: string;
  } = {
    get size() {
      return criteria.size;
    },
    get: (key) => criteria.get(key),
    has: (key) => criteria.has(key),
    entries: () => criteria.entries(),
    keys: () => criteria.keys(),
    values: () => criteria.values(),
    forEach: (callbackfn, thisArg) => {
      for (const [key, value] of criteria) {
        callbackfn.call(thisArg, value, key, criteriaView);
      }
    },
    [Symbol.toStringTag]: "Map",
    [Symbol.iterator]: () => criteria[Symbol.iterator](),
  };
  return Object.freeze({ criteria: Object.freeze(criteriaView), zvecIndexed });
};

/** 内置默认判据：上下文未带策略时的默认值（文案宁可退回默认，也不能退成"谁都不认"）。
 *  只含宿主 stock 检索工具；zvec-grep 的 `zg_search` 只由宿主侧按注册探测现装配。 */
export const DEFAULT_REF_SEARCH_POLICY: RefSearchPolicy = refSearchPolicyOf(
  DEFAULT_REF_SEARCH_TOOLS.filter((name) => STOCK_REF_SEARCH_TOOLS.includes(name)),
  DEFAULT_REF_SEARCH_STRICT_TOOLS,
);

/**
 * 按宿主事实收窄检索判据：stock 工具始终计入；名单内其余工具只要宿主已注册（`present` 为真）
 * 就计入，并在判据上记录当前目录的 zg 索引状态，供指令区分布局已建索引与未建索引时的引导。
 * 指令渲染与取证记录共用这一份判据，条件不满足时既不提示也不计入。
 * @param tools 候选检索工具名
 * @param strict 走严格相对路径规则的工具名
 * @param present 工具名在位探测
 * @param zvecIndexed 当前目录或其祖先是否存在 zg 索引
 * @returns 生效判据
 */
export function refSearchPolicyForHost(
  tools: readonly string[],
  strict: readonly string[],
  present: (name: string) => boolean,
  zvecIndexed: boolean,
): RefSearchPolicy {
  return refSearchPolicyOf(
    tools.filter((name) => STOCK_REF_SEARCH_TOOLS.includes(name) || present(name)),
    strict,
    zvecIndexed,
  );
}
