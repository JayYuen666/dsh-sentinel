// src/pages/rescue.ts —— 中断恢复段：中断之后接不接、接几次、等多久。

import { createElement } from "react";
import type { ReactNode } from "react";
import { SettingsPage } from "./shared.ts";
import type { PageProps, SettingsField } from "./shared.ts";

/** 本页负责的设置键；`field` 位同时是 schema 覆盖门禁的判据。 */
export const RESCUE_BINDINGS = [
  { field: "rescueEnabled" },
  { field: "rescueProviderExcludes" },
  { field: "rescueResumeDelayMs" },
  { field: "rescueResumeCooldownMs" },
  { field: "rescueMaxResumes" },
  { field: "rescueChainResumeDelayMs" },
  { field: "rescueContinueDelayMs" },
  { field: "rescueContinueCooldownMs" },
  { field: "rescueMaxContinues" },
  { field: "rescueResumeOnOpenTodos" },
  { field: "rescueUnfinishedDelayMs" },
  { field: "rescueUnfinishedCooldownMs" },
  { field: "rescueMaxUnfinished" },
  { field: "rescueUnfinishedSteerMode" },
] as const satisfies readonly { readonly field: SettingsField }[];

const RESCUE_FIELDS = RESCUE_BINDINGS.map((binding) => binding.field);

/** 中断恢复分区的正文。 */
export function RescuePage(props: PageProps): ReactNode {
  return createElement(SettingsPage, {
    t: props.t,
    scope: props.scope,
    fields: RESCUE_FIELDS,
  });
}
