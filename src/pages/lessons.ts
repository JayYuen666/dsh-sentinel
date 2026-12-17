// src/pages/lessons.ts —— 经验段：规则库存、证据分页与逐条动作。

import { createElement, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Badge,
  DataTable,
  EmptyState,
  Section,
  StatusBar,
  errorText,
} from "@jayyuen66/dsh-plugin-shared/client";
import type { DataTableColumn, DataTableRow } from "@jayyuen66/dsh-plugin-shared/client";
import type { RemoteRuleDetail, RemoteRuleView, SentinelReader } from "../remote.ts";
import type { Translate, UiMessages } from "../ui-messages.ts";
import { SettingsPage, deploymentItems, useDeployment } from "./shared.ts";
import type { PageProps, SettingsField } from "./shared.ts";

/** 本页负责的设置键；`field` 位同时是 schema 覆盖门禁的判据。 */
export const LESSONS_BINDINGS = [
  { field: "lessonsEnabled" },
  { field: "lessonsReportEnabled" },
  { field: "lessonsInjectEnabled" },
  { field: "lessonsSectionEnabled" },
  { field: "lessonsPromoteThreshold" },
  { field: "lessonsDemoteThreshold" },
  { field: "lessonsDemoteMinSamples" },
  { field: "lessonsDemoteRatio" },
  { field: "lessonsDecayDays" },
  { field: "lessonsReviveThreshold" },
  { field: "lessonsMaxLessonsBytes" },
  { field: "lessonsMaxStatementChars" },
  { field: "lessonsEvidencePageSize" },
] as const satisfies readonly { readonly field: SettingsField }[];

const LESSONS_FIELDS = LESSONS_BINDINGS.map((binding) => binding.field);

/** 卡上只读的三个部署值。 */
const DEPLOYMENT_READOUT = [
  "digestTimeoutMs",
  "decayIntervalMs",
  "maxInjectedRules",
] as const satisfies readonly SettingsField[];

/** 状态词到文案键：新增状态必须在这里显形，否则读面上是一条原始枚举值。 */
const STATUS_KEY = {
  candidate: "statusCandidate",
  armed: "statusArmed",
  demoted: "statusDemoted",
  rejected: "statusRejected",
  archived: "statusArchived",
} as const;

/** 规则表的列定义。 */
function columnsOf(t: Translate): readonly DataTableColumn[] {
  return [
    { key: "project", label: t("colProject"), mono: true, width: "14rem" },
    { key: "category", label: t("colCategory"), width: "9rem" },
    { key: "statement", label: t("colStatement"), ellipsis: true },
    { key: "status", label: t("colStatus"), width: "9rem" },
    { key: "occurrences", label: t("colOccurrences"), numeric: true, width: "6rem" },
    { key: "violation", label: t("colViolation"), numeric: true, width: "6rem" },
    { key: "detail", label: t("evidenceTitle"), width: "7rem" },
  ];
}

/** 状态格：待定的规则在状态词后面再挂一个标记。 */
function statusCellOf(rule: RemoteRuleView, t: Translate): ReactNode {
  const status = t(STATUS_KEY[rule.status]);
  if (!rule.undeterminable) {
    return status;
  }
  return createElement(
    "span",
    null,
    status,
    " ",
    createElement(Badge, { tone: "warn" }, t("undeterminable")),
  );
}

/** 一条规则的表格行：状态按文案键翻译，待定的追加一个标记，末列逐行看证据。 */
function rowOf(
  rule: RemoteRuleView,
  t: Translate,
  onDetail: (rule: RemoteRuleView) => void,
): DataTableRow {
  return {
    key: rule.id,
    cells: [
      rule.project,
      rule.category,
      rule.statement,
      statusCellOf(rule, t),
      String(rule.occurrences),
      String(rule.violation),
      createElement(
        "button",
        {
          type: "button",
          className: "dsu-btn",
          onClick: () => {
            onDetail(rule);
          },
        },
        t("detailTitle"),
      ),
    ],
  };
}

/** 失败回执两种形态：读失败带本地化 error，网关拒绝带机器码；卡片都要显形。 */
function detailFailureTextOf(reply: Extract<RemoteRuleDetail, { readonly ok: false }>): string {
  return "error" in reply ? reply.error : reply.code;
}

