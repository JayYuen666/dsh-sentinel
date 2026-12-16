// lib/guard/fix.ts —— 一条拒绝附带的「出路」的**形状**（零依赖叶子模块）。
//
// 为什么单列：渲染它的 `messages.ts` 会进客户端的类型程序，而产出它的 `danger-rules.ts`
// 带 `node:os` / `node:path`。形状收在零导入的叶子上，两侧各自单向依赖，谁也不会把
// node 内建拖进浏览器侧。

/**
 * 出路的**类别**：决定 `lib/guard/messages.ts` 用哪句模板渲染它。
 *
 * - `bypassFlag`：命令里那几个**词**本身就是判据（git 的 `--no-verify` / 短簇里的 `n`）。
 * - `disasterTarget`：那几个**目标**触发判据（`~`、`/`、`/etc`…）。
 */
export type FixRole = "bypassFlag" | "disasterTarget";

/** 一条拒绝的出路。`offending` 非空是**产出方契约**：各产出点在组装前都判过长度，
 *  类型本身允许空数组，新增产出点时由它负责。 */
export interface Fix {
  role: FixRole;
  /** 点名的用词，按首次出现序、去重。 */
  offending: readonly string[];
}
