// src/pages/lessons.ts —— 经验段：规则库存、证据分页与逐条动作。

import { createElement, useEffect, useRef, useState } from "react";
import type { ChangeEvent, ReactNode } from "react";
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

/** 自动刷新间隔：经验库由回合/门禁写入，页面不订阅数据库变更，按固定节奏重读即可。 */
export const RULES_POLL_MS = 5000;

type RuleAction = "arm" | "reject" | "demote" | "archive" | "revive" | "edit" | "delete";

/** 每种状态允许的人工动作：列表只放当前状态下有意义的按钮，最终校验仍在服务端。 */
const ACTIONS_BY_STATUS = {
  candidate: ["arm", "reject", "edit", "archive"],
  armed: ["demote", "edit", "archive"],
  demoted: ["revive", "edit", "archive"],
  rejected: ["revive", "edit", "delete"],
  archived: ["revive", "delete"],
} as const satisfies Record<RemoteRuleView["status"], readonly RuleAction[]>;

const ACTION_LABEL = {
  arm: "actionArm",
  reject: "actionReject",
  demote: "actionDemote",
  archive: "actionArchive",
  revive: "actionRevive",
  edit: "actionEdit",
  delete: "actionDelete",
} as const satisfies Record<RuleAction, keyof UiMessages>;

