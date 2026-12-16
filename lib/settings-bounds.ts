// lib/settings-bounds.ts —— 数字设置项的闭区间，客户端表单与宿主 schema 共用同一份。
//
// 零导入是硬约束：客户端产物要引它，而 `lib/settings-schema.ts` 在运行期引 schemastery（宿主侧依赖）。
// 两处边界不许各写一份：`test/settings/bounds.test.ts` 拿 ConfigSchema 的 `min`/`max`/`step` 逐键比对。

/** 一个数字设置项的取值范围；三个位都按 schema 的 `meta` 原样取。 */
export interface NumberBounds {
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

/** 40 键里所有数字键的边界；未列出的键不是数字设置项。 */
const BOUNDS = {
  gateMaxInjectsPerTurn: { min: 1, max: 5, step: 1 },
  gateBudgetMs: { min: 10_000, max: 600_000, step: 1 },
  maxRootDepth: { min: 0, step: 1 },
  gateStdoutMaxBytes: { min: 4096, max: 1_048_576, step: 1 },
  rescueResumeDelayMs: { min: 1000, max: 300_000, step: 1 },
  rescueResumeCooldownMs: { min: 5000, max: 3_600_000, step: 1 },
  rescueMaxResumes: { min: 0, max: 20, step: 1 },
  rescueChainResumeDelayMs: { min: 1000, max: 300_000, step: 1 },
  rescueContinueDelayMs: { min: 500, max: 300_000, step: 1 },
  rescueContinueCooldownMs: { min: 5000, max: 3_600_000, step: 1 },
  rescueMaxContinues: { min: 0, max: 20, step: 1 },
  rescueUnfinishedDelayMs: { min: 1000, max: 300_000, step: 1 },
  rescueUnfinishedCooldownMs: { min: 5000, max: 3_600_000, step: 1 },
  rescueMaxUnfinished: { min: 0, max: 20, step: 1 },
  lessonsPromoteThreshold: { min: 1, max: 20, step: 1 },
  lessonsDemoteThreshold: { min: 1, max: 50, step: 1 },
  lessonsDemoteMinSamples: { min: 1, max: 100, step: 1 },
  lessonsDemoteRatio: { min: 0.05, max: 1, step: 0.05 },
  lessonsDecayDays: { min: 1, max: 365, step: 1 },
  lessonsReviveThreshold: { min: 2, max: 20, step: 1 },
  lessonsMaxLessonsBytes: { min: 0, max: 1_073_741_824, step: 1 },
  lessonsMaxStatementChars: { min: 1, max: 100_000, step: 1 },
  lessonsEvidencePageSize: { min: 5, max: 100, step: 1 },
  digestTimeoutMs: { min: 1000, step: 1 },
  decayIntervalMs: { min: 1000, step: 1 },
  maxInjectedRules: { min: 0, max: 1000, step: 1 },
} as const satisfies Readonly<Record<string, NumberBounds>>;

for (const bounds of Object.values(BOUNDS)) {
  Object.freeze(bounds);
}
Object.freeze(BOUNDS);

/** 冻结后的边界表；键名取字面量联合，拼错键在编译期就红。 */
export const SETTING_BOUNDS = BOUNDS;

/** 已登记边界的设置键。 */
export type SettingBoundsKey = keyof typeof SETTING_BOUNDS;

const BOUNDS_BY_KEY: ReadonlyMap<string, NumberBounds> = new Map(Object.entries(BOUNDS));

/** 取一个设置键的边界；不是数字设置项的键回空对象。查表按自有键，不命中原型链。 */
export function boundsOf(key: string): NumberBounds {
  return BOUNDS_BY_KEY.get(key) ?? {};
}
