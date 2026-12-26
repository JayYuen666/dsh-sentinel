// src/pages/overview.ts —— 总览：四段读数、让出说明与官方恢复队列。

import { createElement, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Badge,
  DataTable,
  EmptyState,
  KpiGrid,
  KpiTile,
  Section,
  StatusBar,
  errorText,
} from "@jayyuen66/dsh-plugin-shared/client";
import type { DataTableColumn, DataTableRow } from "@jayyuen66/dsh-plugin-shared/client";
import type {
  SessionAutoResumeItem,
  SessionAutoResumeView,
} from "@deepseek-ai/dsh-session-auto-resume/types";
import type { SentinelStateView, SentinelStatsView } from "../../lib/remote/schema.ts";
import type { SentinelReader } from "../remote.ts";
import type { Translate, UiMessages } from "../ui-messages.ts";

/** 恢复队列里一条会话的状态词到文案键；不认识的状态显式画成「未知状态」。 */
function restoreStatusKeyOf(status: string): keyof UiMessages {
  switch (status) {
    case "awaiting-decision": {
      return "restoreStatusAwaiting";
    }
    case "queued": {
      return "restoreStatusQueued";
    }
    case "resuming": {
      return "restoreStatusResuming";
    }
    case "resumed": {
      return "restoreStatusResumed";
    }
    case "failed": {
      return "restoreStatusFailed";
    }
    default: {
      return "restoreStatusUnknown";
    }
  }
}

/** 读数区：四段数字与最终工具结果；没有数据时整块退成一句说明。 */
function readingsOf(state: SentinelStateView, t: Translate): ReactNode {
  return createElement(
    KpiGrid,
    null,
    createElement(KpiTile, { label: t("kpiGuardDenied"), value: String(state.guard.denied) }),
    createElement(KpiTile, { label: t("kpiGateRuns"), value: String(state.gate.runs) }),
    createElement(KpiTile, { label: t("kpiGateFails"), value: String(state.gate.fails) }),
    createElement(KpiTile, {
      label: t("kpiRescueResumes"),
      value: String(state.rescue.resumptions),
    }),
    createElement(KpiTile, {
      label: t("kpiRescueContinues"),
      value: String(state.rescue.maxTokensContinues),
    }),
    createElement(KpiTile, {
      label: t("kpiRescueReasks"),
      value: String(state.rescue.reasks),
    }),
    createElement(KpiTile, { label: t("kpiLessonsArmed"), value: String(state.lessons.armed) }),
    createElement(KpiTile, {
      label: t("kpiLessonsInjected"),
      value: String(state.lessons.injected),
    }),
    createElement(KpiTile, {
      label: t("kpiResultsTotal"),
      value: String(state.results.total),
    }),
    createElement(KpiTile, {
      label: t("kpiResultsSucceeded"),
      value: String(state.results.succeeded),
    }),
    createElement(KpiTile, {
      label: t("kpiResultsFailed"),
      value: String(state.results.failed),
    }),
  );
}

/** 最近一次手动门禁的一句话：未跑过、运行中或落定的通过/未通过，失败时带首个未过的命令。 */
function manualGateTextOf(last: SentinelStateView["gate"]["lastManual"], t: Translate): string {
  if (last === null) {
    return t("manualGateLine", { state: t("manualGateNone") });
  }
  let state = t("manualGateFailed");
  if (last.state === "running") {
    state = t("manualGateRunning");
  } else if (last.state === "passed") {
    state = t("manualGatePassed");
  } else if (last.problem === "not-run") {
    state = t("manualGateNotRun");
  }
  return last.command === undefined
    ? t("manualGateLine", { state })
    : t("manualGateWithCommand", { state, command: last.command });
}

function manualGateItemsOf(state: SentinelStateView, t: Translate): readonly string[] {
  return [manualGateTextOf(state.gate.lastManual, t)];
}

/** 读数区的一整块：还没有回执时画一句「读取中」。 */
function readingsBlock(
  state: SentinelStateView | undefined,
  t: Translate,
  mounted: boolean,
): ReactNode {
  if (state !== undefined) {
    return readingsOf(state, t);
  }
  return createElement(EmptyState, null, mounted ? t("loadingLabel") : t("statsUnavailable"));
}

/** 让出段的正文：一个徽标一段，空表给一句说明。 */
function yieldedBlock(yielded: readonly string[], t: Translate): ReactNode {
  if (yielded.length === 0) {
    return createElement(EmptyState, null, t("yieldedNone"));
  }
  return createElement(
    "div",
    { className: "dsu-row" },
    yielded.map((segment) => createElement(Badge, { key: segment, tone: "warn" }, segment)),
  );
}

