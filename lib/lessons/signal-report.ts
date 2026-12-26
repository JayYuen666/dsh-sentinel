// lib/lessons/signal-report.ts —— 门禁与续跑上报经验总线的统一出口。
//
// 两段只产出「发生了什么」这一条领域信号；服务发现、fire-and-forget 与失败出口都收在这里，
// 总线缺席或形状漂移只丢这条经验，不影响门禁与续跑本身。

import { isRecord, settleLessonCall } from "@jayyuen66/dsh-plugin-shared/tool";
import { SENTINEL_SOURCE } from "../guard/lesson-report.ts";
import { LESSON_LOOP_SERVICE } from "./wire.ts";

/** 一条非守卫来源的经验信号（门禁失败、续跑瞬时失败、截断续写、未完成待办）。 */
export interface LessonSignal {
  readonly category: string;
  readonly cwd?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly signature: string;
  readonly detail: string;
  readonly evidence?: Readonly<Record<string, unknown>> | undefined;
}

/** 把信号交给经验总线；实现不抛错、不等待落定。 */
export type LessonSignalReporter = (signal: LessonSignal) => void;

/** 从宿主取值接口现取 `lessonLoop`；每次上报都重新取，段重接线后自然跟随新服务。 */
export function signalReporterOf(
  get: ((name: string) => unknown) | undefined,
): LessonSignalReporter {
  return (signal) => {
    settleLessonCall(
      () => {
        const service = get?.(LESSON_LOOP_SERVICE);
        if (!isRecord(service)) {
          return Promise.resolve();
        }
        const { report } = service;
        if (typeof report !== "function") {
          return Promise.resolve();
        }
        return Reflect.apply(report, service, [{ source: SENTINEL_SOURCE, ...signal }]);
      },
      (reason) => {
        console.warn("[sentinel] lesson signal report failed:", reason);
      },
    );
  };
}
