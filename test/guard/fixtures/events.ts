// test/fixtures/events.ts —— 官方 `SessionEvent` 夹具构造器（与 plugins/shared 的同名文件
// 同一份形状，两边各自留一份是为了让测试目录不跨包互相拖 dependencies；改一边记得同步）。

import { beforeEach } from "vitest";
import { brandNumber, brandString } from "@deepseek-ai/dsh-brand";
import type { MessageId, ToolCallId } from "@deepseek-ai/dsh-llm";
import type {
  PtcDispatchEventData,
  PtcDispatchStartEventData,
  SessionEvent,
} from "@jayyuen66/dsh-plugin-shared/tool";
import type { SessionSeq } from "@deepseek-ai/dsh-session";

declare module "@deepseek-ai/dsh-session/types" {
  interface SessionEventMap {
    "tool/ptc-dispatch-start": PtcDispatchStartEventData;
    "tool/ptc-dispatch": PtcDispatchEventData;
  }
}

/** 夹具事件的下标即扫描器看到的流序；递增器保证与书写顺序一致。 */
let nextSeq = 0;

/** 每个用例开头调用，令 seq 从流首计起。 */
export function resetSeq(): void {
  nextSeq = 0;
}

beforeEach(() => {
  resetSeq();
});

function seq(): SessionSeq {
  return brandNumber<SessionSeq>(nextSeq);
}

function bump(): void {
  nextSeq += 1;
}

/** 裸串 → 官方品牌串（`brandString` 是 dsh-brand 的正规入口）。 */
export function toolCallId(id: string): ToolCallId {
  return brandString<ToolCallId>(id);
}

/** `tool/call`：`arguments` 官方是模型产出的原始 JSON 字符串。 */
export function call(id: string, name: string, argsJson: string): SessionEvent {
  const event: SessionEvent = {
    type: "tool/call",
    seq: seq(),
    time: 0,
    data: { turn: 1, step: 1, callId: toolCallId(id), name, arguments: argsJson },
  };
  bump();
  return event;
}

/** `tool/result`：成败位在 message 级（官方 `isError?: boolean`）。 */
export function result(id: string, isError = false): SessionEvent {
  const event: SessionEvent = {
    type: "tool/result",
    seq: seq(),
    time: 0,
    surfaceOp: "append",
    data: {
      turn: 1,
      step: 1,
      message: {
        role: "tool",
        id: brandString<MessageId>(`msg:${id}`),
        source: { kind: "tool", callId: toolCallId(id) },
        toolCallId: toolCallId(id),
        content: [],
        isError,
      },
    },
  };
  bump();
  return event;
}

/** PTC 子调度的三个官方必填 id（rootCallId/parentCallId 本插件不读，但形状必带）。 */
function ptcIds(subId: string): {
  rootCallId: ToolCallId;
  parentCallId: ToolCallId;
  subCallId: ToolCallId;
} {
  return {
    rootCallId: toolCallId(`root:${subId}`),
    parentCallId: toolCallId(`parent:${subId}`),
    subCallId: toolCallId(subId),
  };
}

/** PTC 子调用开始：`arguments` 官方是派发前已归一化的 `unknown`。 */
export function ptcCall(subId: string, name: string, args: unknown): SessionEvent {
  const event: SessionEvent = {
    type: "tool/ptc-dispatch-start",
    seq: seq(),
    time: 0,
    data: { ...ptcIds(subId), name, arguments: args },
  };
  bump();
  return event;
}

/** PTC 子调用结算：`isError` 在 data 顶层且官方必选。 */
export function ptcSettle(subId: string, name: string, isError: boolean): SessionEvent {
  const event: SessionEvent = {
    type: "tool/ptc-dispatch",
    seq: seq(),
    time: 0,
    data: { ...ptcIds(subId), name, arguments: {}, isError, content: [] },
  };
  bump();
  return event;
}

/** 与本插件取证记录下来无关的事件：官方 `turn/start` 的载荷最省（只有 `turn`），用来锁定
 *  「非工具事件不进两张表」。 */
export function unrelated(): SessionEvent {
  const event: SessionEvent = { type: "turn/start", seq: seq(), time: 0, data: { turn: 1 } };
  bump();
  return event;
}

/** 显式畸形事件：类型声明里已不可表示的坏形状（缺 callId、缺 name、data 非对象、未知类型、
 *  retired 的 content[0].isError……）。个别用例经它表达「宿主真送来了这个」，测的是取证
 *  器的降级规则，不是类型合法性。
 *
 *  信封的 `seq` 由夹具补齐（用例自己写了 seq 时以它为准）：真宿主交来的**每条**已提交事件
 *  都带 seq，投影折叠按 `event.seq` 记行位（等价于扫描器的数组下标），所以坏事件也得
 *  站在自己的位置上——缺了它，测的就是"信封少一位"而不是本用例声明的那处坏形状。 */
export function badEvent(value: Record<string, unknown>): SessionEvent {
  const withSeq: Record<string, unknown> = { seq: seq(), ...value };
  bump();
  // type-escape: 夹具要伪造缺字段/形状坏的会话事件以驱动投影的防御分支，官方类型不提供造坏样本的入口
  return withSeq as unknown as SessionEvent;
}
