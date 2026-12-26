// lib/settings-read.ts —— **设置值的防御性读取**：把「用户可能手改坏」的那一层统一处理。

import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { BUILTIN_BASE } from "./settings-schema.ts";
import { SETTINGS_READER } from "./settings-names.ts";
import type { SentinelSettings } from "./settings-schema.ts";

/** 设置条目挂出的取值接口形状（`ctx.get(SETTINGS_READER)` 交回 unknown）。
 *
 *  为什么不直接 `ctx.get(SETTINGS_READER).read()`：`get` 的返回域是 `unknown`，而运行条目
 *  与设置条目是**两个条目**——设置条目没装、被 disabled、或因为自己的行 config 越界而 FAILED
 *  时，这个名字读回来是 `undefined`。闸门不能因为设置接口塌了就跟着抛（那样等于 fail-open，
 *  比「设置没生效」严重得多），所以这里收成一处象限守卫。 */
export interface SettingsReader {
  read: () => SentinelSettings;
}

/** 取值接口守卫：与 lessonLoop 总线同款的**函数象限**判据，不经任何类型断言。 */
export function isSettingsReader(value: unknown): value is SettingsReader {
  return isRecord(value) && typeof value["read"] === "function";
}

/**
 * 设置取值接口此刻是否可用（供事件监听在条目卸载竞态里避读）。
 *
 * 设置条目卸载时宿主仍会广播 `settings/document-updated`，而取值接口已随之撤册；
 * 监听方若此时调用 {@link settingsOf} 会按「接口不可用」落一条误导性的回落告警，
 * 并读回内置底座。这里只探接口在不在，不读快照、不告警。
 *
 * @param get 运行条目上的服务读取投影；替身/畸形上下文可以没有。
 * @returns 取值接口形状成立时为 true。
 */
export function settingsReaderAvailable(get: ((name: string) => unknown) | undefined): boolean {
  if (get === undefined) {
    return false;
  }
  try {
    return isSettingsReader(get(SETTINGS_READER));
  } catch {
    return false;
  }
}

/** 单个设置值的形状：数组字段只收字符串数组，数字字段只收有限数，其余按底座同型。 */
function sameShape(base: unknown, value: unknown): boolean {
  if (Array.isArray(base)) {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
  }
  if (typeof base === "number") {
    return typeof value === "number" && Number.isFinite(value);
  }
  return typeof value === typeof base;
}

/** 快照守卫：read() 的返回值在运行期是 unknown，缺键或类型漂移都按不可用回落底座。 */
export function isSettingsValue(value: unknown): value is SentinelSettings {
  return (
    isRecord(value) &&
    Object.entries(BUILTIN_BASE).every(([key, base]) => sameShape(base, value[key]))
  );
}

/** 回落告警只响一次：闸门跑在每次工具调用上，逐次刷屏会把日志冲干净。 */
let settingsFallbackWarned = false;

/** 设置接口不可用时的**一次性**告警。文案点名「拦截照常生效」，否则用户读到「回落默认」
 *  会以为闸门整体下线了。 */
function warnSettingsFallback(cause?: unknown): void {
  if (settingsFallbackWarned) {
    return;
  }
  settingsFallbackWarned = true;
  console.warn(
    "[sentinel] 设置接口（条目 sentinel-settings）不可用，本轮回落内置默认底座；" +
      "危险命令拦截照常生效。修复请查该条目的装配状态（dsh 日志里的 ValidationError）。",
    ...(cause === undefined ? [] : [cause]),
  );
}

/**
 * 一次守卫调用的配置快照：实时读取**另一个条目**（`sentinel-settings`）挂出的取值接口。
 *
 * 这条「分家」是整份设计的承重墙：运行条目**没有** `Config` 键，所以一行越界的 profile
 * 配置只会让设置条目自己的 fiber 失败，杀不掉闸门（见 test/scaffold.test.ts 的第一条用例）。
 *
 * @param get 可选服务读取（运行条目上的 `ctx.get` 投影）。
 * @returns 一次判定用的 plain 设置快照；读不到时回落 `BUILTIN_BASE`。
 */
export function settingsOf(get: ((name: string) => unknown) | undefined): SentinelSettings {
  let raw: unknown;
  try {
    raw = get?.(SETTINGS_READER);
  } catch (error: unknown) {
    warnSettingsFallback(error);
    return BUILTIN_BASE;
  }
  if (!isSettingsReader(raw)) {
    warnSettingsFallback();
    return BUILTIN_BASE;
  }
  try {
    const value: unknown = raw.read();
    if (isSettingsValue(value)) {
      settingsFallbackWarned = false;
      return value;
    }
    warnSettingsFallback();
    return BUILTIN_BASE;
  } catch (error: unknown) {
    warnSettingsFallback(error);
    return BUILTIN_BASE;
  }
}

/** 数组字段的降级告警按**字段**去重：逐次刷屏会把日志冲干净，而所有字段共用一个开关时，
 *  一个字段坏过之后其余字段的降级就完全静默。 */
const warnedArrayFields = new Set<string>();

/** 某个字段的一次性降级告警；文案点名字段，用户才知道该修哪一项。 */
function warnArrayOnce(field: string, detail: string): void {
  if (warnedArrayFields.has(field)) {
    return;
  }
  warnedArrayFields.add(field);
  console.warn(`[sentinel] settings 数组字段 ${field} ${detail}`);
}

/** 值的可读描述，专供降级告警点名用。
 *
 *  为什么不直接 `String(value)`：`value` 是 `unknown`，对任意对象调 `String()` 会得到
 *  `[object Object]`（oxlint 的 `no-base-to-string` 报的正是这一条），而告警里出现
 *  `不是正整数（[object Object]）` 对用户毫无信息量。这里只对**原始标量**做字符串化，
 *  容器与函数一律给形状摘要——告警要回答的是「你配的那一格长什么样」，不是它的内容。 */
function describeValue(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value === null) {
    return "null";
  }
  return typeof value;
}
/**
 * settings 数组字段收窄：`unknown[]` → `string[]`（非数组 → `undefined`，由调用方回落 base）。
 * 低危可观测：非数组与数组里混入非字符串项都会按字段一次性告警 —— 「配了没生效」不能无迹可循。
 *
 * ⚠ 语义上最容易读错的一处：**有项被丢掉、且一项都没留下时返回 `undefined`（= 没配）**，
 * 不是 `[]`（= 一个都不要）。两者在这份配置里是反的：`undefined` 让调用方用内置默认值
 * （名单不缩、词表不空），`[]` 是「一个都不要」（例如 `guardExtraSecretPatterns: []` 就等于
 * 一条自定义密钥模式都不加）。把「配坏了」读成「配成空」会让闸门从收紧翻成放开，
 * 而这正是本函数要防的那一类。真的给了 `[]` 时走的是显式清空那条。
 *
 * @param value 原始值。
 * @param field 设置键名（告警点名与去重粒度）。
 */
export function strArray(value: unknown, field: string): string[] | undefined {
  let out: string[] | undefined;
  if (Array.isArray(value)) {
    const valid = value.filter((item): item is string => typeof item === "string");
    const kept = valid.length === value.length;
    if (!kept) {
      warnArrayOnce(field, `含 ${String(value.length - valid.length)} 个非字符串项，已忽略`);
    }
    out = kept || valid.length > 0 ? valid : undefined;
  } else if (value !== undefined) {
    warnArrayOnce(field, `不是数组（${describeValue(value)}），已按未配置处理`);
  }
  return out;
}