/** 规则表的列定义。 */
function columnsOf(t: Translate): readonly DataTableColumn[] {
  return [
    { key: "project", label: t("colProject"), mono: true, width: "14rem" },
    { key: "category", label: t("colCategory"), width: "9rem" },
    { key: "statement", label: t("colStatement"), ellipsis: true },
    { key: "status", label: t("colStatus"), width: "9rem" },
    { key: "occurrences", label: t("colOccurrences"), numeric: true, width: "6rem" },
    { key: "violation", label: t("colViolation"), numeric: true, width: "6rem" },
    { key: "actions", label: t("colActions"), width: "18rem" },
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

/** 行内动作与编辑态的上下文：动作按钮只调用这里，不自己维护异步状态。 */
interface RuleRowContext {
  readonly editing: { readonly id: string; readonly text: string } | null;
  readonly pendingDeleteId: string | null;
  readonly onDetail: (rule: RemoteRuleView) => void;
  readonly onAction: (rule: RemoteRuleView, action: RuleAction) => void;
  readonly onEditText: (id: string, text: string) => void;
  readonly onSaveEdit: (rule: RemoteRuleView, text: string) => void;
  readonly onCancelEdit: () => void;
  readonly onConfirmDelete: (rule: RemoteRuleView) => void;
  readonly onCancelDelete: () => void;
}

function actionButton(key: string, label: string, onClick: () => void): ReactNode {
  return createElement(
    "button",
    { key, type: "button", className: "dsu-btn", "data-action": key, onClick },
    label,
  );
}

/** 编辑态、删除确认与常规动作三档互斥：同一行一次只呈现一种操作面板。 */
function actionsCellOf(rule: RemoteRuleView, t: Translate, context: RuleRowContext): ReactNode {
  const { editing } = context;
  if (editing !== null && editing.id === rule.id) {
    return createElement(
      "div",
      { className: "dsu-row" },
      createElement("input", {
        type: "text",
        className: "dsu-input",
        "aria-label": t("actionEditPlaceholder"),
        placeholder: t("actionEditPlaceholder"),
        value: editing.text,
        onChange: (event: ChangeEvent<HTMLInputElement>) => {
          context.onEditText(rule.id, event.target.value);
        },
      }),
      actionButton("save", t("actionSave"), () => {
        context.onSaveEdit(rule, editing.text);
      }),
      actionButton("cancel", t("actionCancel"), () => {
        context.onCancelEdit();
      }),
    );
  }
  if (context.pendingDeleteId === rule.id) {
    return createElement(
      "div",
      { className: "dsu-row" },
      actionButton("confirm-delete", t("actionDeleteConfirm"), () => {
        context.onConfirmDelete(rule);
      }),
      actionButton("cancel-delete", t("actionCancel"), () => {
        context.onCancelDelete();
      }),
    );
  }
  return createElement(
    "div",
    { className: "dsu-row" },
    ACTIONS_BY_STATUS[rule.status].map((action) =>
      actionButton(action, t(ACTION_LABEL[action]), () => {
        context.onAction(rule, action);
      }),
    ),
  );
}

/** 一条规则的表格行：状态按文案键翻译，待定的追加一个标记，操作列与证据列各自成格。 */
function rowOf(rule: RemoteRuleView, t: Translate, context: RuleRowContext): DataTableRow {
  return {
    key: rule.id,
    cells: [
      rule.project,
      rule.category,
      rule.statement,
      statusCellOf(rule, t),
      String(rule.occurrences),
      String(rule.violation),
      actionsCellOf(rule, t, context),
      createElement(
        "button",
        {
          type: "button",
          className: "dsu-btn",
          onClick: () => {
            context.onDetail(rule);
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
  latch: { live: boolean; seq: number },
  report: (next: RulesReadState) => void,
  t: Translate,
): Promise<void> {
  const seq = latch.seq + 1;
  latch.seq = seq;
  try {
    const reply = await reader.rules();
    if (!latch.live || seq !== latch.seq) {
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
    if (latch.live && seq === latch.seq) {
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
  readonly actionError: string | null;
  readonly loadingMore: boolean;
  readonly openDetail: (rule: RemoteRuleView) => void;
  readonly loadMore: (previous: DetailPage, cursor: number) => void;
  readonly refresh: () => void;
  readonly act: (id: string, action: RuleAction, statement?: string) => Promise<boolean>;
}

/** 读规则库存与证据页；卸载与换读面都会让在途回执作废，库存按固定间隔重读。 */
function useRulesRead(reader: SentinelReader, t: Translate): RulesRead {
  const [state, setState] = useState<RulesReadState>({ kind: "loading" });
  const [detail, setDetail] = useState<RemoteRuleDetail | undefined>(undefined);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const live = useRef(true);
  const detailSeq = useRef(0);
  const latchRef = useRef<{ live: boolean; seq: number }>({ live: true, seq: 0 });
  useEffect(() => {
    const latch: { live: boolean; seq: number } = { live: true, seq: 0 };
    latchRef.current = latch;
    live.current = true;
    setState({ kind: "loading" });
    setDetail(undefined);
    setDetailError(null);
    setActionError(null);
    setLoadingMore(false);
    void readRules(reader, latch, setState, t);
    const timer = setInterval(() => {
      void readRules(reader, latch, setState, t);
    }, RULES_POLL_MS);
    return () => {
      clearInterval(timer);
      latch.live = false;
      live.current = false;
      detailSeq.current += 1;
    };
  }, [reader, t]);
  const refresh = (): void => {
    void readRules(reader, latchRef.current, setState, t);
  };
  const act = async (id: string, action: RuleAction, statement?: string): Promise<boolean> => {
    setActionError(null);
    try {
      const request = statement === undefined ? { id, action } : { id, action, statement };
      const reply = await reader.lessonAction(request);
      if (!live.current) {
        return false;
      }
      if (reply === undefined) {
        setActionError(t("actionUnreadable"));
        return false;
      }
      if (!reply.ok) {
        setActionError(t("actionFailedCode", { code: reply.code }));
        return false;
      }
      refresh();
      return true;
    } catch (error: unknown) {
      const message = errorText(error);
      if (live.current) {
        setActionError(t("actionFailed", { message }));
      }
      return false;
    }
  };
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
  return {
    state,
    detail,
    detailError,
    actionError,
    loadingMore,
    openDetail,
    loadMore,
    refresh,
    act,
  };
}

function RulesBody(props: { readonly t: Translate; readonly reader: SentinelReader }): ReactNode {
  const { t, reader } = props;
  const {
    state,
    detail,
    detailError,
    actionError,
    loadingMore,
    openDetail,
    loadMore,
    refresh,
    act,
  } = useRulesRead(reader, t);
  const [editing, setEditing] = useState<{ readonly id: string; readonly text: string } | null>(
    null,
  );
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const context: RuleRowContext = {
    editing,
    pendingDeleteId,
    onDetail: openDetail,
    onAction: (rule, action): void => {
      if (action === "edit") {
        setEditing({ id: rule.id, text: rule.statement });
        return;
      }
      if (action === "delete") {
        setPendingDeleteId(rule.id);
        return;
      }
      void act(rule.id, action);
    },
    onEditText: (id, text): void => {
      setEditing({ id, text });
    },
    onSaveEdit: (rule, text): void => {
      void (async () => {
        if (await act(rule.id, "edit", text)) {
          setEditing(null);
        }
      })();
    },
    onCancelEdit: (): void => {
      setEditing(null);
    },
    onConfirmDelete: (rule): void => {
      void (async () => {
        if (await act(rule.id, "delete")) {
          setPendingDeleteId(null);
        }
      })();
    },
    onCancelDelete: (): void => {
      setPendingDeleteId(null);
    },
  };
  const rules = state.kind === "loaded" ? state.rules : undefined;
  const rows = (rules ?? []).map((rule) => rowOf(rule, t, context));
  const empty = createElement(EmptyState, null, emptyLabelOf(state, t));
  const actions = createElement(
    "button",
    { type: "button", className: "dsu-btn", "data-field": "rulesRefresh", onClick: refresh },
    t("rulesRefresh"),
  );
  return createElement(
    Section,
    {
      title: t("rulesTitle"),
      hint: t("rulesHint"),
      actions,
      count: rules === undefined ? undefined : String(rules.length),
    },
    createElement(DataTable, {
      columns: columnsOf(t),
      rows,
      empty,
      caption: t("rulesTitle"),
      stickyFirst: true,
    }),
    actionError === null
      ? null
      : createElement("p", { className: "dsu-muted", role: "alert" }, actionError),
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
