// src/pages/shared.ts —— 五页共用的设置卡外壳：草稿层、保存回路、字段工厂。
//
// 每一页只声明自己那一组键（`fields`），保存也只提交这些键：分区边界是**行为**保证，
// 不只是视觉分组——写进宿主的入参就是这一页 touched 的差异集。

import { createElement, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import {
  CardForm,
  ListField,
  NumberField,
  SaveBar,
  TextField,
  ToggleField,
  asDisplayText,
  diffTouched,
  errorText,
  useCardDraft,
} from "@jayyuen66/dsh-plugin-shared/client";
import { boundsOf } from "../../lib/settings-bounds.ts";
import type { SentinelSettings } from "../../lib/settings-schema.ts";
import type { SentinelReader } from "../remote.ts";
import type { Translate, UI_MESSAGES } from "../ui-messages.ts";

/* ── 宿主给的写面 ── */

/** 一格的读者（`useSyncExternalStore` 的 `getSnapshot`）。 */
export interface FormSnapshot {
  readonly status: "loading" | "ready" | "unavailable";
  readonly writable: boolean;
  readonly value: Readonly<Record<string, unknown>>;
  readonly revision: number | undefined;
}

/** 官方 `ConfigForm` 在本包用到的那几位（`ctx.configForms.get(entryId)` 交回的东西）。 */
export interface ConfigScope {
  readonly getSnapshot: () => FormSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly set: (field: string, value: unknown) => Promise<boolean>;
  readonly unset: (field: string) => Promise<boolean>;
}

/** 本页要写进宿主的键：草稿差异集与白名单的交集。
 *
 *  分区边界是行为保证而不是视觉分组：别的页改动过、但属于别页白名单的键，这里一律不提交。
 */
export function pageKeys(
  touched: Readonly<Record<string, unknown>>,
  value: Readonly<Record<string, unknown>>,
  fields: readonly string[],
): readonly string[] {
  return diffTouched(touched, value).filter((key) => fields.includes(key));
}

/** 一页拿到的全部外部依赖。 */
export interface PageProps {
  readonly t: Translate;
  readonly scope: ConfigScope;
}

/* ── 字段分组：哪个键用哪种控件 ── */

type FieldKind = "boolean" | "string" | "list" | "number";

/** 每一个设置键用哪种控件：表与 schema 的键面同源，漏登记一位会在类型层报出来。 */
const FIELD_KIND = {
  guardEnabled: "boolean",
  guardJudgeStats: "boolean",
  guardExtraSecretPatterns: "list",
  gateEnabled: "boolean",
  gateMaxInjectsPerTurn: "number",
  gateBudgetMs: "number",
  gatePnpmScripts: "string",
  gateSecurityAudit: "boolean",
  maxRootDepth: "number",
  gateStdoutMaxBytes: "number",
  rescueEnabled: "boolean",
  rescueProviderExcludes: "list",
  rescueResumeDelayMs: "number",
  rescueResumeCooldownMs: "number",
  rescueMaxResumes: "number",
  rescueChainResumeDelayMs: "number",
  rescueContinueDelayMs: "number",
  rescueContinueCooldownMs: "number",
  rescueMaxContinues: "number",
  rescueResumeOnOpenTodos: "boolean",
  rescueUnfinishedDelayMs: "number",
  rescueUnfinishedCooldownMs: "number",
  rescueMaxUnfinished: "number",
  rescueUnfinishedSteerMode: "boolean",
  lessonsEnabled: "boolean",
  lessonsReportEnabled: "boolean",
  lessonsInjectEnabled: "boolean",
  lessonsSectionEnabled: "boolean",
  lessonsPromoteThreshold: "number",
  lessonsDemoteThreshold: "number",
  lessonsDemoteMinSamples: "number",
  lessonsDemoteRatio: "number",
  lessonsDecayDays: "number",
  lessonsReviveThreshold: "number",
  lessonsMaxLessonsBytes: "number",
  lessonsMaxStatementChars: "number",
  lessonsEvidencePageSize: "number",
  digestTimeoutMs: "number",
  decayIntervalMs: "number",
  maxInjectedRules: "number",
} as const satisfies Readonly<Record<SettingsField, FieldKind>>;

/** 本包字典的键面：字段文案键由下面的两个前缀函数拼出来，拼不出不带类型断言的 `t` 入参。 */
type UiKey = keyof typeof UI_MESSAGES.zh;

/** 设置键：以设置 schema 的键面为准，页面白名单用它、字段文案表也用它。 */
export type SettingsField = keyof SentinelSettings;

/** 每一个设置键的文案键。表是穷尽的：schema 多一位、少一位都会在类型层报出来。 */
const FIELD_LABEL: Readonly<Record<SettingsField, UiKey>> = {
  guardEnabled: "f_guardEnabled",
  guardJudgeStats: "f_guardJudgeStats",
  guardExtraSecretPatterns: "f_guardExtraSecretPatterns",
  gateEnabled: "f_gateEnabled",
  gateMaxInjectsPerTurn: "f_gateMaxInjectsPerTurn",
  gateBudgetMs: "f_gateBudgetMs",
  gatePnpmScripts: "f_gatePnpmScripts",
  gateSecurityAudit: "f_gateSecurityAudit",
  maxRootDepth: "f_maxRootDepth",
  gateStdoutMaxBytes: "f_gateStdoutMaxBytes",
  rescueEnabled: "f_rescueEnabled",
  rescueProviderExcludes: "f_rescueProviderExcludes",
  rescueResumeDelayMs: "f_rescueResumeDelayMs",
  rescueResumeCooldownMs: "f_rescueResumeCooldownMs",
  rescueMaxResumes: "f_rescueMaxResumes",
  rescueChainResumeDelayMs: "f_rescueChainResumeDelayMs",
  rescueContinueDelayMs: "f_rescueContinueDelayMs",
  rescueContinueCooldownMs: "f_rescueContinueCooldownMs",
  rescueMaxContinues: "f_rescueMaxContinues",
  rescueResumeOnOpenTodos: "f_rescueResumeOnOpenTodos",
  rescueUnfinishedDelayMs: "f_rescueUnfinishedDelayMs",
  rescueUnfinishedCooldownMs: "f_rescueUnfinishedCooldownMs",
  rescueMaxUnfinished: "f_rescueMaxUnfinished",
  rescueUnfinishedSteerMode: "f_rescueUnfinishedSteerMode",
  lessonsEnabled: "f_lessonsEnabled",
  lessonsReportEnabled: "f_lessonsReportEnabled",
  lessonsInjectEnabled: "f_lessonsInjectEnabled",
  lessonsSectionEnabled: "f_lessonsSectionEnabled",
  lessonsPromoteThreshold: "f_lessonsPromoteThreshold",
  lessonsDemoteThreshold: "f_lessonsDemoteThreshold",
  lessonsDemoteMinSamples: "f_lessonsDemoteMinSamples",
  lessonsDemoteRatio: "f_lessonsDemoteRatio",
  lessonsDecayDays: "f_lessonsDecayDays",
  lessonsReviveThreshold: "f_lessonsReviveThreshold",
  lessonsMaxLessonsBytes: "f_lessonsMaxLessonsBytes",
  lessonsMaxStatementChars: "f_lessonsMaxStatementChars",
  lessonsEvidencePageSize: "f_lessonsEvidencePageSize",
  digestTimeoutMs: "f_digestTimeoutMs",
  decayIntervalMs: "f_decayIntervalMs",
  maxInjectedRules: "f_maxInjectedRules",
};

/** 只有少数几个键值得补一条说明；其余用空串让提示位不占版面。 */
const FIELD_HINT: Readonly<Partial<Record<SettingsField, UiKey>>> = {
  guardExtraSecretPatterns: "h_guardExtraSecretPatterns",
  gatePnpmScripts: "h_gatePnpmScripts",
  rescueUnfinishedSteerMode: "h_rescueUnfinishedSteerMode",
  lessonsDemoteRatio: "h_lessonsDemoteRatio",
  lessonsMaxLessonsBytes: "h_lessonsMaxLessonsBytes",
};

/** 字段的标签文案。 */
export function labelKeyOf(field: SettingsField): UiKey {
  return FIELD_LABEL[field];
}

/** 部署值的运行期读面：宿主只投影 volatile 设置项，非 volatile 的部署值只能经数据面 state 读回。 */
export function useDeployment(
  reader: SentinelReader | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const [value, setValue] = useState<Readonly<Record<string, unknown>> | undefined>(undefined);
  useEffect(() => {
    setValue(undefined);
    const latch: { live: boolean } = { live: true };
    if (reader !== undefined) {
      void (async () => {
        try {
          const state = await reader.state();
          if (latch.live) {
            setValue(state?.deployment);
          }
        } catch {
          // gates-allow: [silent-catch] 部署值只是只读展示：读不到保持破折号，数据面告警由总览页呈现。
          if (latch.live) {
            setValue(undefined);
          }
        }
      })();
    }
    return () => {
      latch.live = false;
    };
  }, [reader]);
  return value;
}

/** 部署值的只读读面：键名走字段文案，值按显示口径转文本，缺席写一个破折号。 */
export function deploymentItems(
  t: Translate,
  value: Readonly<Record<string, unknown>>,
  fields: readonly SettingsField[],
): readonly string[] {
  return fields.map((field) => {
    const shown = asDisplayText(value[field]);
    return `${t(labelKeyOf(field))}: ${shown === "" ? "-" : shown}`;
  });
}

/** 字段的补充说明键；没有说明时是 undefined。 */
export function hintKeyOf(field: SettingsField): UiKey | undefined {
  return FIELD_HINT[field];
}

/** 一格的渲染输入。 */
interface FieldInput {
  readonly t: Translate;
  readonly field: SettingsField;
  readonly value: unknown;
  readonly disabled: boolean;
  readonly resetToken: number;
  readonly onChange: (next: unknown) => void;
  readonly onInvalidChange: (field: string, invalid: boolean) => void;
}

/** 按设置键的类型选控件：布尔是开关，数组是列表，字符串是文本框，其余按数字档渲染。 */
function fieldOf(input: FieldInput): ReactNode {
  const { t, field, disabled } = input;
  const shared = { key: field, field, label: t(labelKeyOf(field)), disabled };
  const hintKey = hintKeyOf(field);
  const hint = hintKey === undefined ? {} : { hint: t(hintKey) };
  const kind = FIELD_KIND[field];
  if (kind === "boolean") {
    return createElement(ToggleField, {
      ...shared,
      ...hint,
      checked: input.value === true,
      onChange: (next: boolean) => {
        input.onChange(next);
      },
    });
  }
  if (kind === "list") {
    return createElement(ListField, {
      ...shared,
      ...hint,
      separator: "newline",
      value: Array.isArray(input.value) ? input.value.map(String) : [],
      onChange: input.onChange,
    });
  }
  if (kind === "string") {
    return createElement(TextField, {
      ...shared,
      ...hint,
      value: typeof input.value === "string" ? input.value : "",
      onChange: input.onChange,
    });
  }
  const bounds = boundsOf(field);
  return createElement(NumberField, {
    ...shared,
    ...hint,
    value: typeof input.value === "number" ? input.value : undefined,
    ...bounds,
    invalidHint: t("invalidFields"),
    resetToken: input.resetToken,
    onInvalidChange: (invalid: boolean) => {
      input.onInvalidChange(field, invalid);
    },
    onChange: input.onChange,
  });
}

/* ── 保存回路 ── */

/** 一次保存要写入的键与它们的值。 */
interface SaveInput {
  readonly scope: ConfigScope;
  readonly keys: readonly string[];
  readonly touched: Readonly<Record<string, unknown>>;
  readonly t: Translate;
  readonly setBusy: (busy: boolean) => void;
  readonly setError: (message: string | null) => void;
  readonly setTouched: Dispatch<SetStateAction<Record<string, unknown>>>;
}

/** 逐键串行写：并发写会让同一份表单的 revision 互相踩。 */
async function writeKeys(input: SaveInput): Promise<void> {
  const { scope, keys, touched, t, setBusy, setError, setTouched } = input;
  const written = new Set<string>();
  // 保存期间用户可能又改了同一格：只有与已写入值相同的草稿才清掉。
  const clearWritten = (): void => {
    setTouched((prev) => {
      const rest: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (!(written.has(key) && Object.is(value, touched[key]))) {
          rest[key] = value;
        }
      }
      return rest;
    });
  };
  try {
    for (const key of keys) {
      const value = touched[key];
      // oxlint-disable-next-line eslint/no-await-in-loop -- 逐键串行：并发写会让同一份表单的 revision 互相踩
      const accepted = await (value === undefined ? scope.unset(key) : scope.set(key, value));
      if (!accepted) {
        setBusy(false);
        setError(t("saveRejected"));
        clearWritten();
        return;
      }
      written.add(key);
    }
    setBusy(false);
    clearWritten();
  } catch (error) {
    setBusy(false);
    setError(t("saveFailed", { message: errorText(error) }));
    clearWritten();
  }
}