/** 恢复队列的列定义。 */
function restoreColumnsOf(t: Translate): readonly DataTableColumn[] {
  return [
    { key: "session", label: t("colSession"), mono: true, width: "18rem" },
    { key: "status", label: t("colRestoreStatus"), width: "9rem" },
    { key: "error", label: t("colRestoreError"), ellipsis: true },
  ];
}

/** 队列里一条会话的表格行；`title` 有就压在会话号前面。 */
function restoreRowOf(item: SessionAutoResumeItem, t: Translate): DataTableRow {
  return {
    key: item.sessionId,
    cells: [
      item.title === undefined ? item.sessionId : `${item.title} · ${item.sessionId}`,
      t(restoreStatusKeyOf(item.status)),
      item.error ?? "",
    ],
  };
}

/** 上一次运行是否正常结束：官方按 `previousRun` 一档告知，读面上只翻一句人话。 */
function previousRunText(view: SessionAutoResumeView | undefined, t: Translate): string {
  if (view === undefined) {
    return t("restoreUnavailable");
  }
  return view.previousRun === "settled"
    ? t("restorePreviousSettled")
    : t("restorePreviousUnsettled");
}

/** 读一次四段计数；回执回来时页面可能已经卸载，`state.live` 是那条护栏。
 *
 *  读失败交给 `onError`：读数缺席与读数报错在页面上是两句不同的话，静默留白说不清是哪一种。 */
async function readState(
  reader: SentinelReader | undefined,
  state: { live: boolean },
  setState: (next: SentinelStateView) => void,
  onError: (message: string) => void,
  unavailable: string,
): Promise<void> {
  if (reader === undefined) {
    return;
  }
  try {
    const next = await reader.state();
    if (!state.live) {
      return;
    }
    if (next === undefined) {
      onError(unavailable);
      return;
    }
    setState(next);
  } catch (error: unknown) {
    const message = errorText(error);
    if (state.live) {
      onError(message);
    }
  }
}

type LessonStock = SentinelStatsView["lessons"];

/** 读一次经验库的持久化规则库存；与进程内读数分开落定，库存失败不遮住四段计数。 */
async function readStock(
  reader: SentinelReader | undefined,
  state: { live: boolean },
  setStock: (next: LessonStock) => void,
  onError: (message: string) => void,
  t: Translate,
): Promise<void> {
  if (reader === undefined) {
    return;
  }
  try {
    const next = await reader.stats();
    if (!state.live) {
      return;
    }
    if (next === undefined) {
      onError(t("stockUnavailable"));
      return;
    }
    setStock(next.lessons);
  } catch (error: unknown) {
    // gates-allow: [silent-catch] 库存读取失败已转成页面提示，返回值本身不需要异常出口。
    if (state.live) {
      onError(t("stockFailed", { message: errorText(error) }));
    }
  }
}

/** 规则库存区：持久化状态分布与经验流水条数，读取中与失败各自成句。 */
function stockBlock(
  stock: LessonStock | undefined,
  stockError: string | null,
  t: Translate,
  mounted: boolean,
): ReactNode {
  if (stock !== undefined) {
    const countOf = (status: string): string => String(stock.rules[status] ?? 0);
    return createElement(
      KpiGrid,
      null,
      createElement(KpiTile, { label: t("stockArmed"), value: countOf("armed") }),
      createElement(KpiTile, { label: t("stockCandidate"), value: countOf("candidate") }),
      createElement(KpiTile, { label: t("stockDemoted"), value: countOf("demoted") }),
      createElement(KpiTile, { label: t("stockRejected"), value: countOf("rejected") }),
      createElement(KpiTile, { label: t("stockArchived"), value: countOf("archived") }),
      createElement(KpiTile, { label: t("stockLessons"), value: String(stock.count) }),
    );
  }
  if (stockError !== null) {
    return createElement("p", { className: "dsu-muted", role: "alert" }, stockError);
  }
  return createElement(EmptyState, null, mounted ? t("loadingLabel") : t("statsUnavailable"));
}

/** 两条失败通道（裁决被拒、视图流断了）合成一行提示；都没有就不画。 */
function failureOf(error: string | null, streamError: string | null): ReactNode {
  const shown = error ?? streamError;
  return shown === null
    ? null
    : createElement("p", { className: "dsu-muted", role: "alert" }, shown);
}

