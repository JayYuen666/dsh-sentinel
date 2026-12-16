// lib/rescue/max-tokens.ts —— 「这一轮是被长度上限截断的」这条事实的记录。
//
// 为什么必须记录而不能实时读取：`turn/end` 的 `reason.kind` 是**事件流**里的一次性事实，
// 会话投影里没有对应的停止原因位可读（官方没有提供那种投影）。于是 `session/event`
// 收到 `turn/end{max-tokens}` 时记一笔，等 `agent/status → idle`（此刻 turn/end 已写盘、
// agent 已空闲）再来这里取走并排队续写。
//
// 容量规则沿用记录那一条：长驻进程里会话数会一直涨，这个表不能无界。

import { LEDGER_CAP, lruPut } from "../guard/lru.ts";
import { MAX_TOKENS_REASON, TURN_END, nestedStr, typeOf } from "./event-fields.ts";

/** 记录表容量：与记录同一档（一次只记一个回合号，每条记录极小）。 */
export const MAX_TOKENS_SESSIONS = LEDGER_CAP;

/** 这条事件是不是「回合被长度上限截断」。 */
export function isMaxTokensEnd(event: unknown): boolean {
  return typeOf(event) === TURN_END && nestedStr(event, "reason", "kind") === MAX_TOKENS_REASON;
}

/** 每会话一条「最后一次被截断的回合号」。
 *  取走即删：同一份截断只能续写一次，重复取走会让一次截断排出两条续写注入。 */
export class MaxTokensLedger {
  private readonly rows = new Map<string, number>();

  /** 记下某会话被截断的回合号（新的覆盖旧的：只有最近一次还值得续写）。 */
  public note(sessionId: string, turn: number): void {
    lruPut(this.rows, sessionId, turn, MAX_TOKENS_SESSIONS);
  }

  /** 取走并清掉；没有记录时 `undefined`。 */
  public take(sessionId: string): number | undefined {
    const turn = this.rows.get(sessionId);
    this.rows.delete(sessionId);
    return turn;
  }

  /** 会话销毁时丢掉记录。 */
  public forget(sessionId: string): void {
    this.rows.delete(sessionId);
  }
}