/** 证据正文：一条证据一行，时间与来源都露出来。 */
function evidenceLinesOf(
  reply: Extract<RemoteRuleDetail, { readonly ok: true }>,
): readonly string[] {
  return reply.evidence.map((item) => {
    const at = new Date(item.ts);
    const stamp = Number.isFinite(at.getTime()) ? at.toISOString().slice(0, 19) : String(item.ts);
    return `${stamp} · ${item.source} · ${item.detail}`;
  });
}

type DetailPage = Extract<RemoteRuleDetail, { readonly ok: true }>;

/** 下一页接在已取到的证据后面；服务端换了规则就整页换掉，不把两条规则的证据拼在一起。 */
function mergeEvidence(previous: DetailPage, next: DetailPage): RemoteRuleDetail {
  return previous.id === next.id
    ? { ...next, evidence: [...previous.evidence, ...next.evidence] }
    : next;
}

/** 规则库存的读态：服务缺席（让出 / 未装载）与读失败（拒绝、畸形、抛错）分开呈现。 */
type RulesReadState =
  | { readonly kind: "loading" }
  | { readonly kind: "loaded"; readonly rules: readonly RemoteRuleView[] }
  | { readonly kind: "unavailable" }
  | { readonly kind: "failed"; readonly message: string };

/** 读一次规则库存；回执回来时页面可能已经卸载，`latch.live` 是那条护栏。 */
async function readRules(
  reader: SentinelReader,
  latch: { live: boolean },
  report: (next: RulesReadState) => void,
  t: Translate,
): Promise<void> {
  try {
    const reply = await reader.rules();
    if (!latch.live) {
      return;
    }
    if (reply === undefined) {
      report({ kind: "failed", message: t("rulesUnreadable") });
      return;
    }
    if (!reply.ok) {
      report(
        reply.code === "NO_SERVICE"
          ? { kind: "unavailable" }
          : { kind: "failed", message: t("rulesRefusedCode", { code: reply.code }) },
      );
      return;
    }
    report({ kind: "loaded", rules: reply.rules });
  } catch (error: unknown) {
    const message = errorText(error);
    if (latch.live) {
      report({ kind: "failed", message });
    }
  }
}

/** 读一条规则的证据页；失败回 `null`，由调用方决定怎么显示。 */
async function readDetail(
  reader: SentinelReader,
  id: string,
  cursor?: number,
): Promise<RemoteRuleDetail | null> {
  try {
    return (await reader.lessonDetail(id, cursor)) ?? null;
  } catch (error: unknown) {
    return { ok: false, error: errorText(error), status: 500 };
  }
}

/** 证据分页的下一页按钮：没有下一页时不画。 */
function moreButton(
  page: DetailPage,
  loading: boolean,
  onMore: (page: DetailPage, cursor: number) => void,
  t: Translate,
): ReactNode {
  const cursor = page.nextCursor;
  if (cursor === null) {
    return null;
  }
  return createElement(
    "button",
    {
      type: "button",
      className: "dsu-btn",
      disabled: loading,
      onClick: () => {
        onMore(page, cursor);
      },
    },
    t("detailMore"),
  );
}

/** 证据段正文：没有查过时画一句说明，查过就交给状态栏。 */
function evidenceBlock(
  detail: RemoteRuleDetail | undefined,
  detailError: string | null,
  loadingMore: boolean,
  onMore: (page: DetailPage, cursor: number) => void,
  t: Translate,
): ReactNode {
  if (detail === undefined) {
    return detailError === null
      ? createElement(EmptyState, null, t("detailEmpty"))
      : createElement(StatusBar, { items: [detailError] });
  }
  if (!detail.ok) {
    return createElement(StatusBar, { items: [detailFailureTextOf(detail)] });
  }
  const items =
    detailError === null ? evidenceLinesOf(detail) : [...evidenceLinesOf(detail), detailError];
  return createElement(
    "div",
    null,
    createElement(StatusBar, { items }),
    moreButton(detail, loadingMore, onMore, t),
  );
}

/** 读态到空态文案：新增读态必须在这里显形，否则读不出来时没有提示。 */
const RULES_EMPTY_LABEL = {
  loading: "loadingLabel",
  loaded: "rulesEmpty",
  unavailable: "rulesUnavailable",
  failed: "rulesFailed",
} as const satisfies Record<RulesReadState["kind"], keyof UiMessages>;

