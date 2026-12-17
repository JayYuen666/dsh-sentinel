// lib/rescue/messages.ts —— 中断恢复注入的 host 侧文案（中英双语）。
//
// 只管 host 侧：注入给模型的那几条指令，以及注入消息的折叠态摘要。设置卡界面文案走官方
// locale 注册，不在这里。语言在调用点按官方 locale 偏好取出后传进来。
// 键集由 tsc 保证：zh / en 两份都标注同一个接口，少一条或多一条都编译不过。

import type { MessagesCatalog } from "@jayyuen66/dsh-plugin-shared/tool";

/** 中断恢复模块产出的全部给人读的文案。带变量的整行用 `{name}` 占位符。 */
export interface SentinelRescueMessages {
  /** 回合因瞬时失败中断 → 让模型从中断处接着跑。 */
  readonly resumeText: string;
  /** 输出撞上长度上限 → 让模型从截断处接着写。 */
  readonly continueText: string;
  /** 回合正常结束但清单还有未闭合项 → 提示把剩下的活干完（以新回合续跑）。 */
  readonly unfinishedText: string;
  /** 同上，但走 steer（当前回合内插话，不另起新回合）。 */
  readonly steerUnfinishedText: string;
  /** 合流进「待办检查」时的那一条（{count} 条未闭合、{items} 逐行）。 */
  readonly checkUnfinishedLine: string;
  /** 清单里的一行（{title}）。 */
  readonly unfinishedItemLine: string;
  /** 清单存在但拿不到条目文字时的文案（{count} 条）。 */
  readonly unfinishedItemsOpaque: string;
  /** 续写注入的折叠态摘要（官方 notice 形要求一行 ≤120 字的 summary，随语言变）。 */
  readonly continueNoticeSummary: string;
  /** 续跑注入的折叠态摘要。 */
  readonly resumeNoticeSummary: string;
  /** 未完成项注入的折叠态摘要。 */
  readonly unfinishedNoticeSummary: string;
}

export const RESCUE_MESSAGES: MessagesCatalog<SentinelRescueMessages> = {
  zh: {
    resumeText:
      "[自动续跑] 上一步因模型侧瞬时失败（限速 / 服务端 / 超时等）中断，自动重试之后仍未成功，原任务尚未完成。" +
      "\n请直接从中断处继续执行原任务：不要重新做已经完成的工作，也不要再解释这次失败。" +
      "\n如果判断确实无法继续，请明确说明卡在哪一步、需要什么，然后结束回合。",
    continueText:
      "[自动续写] 上一步的输出撞上长度上限被截断，内容尚未写完。" +
      "\n请从截断处直接接着写，不要重复已输出的内容，也不要重新开头。",
    unfinishedText:
      "[待办核对] 上一回合正常结束，但待办清单里还有未闭合项。" +
      "\n请接着把剩下的活干完；已经完成的条目不要重做。若其中某项已不再需要，请先更新清单再结束。",
    steerUnfinishedText:
      "[待办核对] 待办清单里还有未闭合项，请在结束这一回合之前处理掉；已经完成的条目不要重做。",
    checkUnfinishedLine: "- 未完成清单仍开着 {count} 项：\n{items}",
    unfinishedItemLine: "- {title}",
    unfinishedItemsOpaque: "未闭合 {count} 条（清单条目标题不可读）。",
    continueNoticeSummary: "输出被长度上限截断，需要续写",
    resumeNoticeSummary: "回合因瞬时失败中断，需要续跑",
    unfinishedNoticeSummary: "待办清单还有未闭合项",
  },
  en: {
    resumeText:
      "[auto-resume] The previous turn was interrupted by a transient model-side failure " +
      "(rate limit / server / timeout, etc.) and automatic retries did not succeed, so the original " +
      "task is not finished.\nContinue the original task from where it stopped: do not redo work " +
      "that is already done, and do not re-explain the failure.\nIf it really cannot continue, " +
      "state exactly where it is stuck and what is needed, then end the turn.",
    continueText:
      "[auto-continue] The previous output hit the length limit and was truncated before it was " +
      "finished.\nContinue writing from the cut-off point: do not repeat what was already " +
      "produced, and do not start over.",
    unfinishedText:
      "[checklist] The previous turn ended normally, but the todo list still has open items." +
      "\nFinish the remaining work now; do not redo items that are already complete. If an item " +
      "is no longer needed, update the list first and then end the turn.",
    steerUnfinishedText:
      "[checklist] The todo list still has open items; handle them before ending this turn. Do " +
      "not redo items that are already complete.",
    checkUnfinishedLine: "- The todo list still has {count} open item(s):\n{items}",
    unfinishedItemLine: "- {title}",
    unfinishedItemsOpaque: "{count} open item(s) (item titles are not readable).",
    continueNoticeSummary: "The output was truncated by the length limit and must continue",
    resumeNoticeSummary: "The turn was interrupted by a transient failure and must resume",
    unfinishedNoticeSummary: "The todo list still has open items",
  },
};

export { renderTemplate } from "../core/template.ts";