/** 官方恢复队列：订阅整帧视图并转发裁决。服务缺席时只画一句说明。 */
function RestoreSection(props: {
  readonly t: Translate;
  readonly reader: SentinelReader | undefined;
}): ReactNode {
  const { t, reader } = props;
  const [view, setView] = useState<SessionAutoResumeView | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const inFlight = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    setView(undefined);
    setStreamError(null);
    setUnavailable(false);
    const stop = reader?.watch(setView, setStreamError, () => {
      if (live.current) {
        setUnavailable(true);
      }
    });
    return () => {
      live.current = false;
      stop?.();
    };
  }, [reader]);
  if (reader === undefined || unavailable) {
    return createElement(
      Section,
      { title: t("restoreTitle") },
      createElement(EmptyState, null, t("restoreUnavailable")),
    );
  }
  const decide = (next: { resume: string[]; dismiss: string[] }): void => {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setDeciding(true);
    setError(null);
    void (async () => {
      try {
        const reply = await reader.decide(next);
        if (!live.current) {
          return;
        }
        if (reply === undefined) {
          setError(t("restoreUnreadable"));
        } else if (!reply.ok) {
          setError(t("restoreRefusedCode", { code: reply.code }));
        }
      } catch (error_: unknown) {
        const message = errorText(error_);
        if (live.current) {
          setError(t("restoreFailed", { message }));
        }
      } finally {
        inFlight.current = false;
        if (live.current) {
          setDeciding(false);
        }
      }
    })();
  };
  const items = view?.items ?? [];
  const pending = items.filter((item) => item.status === "awaiting-decision");
  const empty = createElement(EmptyState, null, t("restoreEmpty"));
  const actions =
    pending.length === 0
      ? null
      : createElement(
          "div",
          { className: "dsu-row" },
          createElement(
            "button",
            {
              type: "button",
              className: "dsu-btn",
              disabled: deciding,
              onClick: () => {
                decide({ resume: pending.map((item) => item.sessionId), dismiss: [] });
              },
            },
            t("restoreResumeLabel"),
          ),
          createElement(
            "button",
            {
              type: "button",
              className: "dsu-btn",
              disabled: deciding,
              onClick: () => {
                decide({ resume: [], dismiss: pending.map((item) => item.sessionId) });
              },
            },
            t("restoreDismissLabel"),
          ),
        );
  return createElement(
    Section,
    { title: t("restoreTitle"), hint: t("restoreHint"), actions },
    createElement(StatusBar, { items: [previousRunText(view, t)] }),
    createElement(DataTable, {
      columns: restoreColumnsOf(t),
      rows: items.map((item) => restoreRowOf(item, t)),
      empty,
      caption: t("restoreTitle"),
      stickyFirst: true,
    }),
    failureOf(error, streamError),
  );
}

/** 总览页：读数、让出的段、官方恢复队列。 */
export function OverviewPage(props: {
  readonly t: Translate;
  readonly reader: SentinelReader | undefined;
}): ReactNode {
  const { t, reader } = props;
  const [state, setState] = useState<SentinelStateView | undefined>(undefined);
  const [readError, setReadError] = useState<string | null>(null);
  const [stock, setStock] = useState<LessonStock | undefined>(undefined);
  const [stockError, setStockError] = useState<string | null>(null);
  useEffect(() => {
    const latch: { live: boolean } = { live: true };
    setState(undefined);
    setReadError(null);
    setStock(undefined);
    setStockError(null);
    void readState(reader, latch, setState, setReadError, t("statsUnavailable"));
    void readStock(reader, latch, setStock, setStockError, t);
    return () => {
      latch.live = false;
    };
  }, [reader, t]);
  const yielded = state?.yielded ?? [];
  const gateBar =
    state === undefined ? null : createElement(StatusBar, { items: manualGateItemsOf(state, t) });
  return createElement(
    "div",
    null,
    createElement(
      Section,
      { title: t("overviewTitle"), hint: t("overviewHint") },
      readingsBlock(state, t, reader !== undefined),
      gateBar,
    ),
    createElement(
      Section,
      { title: t("stockTitle"), hint: t("stockHint") },
      stockBlock(stock, stockError, t, reader !== undefined),
    ),
    createElement(
      Section,
      { title: t("yieldedTitle"), hint: t("yieldedHint"), count: String(yielded.length) },
      yieldedBlock(yielded, t),
    ),
    readError === null
      ? null
      : createElement(
          "p",
          { className: "dsu-muted", role: "alert" },
          t("statsFailed", { message: readError }),
        ),
    createElement(RestoreSection, { t, reader }),
  );
}