function emptyLabelOf(state: RulesReadState, t: Translate): string {
  return t(RULES_EMPTY_LABEL[state.kind]);
}

interface RulesRead {
  readonly state: RulesReadState;
  readonly detail: RemoteRuleDetail | undefined;
  readonly detailError: string | null;
  readonly loadingMore: boolean;
  readonly openDetail: (rule: RemoteRuleView) => void;
  readonly loadMore: (previous: DetailPage, cursor: number) => void;
}

/** 读规则库存与证据页；卸载与换读面都会让在途回执作废。 */
function useRulesRead(reader: SentinelReader, t: Translate): RulesRead {
  const [state, setState] = useState<RulesReadState>({ kind: "loading" });
  const [detail, setDetail] = useState<RemoteRuleDetail | undefined>(undefined);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const live = useRef(true);
  const detailSeq = useRef(0);
  useEffect(() => {
    const latch: { live: boolean } = { live: true };
    live.current = true;
    setState({ kind: "loading" });
    setDetail(undefined);
    setDetailError(null);
    setLoadingMore(false);
    void readRules(reader, latch, setState, t);
    return () => {
      latch.live = false;
      live.current = false;
      detailSeq.current += 1;
    };
  }, [reader, t]);
  const openDetail = (rule: RemoteRuleView): void => {
    detailSeq.current += 1;
    const seq = detailSeq.current;
    setDetailError(null);
    setLoadingMore(false);
    void (async () => {
      const next = await readDetail(reader, rule.id);
      if (!live.current || seq !== detailSeq.current) {
        return;
      }
      if (next === null) {
        setDetailError(t("detailUnreadable"));
        return;
      }
      setDetail(next);
    })();
  };
  const loadMore = (previous: DetailPage, cursor: number): void => {
    detailSeq.current += 1;
    const seq = detailSeq.current;
    setDetailError(null);
    setLoadingMore(true);
    void (async () => {
      const next = await readDetail(reader, previous.id, cursor);
      if (!live.current || seq !== detailSeq.current) {
        return;
      }
      setLoadingMore(false);
      if (next === null) {
        setDetailError(t("detailUnreadable"));
        return;
      }
      if (!next.ok) {
        setDetailError(detailFailureTextOf(next));
        return;
      }
      setDetail(mergeEvidence(previous, next));
    })();
  };
  return { state, detail, detailError, loadingMore, openDetail, loadMore };
}

function RulesBody(props: { readonly t: Translate; readonly reader: SentinelReader }): ReactNode {
  const { t, reader } = props;
  const { state, detail, detailError, loadingMore, openDetail, loadMore } = useRulesRead(reader, t);
  const rules = state.kind === "loaded" ? state.rules : undefined;
  const rows = (rules ?? []).map((rule) => rowOf(rule, t, openDetail));
  const empty = createElement(EmptyState, null, emptyLabelOf(state, t));
  return createElement(
    Section,
    {
      title: t("rulesTitle"),
      hint: t("rulesHint"),
      count: rules === undefined ? undefined : String(rules.length),
    },
    createElement(DataTable, {
      columns: columnsOf(t),
      rows,
      empty,
      caption: t("rulesTitle"),
      stickyFirst: true,
    }),
    createElement(
      Section,
      { title: t("evidenceTitle") },
      evidenceBlock(detail, detailError, loadingMore, loadMore, t),
    ),
    state.kind === "failed"
      ? createElement("p", { className: "dsu-muted", role: "alert" }, state.message)
      : null,
  );
}

/** 规则库存与证据：读面缺席时整段只画一句说明，不画空表。 */
function RulesSection(props: {
  readonly t: Translate;
  readonly reader: SentinelReader | undefined;
}): ReactNode {
  const { t, reader } = props;
  if (reader === undefined) {
    return createElement(
      Section,
      { title: t("rulesTitle") },
      createElement(EmptyState, null, t("rulesUnavailable")),
    );
  }
  return createElement(RulesBody, { t, reader });
}

/** 经验分区的正文：设置在上，部署值在中，规则库在下。 */
export function LessonsPage(
  props: PageProps & { readonly reader: SentinelReader | undefined },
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
      fields: LESSONS_FIELDS,
    }),
    createElement(
      Section,
      { title: t("deploymentTitle"), hint: t("deploymentHint") },
      createElement(StatusBar, { items }),
    ),
    createElement(RulesSection, { t, reader }),
  );
}
