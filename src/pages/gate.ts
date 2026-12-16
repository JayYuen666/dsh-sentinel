// src/pages/gate.ts —— 门禁段：回合结束时跑哪一趟、跑多久。

import { createElement } from "react";
import type { ReactNode } from "react";
import { Section, StatusBar } from "@jayyuen66/dsh-plugin-shared/client";
import { SettingsPage, deploymentItems, useDeployment } from "./shared.ts";
import type { PageProps, SettingsField } from "./shared.ts";
import type { SentinelReader } from "../remote.ts";

/** 本页负责的设置键；`field` 位同时是 schema 覆盖门禁的判据。 */
export const GATE_BINDINGS = [
  { field: "gateEnabled" },
  { field: "gateMaxInjectsPerTurn" },
  { field: "gateBudgetMs" },
  { field: "gatePnpmScripts" },
  { field: "gateSecurityAudit" },
] as const satisfies readonly { readonly field: SettingsField }[];

const GATE_FIELDS = GATE_BINDINGS.map((binding) => binding.field);

/** 卡上只读的两个部署值。 */
const DEPLOYMENT_READOUT = [
  "maxRootDepth",
  "gateStdoutMaxBytes",
] as const satisfies readonly SettingsField[];

/** 门禁分区的正文：可写设置项在上，数据面读回的部署值在下（只读展示）。 */
export function GatePage(
  props: PageProps & { readonly reader?: SentinelReader | undefined },
): ReactNode {
  const { t, scope, reader } = props;
  const deployment = useDeployment(reader);
  const items = deploymentItems(t, deployment ?? {}, DEPLOYMENT_READOUT);
  return createElement(
    "div",
    null,
    createElement(SettingsPage, {
      t,
      scope,
      fields: GATE_FIELDS,
    }),
    createElement(
      Section,
      { title: t("deploymentTitle"), hint: t("deploymentHint") },
      createElement(StatusBar, { items }),
    ),
  );
}
