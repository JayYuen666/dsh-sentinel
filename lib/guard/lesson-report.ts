// lib/guard/lesson-report.ts —— 经验总线的**上报接口**：deny / pass 两条信号与代价采样。

import { isRecord, settleLessonCall } from "@jayyuen66/dsh-plugin-shared/tool";
import { dedupKeyOf } from "./confirm.ts";
import type { AskDeduper } from "./confirm.ts";
import { isJudged, noteJudgeCost } from "./judge-stats.ts";
import type { JudgeCost } from "./judge-stats.ts";

/** 本插件在经验总线上的来源标识（唯一生产者）。 */
export const SENTINEL_SOURCE = "sentinel";

export interface LessonLoopReporter {
  report: (input: {
    source: "sentinel";
    category: string;
    cwd?: unknown;
    sessionId?: unknown;
    signature: string;
    detail: string;
    evidence?: Record<string, unknown>;
  }) => unknown;
  /** pass 信号：规则场景被触发且被遵守（取证通过）。
   *  成本三个是可选载荷：`reportPass` 经条件展开带上它们，而展开**绕过多余属性检查**——
   *  不在这里声明，这条跨边界契约就失去编译期保护（总线侧按声明形状校验时会静默拒收）。 */
  pass?: (input: {
    category: string;
    cwd?: unknown;
    sessionId?: unknown;
    signature: string;
    face?: string;
    judgeMs?: number;
    judgeLength?: number;
  }) => unknown;
}

/** 总线最小类型守卫：只判 deny 通道要用的 `report`。`pass` 是度量增强，由 `reportPass`
 *  自己判——两件能力绑在同一个判定里时，pass 面的形状漂移（`pass: null` 一类的部分装配）
 *  会连带关掉 deny 上报，而 deny 才是拦截信号的主要出口。 */
export function isLessonLoopReporter(value: unknown): value is LessonLoopReporter {
  return isRecord(value) && typeof value["report"] === "function";
}

/** 总线服务名（`ctx.get` 的键）。 */
const LESSON_LOOP_SERVICE = "lessonLoop";

const ABSENT_REPORTER: LessonLoopReporter | undefined = undefined;

/** 取经验总线：可选读 + 形状守卫收成一处，两条上报吃同一个规则，服务名字面量只此一份。 */
function lessonLoopOf(context: ReportContext): LessonLoopReporter | undefined {
  let bus: LessonLoopReporter | undefined;
  try {
    const busRaw: unknown = context.get?.(LESSON_LOOP_SERVICE);
    if (isLessonLoopReporter(busRaw)) {
      bus = busRaw;
    }
  } catch {
    return ABSENT_REPORTER;
  }
  return bus;
}

/** 一条上报要的三个上下文字段（与判定链同源：可选取值接口、会话 cwd、会话 id）。 */
export interface ReportContext {
  /** 可选服务取值接口（`ctx.get` 的投影）。 */
  readonly get: ((name: string) => unknown) | undefined;
  /** 会话**当前**工作目录（与取证同一个基准）。 */
  readonly cwd: string | undefined;
  readonly sessionId: string | undefined;
  /** 同一会话里重复命中的去重表（没有时每次都上报，退化成的正是未接线前的行为）。 */
  readonly deduper: AskDeduper | undefined;
}

/** 一次 deny 上报的内容：类别 + 签名 + 文案 + 取证。 */
export interface DenyReportInput {
  category: string;
  signature: string;
  detail: string;
  evidence: Record<string, unknown>;
}

/** 总线上报（fire-and-forget）：拦截是可学习信号——全量 detail，不截断。
 *  总线缺失直接跳过：度量缺席不能让闸门下线。 */
export function reportDeny(context: ReportContext, input: DenyReportInput): void {
  const bus = lessonLoopOf(context);
  if (bus === undefined) {
    return;
  }
  if (
    context.deduper !== undefined &&
    !context.deduper.shouldReport(context.sessionId, dedupKeyOf(input.category, input.signature))
  ) {
    return;
  }
  settleLessonCall(
    () =>
      bus.report({
        source: SENTINEL_SOURCE,
        category: input.category,
        cwd: context.cwd,
        sessionId: context.sessionId,
        signature: input.signature,
        detail: input.detail,
        evidence: input.evidence,
      }),
    (reason) => {
      console.warn("[sentinel] lessonLoop report failed:", reason);
    },
  );
}

/** pass 信号上报：取证通过（场景触发且被遵守）。
 *  总线缺失或未实现 pass 时静默跳过——这是度量增强，不是守卫热路径的硬依赖。 */
export function reportPass(
  context: ReportContext,
  category: string,
  signature: string,
  cost?: JudgeCost,
): void {
  const bus = lessonLoopOf(context);
  let pass: unknown;
  try {
    pass = bus?.pass;
  } catch {
    return;
  }
  if (bus === undefined || typeof pass !== "function") {
    return;
  }
  settleLessonCall(
    () =>
      // 用上面已捕获的引用调用：再读一次属性会让 getter 二次抛错或换实现。
      Reflect.apply(pass, bus, [
        {
          category,
          cwd: context.cwd,
          sessionId: context.sessionId,
          signature,
          ...(cost === undefined
            ? {}
            : { face: cost.face, judgeMs: Math.round(cost.ms), judgeLength: cost.length }),
        },
      ]),
    (reason) => {
      console.warn("[sentinel] lessonLoop pass failed:", reason);
    },
  );
}

/**
 * 一次判定的采样出口：本地滚动统计始终记，出域那一格（pass 载荷）由 `collect` 决定。
 *
 * @param contextOf **惰性**取上下文：绝大多数工具调用根本没跑判定（`isJudged` 为假），
 *   而构造上下文要读两个宿主服务加会话 header —— 那是守卫热路径上白付的开销。
 *   只有真要出域时（`collect` 且确实判过）才求值。
 * @param category 上报类别。
 */
export function sampleJudge(
  contextOf: () => ReportContext,
  cost: JudgeCost,
  collect: boolean,
  category: string,
): void {
  if (isJudged(cost)) {
    noteJudgeCost(cost);
    if (collect) {
      let context: ReportContext;
      try {
        context = contextOf();
      } catch {
        return;
      }
      reportPass(context, category, `${category}:${cost.face}`, cost);
    }
  }
}
