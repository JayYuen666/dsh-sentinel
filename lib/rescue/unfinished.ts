// lib/rescue/unfinished.ts —— 待办清单一共有多少条没做完（两个来源，同一套计数语义）。
//
// 两个来源都**不是**本插件的数据，读法与在位条件由宿主决定：
//   - `timeline`：可选 bundle（默认 web profile 里通常缺席）。读的是投影状态里的
//     `view.trees[].tasks[]`（`view` 才是对外视图，`state.view.error` 非空即视为读不到）。
//     状态枚举是 `pending | active | paused | blocked | done | retired`，**没有 open**；未闭合的是前四种。
//   - `todos`：会话投影里那张清单（`sessionProjections.getProjections(session, ['todos']).values.todos`），
//     状态是 `pending | in_progress | completed`，未闭合的是前两种。
// 两者都缺时按「无清单」返回，绝不把「读不到」当成「做完了」。

import { arrayOf, fieldOf, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { OPEN_TODO_STATUSES } from "./event-fields.ts";

/** 清单来源。`none` = 两个来源都读不到，调用方不得据此判断任务已完成。 */
export type UnfinishedSource = "timeline" | "todos" | "none";

/** 计数结果。`items` 只带能读到的条目文字（用于注入时逐条点名）。 */
export interface UnfinishedSummary {
  readonly source: UnfinishedSource;
  readonly count: number;
  readonly items: readonly string[];
}

/** timeline 里算「没做完」的状态（`done` 与 `retired` 不算）。 */
const OPEN_TIMELINE_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "active",
  "paused",
  "blocked",
]);

/** 逐条累加器：两个分支共用，避免同一段遍历写两遍。 */
interface Tally {
  count: number;
  items: string[];
}

/** 逐条取文字：timeline 任务用 `title`，官方 todos 的 `TodoItem` 用 `content`。 */
function itemTextOf(entry: unknown): string | undefined {
  const title = fieldOf(entry, "title");
  if (typeof title === "string" && title.length > 0) {
    return title;
  }
  const content = fieldOf(entry, "content");
  return typeof content === "string" && content.length > 0 ? content : undefined;
}

/** 从一组条目里数未闭合项；`open` 判据与条目文字读取都逐项守卫。 */
function tallyOf(entries: readonly unknown[], isOpen: (status: string) => boolean): Tally {
  const tally: Tally = { count: 0, items: [] };
  for (const entry of entries) {
    const status = fieldOf(entry, "status");
    if (typeof status === "string" && isOpen(status)) {
      tally.count += 1;
      const text = itemTextOf(entry);
      if (text !== undefined) {
        tally.items.push(text);
      }
    }
  }
  return tally;
}

/** timeline 视图里的全部任务：`view.trees[].tasks[]` 拍平。树或任务不是数组时跳过那一层。 */
function timelineTasksOf(view: unknown): readonly unknown[] {
  const tasks: unknown[] = [];
  for (const tree of arrayOf(fieldOf(view, "trees"))) {
    for (const task of arrayOf(fieldOf(tree, "tasks"))) {
      tasks.push(task);
    }
  }
  return tasks;
}

/** timeline 分支：读不到视图（`undefined` / 未注册 / `view.error` 非空）时交回 `undefined`，
 *  让调用方回落到 todos——**不要**在这里把「读不到」当成「零条未闭合」。 */
function timelineTally(state: unknown): Tally | undefined {
  const view = fieldOf(state, "view");
  const error = fieldOf(view, "error");
  const usable = isRecord(view) && (error === undefined || error === null || error === "");
  return usable
    ? tallyOf(timelineTasksOf(view), (status) => OPEN_TIMELINE_STATUSES.has(status))
    : undefined;
}

/** todos 分支：非数组一律 `undefined`（同「读不到」）。 */
function todosTally(todos: unknown): Tally | undefined {
  return Array.isArray(todos)
    ? tallyOf(todos, (status) => OPEN_TODO_STATUSES.has(status))
    : undefined;
}

/** 待办清单读取接口：两个来源各自是**实时获取**的函数（投影晚于本条目注册时，下一回合自然看得见）。 */
export interface UnfinishedSources {
  readonly getTimeline: () => unknown;
  readonly getTodos: () => unknown;
}

/** 两个来源按 timeline 优先、todos 回退的顺序读一次。
 *  timeline 在场但**清单为空**（零条未闭合）是有效答案，不回落到 todos：
 *  两处是同一份工作的两种视图，谁在场谁说了算。 */
function readOrAbsent(read: () => unknown): unknown {
  let result: unknown;
  try {
    result = read();
  } catch {
    // gates-allow: [silent-catch] 宿主投影读取失败与「没有这份投影」同义，调用方按读不到降级。
    result = undefined;
  }
  return result;
}

export function unfinishedOf(sources: UnfinishedSources): UnfinishedSummary {
  const fromTimeline = timelineTally(readOrAbsent(sources.getTimeline));
  const fromTodos =
    fromTimeline === undefined ? todosTally(readOrAbsent(sources.getTodos)) : undefined;
  const tally = fromTimeline ?? fromTodos;
  if (tally === undefined) {
    return { source: "none", count: 0, items: [] };
  }
  return {
    source: fromTimeline === undefined ? "todos" : "timeline",
    count: tally.count,
    items: tally.items,
  };
}
