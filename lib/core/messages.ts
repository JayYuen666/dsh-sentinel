// 编排层注入给模型的「待办检查」文案（中英双语）。
//
// 门禁与待办清单各自已有人读文案（`lib/gate/messages.ts`、`lib/rescue/messages.ts`），这里只负责
// **把它们合进一条消息**时的信封：抬头两行、条目如何排、尾部那句动作要求。每一条检查的正文由
// 产生它的那一段自己渲染——这一层不认识门禁的输出格式，也不认识清单的条目形状。
import type { MessagesCatalog } from "@jayyuen66/dsh-plugin-shared/tool";

/** 编排层产出的全部给人读的文案。 */
export interface SentinelCheckMessages {
  /** 合并消息的抬头（`# 待办检查`）。 */
  readonly sectionHeader: string;
  /** 抬头下的第一句：这些检查是自动跑出来的、不是用户的指令。 */
  readonly sectionLead: string;
  /** 尾部那句动作要求：先修完再收回合，别重做已完成的工作。 */
  readonly sectionFooter: string;
  /** `notice` 形消息的折叠摘要（宿主展示用）。 */
  readonly noticeSummary: string;
}

export const CHECK_MESSAGES: MessagesCatalog<SentinelCheckMessages> = {
  zh: {
    sectionHeader: "# 待办检查",
    sectionLead: "这一轮结束时自动检查仍有未通过项。它们不是新的用户要求，是结束条件。",
    sectionFooter: "先处理上面每一条，再结束回合；不要重做已经完成的工作。",
    noticeSummary: "回合结束仍有未通过的检查",
  },
  en: {
    sectionHeader: "# Pending checks",
    sectionLead:
      "Automated checks still report unresolved items at the end of this turn. They are exit conditions, not new user requests.",
    sectionFooter:
      "Handle each item above before ending the turn; do not redo work that is already complete.",
    noticeSummary: "Unresolved checks remain at the end of the turn",
  },
};
