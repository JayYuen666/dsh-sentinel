// 经验分类 id 的唯一真源：正文起草、签名折叠与提炼白名单都从这里派生，
// 任一侧新增分类却漏登记，编译期或启动期就红。

export const LESSON_CATEGORIES = [
  "factgate-deny",
  "dangerous-bash",
  "secret-path",
  "gate-failure",
  "transient-failure",
  "max-tokens",
  "unfinished-turn",
  "feedback-digest",
] as const;

export type LessonCategory = (typeof LESSON_CATEGORIES)[number];

const CATEGORY_SET: ReadonlySet<string> = new Set(LESSON_CATEGORIES);

/** 运行期守卫：外部上报的分类只有命中清单才算已知分类。 */
export function isLessonCategory(value: string): value is LessonCategory {
  return CATEGORY_SET.has(value);
}
