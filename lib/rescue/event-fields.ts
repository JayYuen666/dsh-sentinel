// lib/rescue/event-fields.ts —— 中断恢复侧读会话事件的共享判据。
//
// 会话日志的条目跨版本会缺字段（宿主升级、旧日志回放、替身宿主），所以这里只提供
// 「按键取值 + 形状守卫」这一层：任何读取都不假定类型声明里写了什么。
//
// 两个判别键逐个 `satisfies` 官方 `SessionEvent` 的键联合：宿主改名或这里手抄笔误都在
// 编译期红出来，而不是运行期表现为「该键永不命中」。`todo/write` 由
// `@deepseek-ai/dsh-tool-todo` 增补进那个联合，本包不依赖它（只读事件串、不需要它的类型），
// 因此按普通字符串收——代价是这一个键没有编译期看门人，判据落在 `openTodosOf` 的用例上。

import type { SessionEvent } from "@deepseek-ai/dsh-session";
import { fieldOf, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { stringIdOf } from "../guard/evidence.ts";

/** 回合开始事件。 */
export const TURN_START = "turn/start" satisfies SessionEvent["type"];
/** 回合终态事件：`data.reason.kind` 给出结束原因。 */
export const TURN_END = "turn/end" satisfies SessionEvent["type"];
/** 待办清单快照事件：整份清单、后写覆盖先写。 */
export const TODO_WRITE = "todo/write";
/** `todos` 会话投影的注册键：本包不是该投影的注册方，只能按这个键找宿主读。 */
export const TODOS_PROJECTION_KEY = "todos";
/** `turn/end` 的原因之一：输出撞上长度上限被截断。 */
export const MAX_TOKENS_REASON = "max-tokens";
/** `turn/end` 的原因之一：回合正常跑完。 */
export const COMPLETED_REASON = "completed";

/** 官方 `TodoItem.status` 的全集是 `pending | in_progress | completed`。这里按**白名单**
 *  收未闭合项：`status !== 'completed'` 那种写法会把任何别的串（宿主将来新增的
 *  `cancelled`、载荷里拼错的 `compelted`、甚至空串）都算成没做完，于是一次正常结束
 *  被读成「还有活没干」。未知状态不计入——未知不等于没完成。 */
export const OPEN_TODO_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress"]);

/** 会话 id：`session.id` 经本仓的宽松字符串化（数值 id 也认），读不到时空串。
 *  三个入口（失败、空闲、会话事件）与请求级阶梯都从这里取，避免同一载荷按路径给出两个 id。 */
export function sessionIdOf(session: unknown): string {
  return stringIdOf(isRecord(session) ? session["id"] : undefined);
}

/** 事件类型。非对象或缺 `type` 一律空串，调用方按「不是我要的那条」处理。 */
export function typeOf(ev: unknown): string {
  const type = fieldOf(ev, "type");
  return typeof type === "string" ? type : "";
}

/** 事件 `data` 里的整数字段。
 *  只收**安全整数**：`NaN` 与 `1.5` 都是 `typeof === 'number'`，放进游标或回合号
 *  只会让后续比较静默失真。 */
export function numIn(ev: unknown, key: string): number | undefined {
  const raw = fieldOf(fieldOf(ev, "data"), key);
  return typeof raw === "number" && Number.isSafeInteger(raw) ? raw : undefined;
}

/** 事件 `data.<group>.<key>` 的字符串字段（`reason.kind` / `source.kind` 一类）。 */
export function nestedStr(ev: unknown, group: string, key: string): string | undefined {
  const raw = fieldOf(fieldOf(fieldOf(ev, "data"), group), key);
  return typeof raw === "string" ? raw : undefined;
}

/** 事件 `data.<key>` 的字符串字段（`tool/call` 的 name 一类）。 */
export function directStr(ev: unknown, key: string): string | undefined {
  const raw = fieldOf(fieldOf(ev, "data"), key);
  return typeof raw === "string" ? raw : undefined;
}

/** 从 `todo/write` 载荷算未闭合条数。
 *  载荷不是数组时返回 `undefined`：那是「这份快照不可用」，与「快照里一条都没剩」
 *  是两件事，上层要能分辨。 */
export function openCountOf(todos: unknown): number | undefined {
  let applicable = false;
  let open = 0;
  if (Array.isArray(todos)) {
    applicable = true;
    for (const item of todos) {
      const status = fieldOf(item, "status");
      if (typeof status === "string" && OPEN_TODO_STATUSES.has(status)) {
        open += 1;
      }
    }
  }
  return applicable ? open : undefined;
}

/** 一条 `turn/end` 的两个读取位。`turn` 缺失时保持 `undefined`、不猜成 0：调用方拿它
 *  做「旧轮重放」比较，猜一个值会把水位推错。 */
export interface TurnEndRow {
  readonly turn: number | undefined;
  readonly reasonKind: string;
}

const ABSENT_EVENT: unknown = undefined;

/** 倒扫最后一条指定类型的事件；日志读不出来或没有该类型时返回 `undefined`。 */
function lastEventOf(events: readonly unknown[] | undefined, type: string): unknown {
  if (events !== undefined) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const ev = events[index];
      if (typeOf(ev) === type) {
        return ev;
      }
    }
  }
  return ABSENT_EVENT;
}

/** 倒扫最后一条 `turn/end`；日志读不出来或没有终态时返回 `undefined`。 */
export function lastTurnEndOf(events: readonly unknown[] | undefined): TurnEndRow | undefined {
  const last = lastEventOf(events, TURN_END);
  return last === undefined
    ? undefined
    : { turn: numIn(last, "turn"), reasonKind: nestedStr(last, "reason", "kind") ?? "" };
}

/** 某会话当前待办清单的未闭合条数：取**最后一条** `todo/write` 快照（整份清单语义）。
 *  `undefined` = 本会话从未写过清单**或**最后一份清单不可读（`todos` 不是数组）；调用方不得当作 0。 */
export function openTodosOf(events: readonly unknown[] | undefined): number | undefined {
  const last = lastEventOf(events, TODO_WRITE);
  return last === undefined ? undefined : openCountOf(fieldOf(fieldOf(last, "data"), "todos"));
}

/** 最后一条 `turn/start` 的原始读取位：没有该事件时 `undefined`，有事件但回合号读不出来时
 *  `{ turn: undefined }`。两者对 pre-fire 的意义不同——后者是一轮真实开始、只是形状不认识，
 *  不能当成「没有更新的回合」放行。 */
export interface TurnStartRow {
  readonly turn: number | undefined;
}

export function lastTurnStartRowOf(
  events: readonly unknown[] | undefined,
): TurnStartRow | undefined {
  const last = lastEventOf(events, TURN_START);
  return last === undefined ? undefined : { turn: numIn(last, "turn") };
}

/** 会话里最后一次 `turn/start` 的回合号；没有该事件或回合号读不出来时 `undefined`。
 *  需要区分这两种情况时用 `lastTurnStartRowOf`。 */
export function lastTurnStartOf(events: readonly unknown[] | undefined): number | undefined {
  return lastTurnStartRowOf(events)?.turn;
}