/* ── 页面外壳 ── */

/** 五页共用的卡片：`fields` 是本页负责的设置键（顺序即渲染顺序）。 */
export function SettingsPage(
  props: PageProps & { readonly fields: readonly SettingsField[] },
): ReactNode {
  const { t, scope, fields } = props;
  const snapshot = useSyncExternalStore(scope.subscribe, scope.getSnapshot, scope.getSnapshot);
  const { value } = snapshot;
  const draft = useCardDraft(value);
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [invalidFields, setInvalidFields] = useState<ReadonlySet<string>>(new Set());
  const keys = useMemo(
    () => pageKeys(draft.touched, value, fields),
    [draft.touched, value, fields],
  );
  const blocked = invalidFields.size > 0;
  const dirtyCount = keys.length;
  const dirtyCountText = String(dirtyCount);
  const save = (): void => {
    if (keys.length === 0 || blocked || busy) {
      return;
    }
    setBusy(true);
    setSaveError(null);
    void writeKeys({
      scope,
      keys,
      touched: draft.touched,
      t,
      setBusy,
      setError: setSaveError,
      setTouched: draft.setTouched,
    });
  };
  if (snapshot.status === "loading") {
    return createElement(
      CardForm,
      null,
      createElement("p", { className: "dsu-muted" }, t("formLoading")),
    );
  }
  if (snapshot.status === "unavailable") {
    return createElement(
      CardForm,
      null,
      createElement("p", { className: "dsu-muted" }, t("formUnavailable")),
    );
  }
  return createElement(
    CardForm,
    null,
    createElement(
      "div",
      { className: "dsu-grid" },
      fields.map((field) =>
        fieldOf({
          t,
          field,
          value: draft.eff(field),
          disabled: !snapshot.writable,
          resetToken: draft.invalid.resetToken,
          onChange: (next: unknown) => {
            draft.setField(field, next);
            setSaveError(null);
          },
          onInvalidChange: (name: string, invalid: boolean) => {
            setInvalidFields((prev) => {
              const next = new Set(prev);
              if (invalid) {
                next.add(name);
              } else {
                next.delete(name);
              }
              return next;
            });
          },
        }),
      ),
    ),
    createElement(SaveBar, {
      dirty: dirtyCount > 0,
      busy,
      writable: snapshot.writable,
      error: saveError ?? (blocked ? t("invalidFields") : null),
      blocked,
      saveLabel: t("saveLabel"),
      savingLabel: t("savingLabel"),
      revertLabel: t("revertLabel"),
      dirtyLabel: t("dirtyLabel", { count: dirtyCountText }),
      cleanLabel: t("cleanLabel"),
      readOnlyLabel: t("readOnlyLabel"),
      onSave: save,
      onDiscard: () => {
        draft.discard();
        setSaveError(null);
        setInvalidFields(new Set());
      },
    }),
  );
}
