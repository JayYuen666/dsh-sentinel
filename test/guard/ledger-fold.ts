// test/ledger-fold.ts —— 记录折叠的**测试侧**替身：一串事件 → "日志就这么长"的当前态。

import type { SessionEvent } from "@jayyuen66/dsh-plugin-shared/tool";
import { toolLedgerProjection } from "../../lib/guard/tool-ledger.ts";
import type { ToolLedger } from "../../lib/guard/tool-ledger.ts";

/** init 的**继承前缀**占位值：任一属性被读取即抛。替身最怕的不是折叠出错，而是**静默偏离**——
 *  单元若开始消费 fork 继承前缀，占位值被读到时这里当场红，而不是拿一份错值继续折出一套
 *  "看起来还绿"的对照。header 则已进入取材面（调用发生时 cwd），由 `EMPTY_HEADER` 明确供给。 */
export const INIT_PLACEHOLDER = new Proxy(
  {},
  {
    get(_target, prop): never {
      throw new TypeError(
        `ledger-fold 占位值被读取：${String(prop)}（单元的 init 开始消费 inherited 了）`,
      );
    },
    has(_target, prop): never {
      throw new TypeError(
        `ledger-fold 占位值被 in 检查：${String(prop)}（单元开始消费 inherited 了）`,
      );
    },
    ownKeys(): never {
      throw new TypeError(
        "ledger-fold 占位值被枚举（Object.keys/展开）：单元开始消费 inherited 了",
      );
    },
    getOwnPropertyDescriptor(_target, prop): never {
      throw new TypeError(
        `ledger-fold 占位值被取属性描述符：${String(prop)}（Object.assign/展开会走这一支）`,
      );
    },
  },
) as never;

/** 空 header：没有 cwd 的会话（调用行因此不带目录快照，与旧缓存同形）。 */
export const EMPTY_HEADER: unknown = {};

/** 按序把一串已提交事件折进初态（等价官方 drive **只做 init/apply 折叠**时的当前态——
 *  官方 drive 若还带状态版本校验、restore 前置判断或批次保护，不在本替身的覆盖面内）。
 *  事件位不得重复（重复 = 夹具的 seq 生成器出错，fold 出来的是一份行序错乱的记录，
 *  对照因此失效）；跳号与**回绕**都允许——「作废是粘性的」那条用例要造的正是
 *  `seq=9` 之后夹具从 1 重新计数这一形状（跳号一旦发生，后面再干净的事件也不恢复记录），
 *  所以这里不校验单调性，只挡同一位折两次。 */
export function foldLedger(
  events: readonly SessionEvent[],
  header: unknown = EMPTY_HEADER,
): ToolLedger {
  let state = toolLedgerProjection.init(header as never, INIT_PLACEHOLDER);
  const seenSeqs = new Set<number>();
  for (const event of events) {
    if (seenSeqs.has(event.seq)) {
      throw new Error(`夹具事件位重复：seq=${String(event.seq)} 已折过一次`);
    }
    seenSeqs.add(event.seq);
    state = toolLedgerProjection.apply(state, event);
  }
  return state;
}
