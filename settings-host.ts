// sentinel host 半（**设置条目**，profile 条目 id `sentinel-settings`）。

import type { Context, Fiber } from "@deepseek-ai/cordis";
import type { SettingsForms } from "@deepseek-ai/dsh-settings";
import { BUILTIN_BASE, ConfigSchema, isConfigRefs, snapshot } from "./lib/settings-schema.ts";
import { SETTINGS_NS, SETTINGS_READER } from "./lib/settings-names.ts";
import type { ConfigRefs, SentinelSettings } from "./lib/settings-schema.ts";
import type { SettingsReader } from "./lib/settings-read.ts";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { reportRejectedSecretPatterns } from "./lib/guard/secret-pattern-report.ts";

/** 页面策略：本包自带卡片页，关掉宿主的自动生成分页。签名整体取官方成员——
 *  自己抄成 `owner?: unknown` 比官方（`configure(presentation, owner?: Fiber)`，
 *  dsh-settings 的 `configure` 声明）松，传错 owner 编译期抓不到。 */
type SettingsService = Pick<SettingsForms, "configure">;

/** 值取值接口（运行条目经 `ctx.get(SETTINGS_READER)` 取用）。 */
export type { SettingsReader } from "./lib/settings-read.ts";

/** 设置条目的宿主服务（只取类型，不值导入 @deepseek-ai/*：`import type` 会被完全
 *  擦除，产物里仍是裸说明符，由宿主提供实现）。 */
interface SettingsHostCtx {
  settings: SettingsService;
  /** 官方效应面（`interface Context extends Pick<Fiber, 'effect'>`；返回域
   *  `SyncEffect`/`Effect` **不受理 `undefined`**，下面两支工厂都返回官方
   *  `() => void` 形状的 disposer）。 */
  effect: Context["effect"];
  /** configure 的 owner 必须是**本条目**的 fiber；provide 挂在这里、由运行条目跨条目读。 */
  fiber: Fiber;
  /** 官方 provide（`reflect` 声明）：服务名在 Context 的命名空间之外时落
   *  `(name: string, value?: any): () => void` 回退的那一条重载，返回恰是撤册 disposer。 */
  provide: Context["provide"];
  /** 可选服务读取：只用于 provide 前预读同名服务，替身上下文可以不给。 */
  get?: Context["get"];
}

/** 设置条目的宿主服务守卫：只探它真正调用的那几件（configure / provide / effect / fiber）。
 *  谓词只声明 `SettingsHostCtx`：真正证明的只有这几位，把值收窄成完整的
 *  `Context & SettingsHostCtx` 会替类型系统编造没验过的成员。
 *  ⚠ 缺项即抛：cordis 把**本条目**判 FAILED，设置页没了——但运行条目不受影响，
 *  它读不到取值接口就落回内置默认底座（这正是分家的意义）。 */
function isSettingsHost(value: unknown): value is SettingsHostCtx {
  if (!isRecord(value)) {
    return false;
  }
  const { settings, effect, fiber, provide } = value;
  if (typeof effect !== "function" || typeof provide !== "function" || !isRecord(fiber)) {
    return false;
  }
  return isRecord(settings) && typeof settings["configure"] === "function";
}

/** 快照回落只告警一次：设置接口坏掉后每次工具调用都会走到这里，逐次刷屏会盖掉拦截记录。 */
let snapshotFallbackWarned = false;

function warnSnapshotFallbackOnce(error: unknown): void {
  if (snapshotFallbackWarned) {
    return;
  }
  snapshotFallbackWarned = true;
  console.warn(
    "[sentinel] settings snapshot unreadable; falling back to built-in defaults:",
    error,
  );
}

/** 取值接口的保护：被引用的 `get()` 抛错或交回非数组时整份快照回落底座——闸门不能因为
 *  一次设置接口形状漂移而在每次工具调用上抛错。 */
function snapshotOrBase(config: ConfigRefs): SentinelSettings {
  try {
    return snapshot(config);
  } catch (error: unknown) {
    warnSnapshotFallbackOnce(error);
    return BUILTIN_BASE;
  }
}

function NOOP_DISPOSER(): void {
  /* registration failed: nothing to dispose */
}

/** 先看这条目是不是已经有人挂过读数接口；取值面形状不对时按缺席处理。 */
function existingReaderOf(svc: SettingsHostCtx): { readonly value: unknown } {
  let value: unknown;
  if (typeof svc.get === "function") {
    try {
      value = svc.get(SETTINGS_READER);
    } catch (error: unknown) {
      console.warn(`[sentinel] settings reader lookup failed: ${String(error)}`);
      return { value: undefined };
    }
  }
  return { value };
}

/**
 * 装配设置条目：声明页面策略 + 挂出值取值接口。
 * @param ctx 宿主上下文
 * @param config cordis 按 ConfigSchema 校验并补默认后的值（volatile 引用，实时读取即最新值）
 */
export function apply(ctx: Context, config: ConfigRefs): void {
  if (!isSettingsHost(ctx)) {
    throw new Error(
      "[sentinel] settings entry: cordis service surface missing (settings.configure / provide / effect / fiber)",
    );
  }
  if (!isConfigRefs(config)) {
    throw new Error(
      "[sentinel] settings entry: config value face is not a reference surface (every field must carry get())",
    );
  }
  try {
    snapshot(config);
  } catch (error) {
    throw new Error(`[sentinel] settings entry: config values unreadable (${String(error)})`, {
      cause: error,
    });
  }
  const svc: SettingsHostCtx = ctx;
  const reader: SettingsReader = { read: () => snapshotOrBase(config) };
  const existing = existingReaderOf(svc).value;
  if (existing === undefined || existing === null) {
    svc.effect(() => {
      try {
        return svc.provide(SETTINGS_READER, reader);
      } catch (error: unknown) {
        console.warn(`[sentinel] settings reader registration failed: ${String(error)}`);
        return NOOP_DISPOSER;
      }
    }, `${SETTINGS_NS}: value reader`);
  } else {
    console.warn(
      "[sentinel] settings reader is already registered; keeping the existing one and skipping provide",
    );
  }
  svc.effect(
    () => svc.settings.configure({ auto: false }, svc.fiber),
    `${SETTINGS_NS}: page policy`,
  );
  reportRejectedSecretPatterns(config.guardExtraSecretPatterns.get());
}

export { ConfigSchema } from "./lib/settings-schema.ts";
export type { SentinelSettings } from "./lib/settings-schema.ts";

export default {
  inject: ["settings"],
  Config: ConfigSchema,
  apply,
};
