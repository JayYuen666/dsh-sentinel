// src/pages/guard.ts —— 守卫段：这条命令该不该拦。

import { createElement } from "react";
import type { ReactNode } from "react";
import { SettingsPage } from "./shared.ts";
import type { PageProps, SettingsField } from "./shared.ts";

/** 本页负责的设置键；`field` 位同时是 schema 覆盖门禁的判据。 */
export const GUARD_BINDINGS = [
  { field: "guardEnabled" },
  { field: "guardJudgeStats" },
  { field: "guardExtraSecretPatterns" },
] as const satisfies readonly { readonly field: SettingsField }[];

const GUARD_FIELDS = GUARD_BINDINGS.map((binding) => binding.field);

/** 守卫分区的正文。 */
export function GuardPage(props: PageProps): ReactNode {
  return createElement(SettingsPage, {
    t: props.t,
    scope: props.scope,
    fields: GUARD_FIELDS,
  });
}
