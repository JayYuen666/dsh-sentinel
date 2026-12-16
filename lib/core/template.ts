// lib/core/template.ts —— 占位符渲染的唯一包装（底层是 shared 的 `fillPlaceholders`）。

import { fillPlaceholders } from "@jayyuen66/dsh-plugin-shared/tool";

/** 渲染 `{name}` 占位符；缺值保留原文（见 shared 的 fillPlaceholders）。 */
export function renderTemplate(text: string, params: Record<string, string | number>): string {
  return fillPlaceholders(text, params);
}
