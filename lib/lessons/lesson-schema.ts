// 经验库里落盘的两种行：经验流水（一次发生）与规则卡（一类行为）。
//
// 存储层的形状与线上形状（`rules-shape.ts`，给客户端）有意分开：这里只描述落盘字段，
// 读取时逐字段补默认值，一条漂移记录不该让整张卡或整条流水消失。

import { fieldOf, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import { normalizeSignature } from "./rule-signature.ts";

/** 经验库的 schema 版本：首次打开即按这一版建表。 */
export const LESSON_SCHEMA_VERSION = 2;

/** 证据窗口、证据正文与提炼幂等键的容量上限。 */
export const MAX_EVIDENCE_ENTRIES = 5;
export const MAX_EVIDENCE_DETAIL_CHARS = 400;
export const MAX_DIGEST_KEYS = 32;
/** 规则卡来源标识的上限：每次出现新来源都会追加，不封顶会随运行时长无界膨胀。 */
export const MAX_SOURCES = 32;
/** 提炼幂等键的长度上限：超限的键宁可当作没有，它会被整卡序列化。 */
export const MAX_DIGEST_KEY_CHARS = 128;
/** 模型产出的候选正文上限：正文会进 system prompt，超长只在落库前按码点截断。 */
export const MAX_DIGEST_STATEMENT_CHARS = 4000;

/** 规则卡的五个状态。 */
export type RuleStatus = "candidate" | "armed" | "demoted" | "rejected" | "archived";
/** 规则卡的来源：阈值累积、提炼产出、人工新建。 */
export type RuleOrigin = "threshold" | "lessons-digest" | "manual";
/** 经验的来源标识：开放集，调用方自带。 */
export type LessonSource = string;

/** 一条经验（一次发生）的落盘形状。 */
export interface LessonRecord {
  readonly ts: number;
  readonly source: LessonSource;
  readonly category: string;
  readonly project: string;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly signature: string;
  readonly detail: string;
  readonly evidence?: Readonly<Record<string, unknown>>;
}

/** 一条证据行：同类经验折叠后，原始文件名与命令留在这里供人审。 */
export interface RuleEvidence {
  readonly ts: number;
  readonly source: LessonSource;
  readonly detail: string;
  /** 折叠前的原始签名：只有与键不同才落，避免同一串存两遍。 */
  readonly signature?: string;
  /** 提炼批次幂等键。 */
  readonly digestKey?: string;
}

/** 一张规则卡。 */
export interface RuleCard {
  readonly id: string;
  readonly project: string;
  readonly cwd?: string;
  readonly category: string;
  readonly signature: string;
  readonly statement: string;
  readonly status: RuleStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly armedAt?: number;
  /** 累积确认次数（候选期决定是否升级）。 */
  readonly occurrences: number;
  readonly sources: readonly LessonSource[];
  /** 确认违规的次数：降级判据的分子。 */
  readonly violation: number;
  /** 被遵守的次数：本可出现却未违规，同样进降级判据的分母。 */
  readonly suppressed: number;
  /** 在场次数：只用于展示，永不进降级判据的分母。 */
  readonly samples: number;
  /** 驳回后又复现的次数（决定能否重新成为候选）。 */
  readonly recurrences: number;
  readonly lastSeenAt?: number;
  readonly lastViolationAt?: number;
  readonly lastSuppressedAt?: number;
  readonly evidence: readonly RuleEvidence[];
  readonly digestKeys?: readonly string[];
  readonly origin: RuleOrigin;
}

/** 非空字符串，否则 `undefined`（空串与缺字段在这一层同义）。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function strField(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/** 只认 number 类型：`Number(null)` 与 `Number("")` 都是 0，会把漂移值当成合法的 0。 */
function numField(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

/** 可缺省的数值：缺字段与非法值都回 `null`，与「显式给了 0」区分开。 */
function optionalNum(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 漂移状态退 archived：它既不注入也不再累积度量，是最安全的落点。 */
function statusOf(value: unknown): RuleStatus {
  if (value === "candidate" || value === "armed" || value === "demoted" || value === "rejected") {
    return value;
  }
  return "archived";
}

function originOf(value: unknown): RuleOrigin {
  if (value === "threshold" || value === "lessons-digest" || value === "manual") {
    return value;
  }
  return "threshold";
}

function sourceOf(value: unknown): LessonSource {
  return nonEmptyString(value) ?? "unknown";
}

/** 空串与纯空白都归 `unknown`：空 key 会让不同漂移记录在卡片索引里互相覆盖。 */
function categoryOf(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value : "unknown";
}

/** 来源列表去重并保留最近若干个；非字符串与空白项按 `unknown` 归一。 */
function sourcesOf(value: unknown): readonly LessonSource[] {
  const out: LessonSource[] = [];
  for (const entry of arrayOf(value)) {
    const source = sourceOf(entry);
    const existing = out.indexOf(source);
    if (existing !== -1) {
      out.splice(existing, 1);
    }
    out.push(source);
  }
  return out.slice(-MAX_SOURCES);
}

/** 提炼幂等键：非空且不超过上限。 */
function digestKeyOf(value: unknown): string | undefined {
  const key = nonEmptyString(value)?.trim();
  return key !== undefined && key !== "" && key.length <= MAX_DIGEST_KEY_CHARS ? key : undefined;
}

/** 卡上批次键数组：只收合法键、去重、保留最近若干；空数组不落字段。 */
function digestKeysOf(value: unknown): readonly string[] {
  const out: string[] = [];
  for (const item of arrayOf(value)) {
    const key = digestKeyOf(item);
    if (key !== undefined) {
      // 重复键移到末尾：淘汰的是最久没出现的那个，而非首次出现最早的那个。
      const existing = out.indexOf(key);
      if (existing !== -1) {
        out.splice(existing, 1);
      }
      out.push(key);
    }
  }
  return out.slice(Math.max(0, out.length - MAX_DIGEST_KEYS));
}

function normalizeEvidenceRow(value: unknown): RuleEvidence {
  const ts = numField(fieldOf(value, "ts"), 0);
  const source = sourceOf(fieldOf(value, "source"));
  const detail = strField(fieldOf(value, "detail"), "");
  // 折叠进键的原始签名：非字符串（缺字段/漂移）就当没发生折叠，不写 undefined 键。
  const original = nonEmptyString(fieldOf(value, "signature"));
  const digestKey = digestKeyOf(fieldOf(value, "digestKey"));
  return {
    ts,
    source,
    detail,
    ...(original === undefined ? {} : { signature: original }),
    ...(digestKey === undefined ? {} : { digestKey }),
  };
}

/**
 * 规则卡逐字段归一：只有 `id` 是硬要求（人工动作与度量都按 id 定位），
 * 其余字段一律补默认值——一张缺 `evidence` 的存量卡会让上报热路径永久抛错。
 */
export function normalizeRuleCardRow(value: unknown): RuleCard | null {
  const id = fieldOf(value, "id");
  if (typeof id !== "string" || id === "") {
    return null;
  }
  const armedAt = optionalNum(fieldOf(value, "armedAt"));
  const cwd = nonEmptyString(fieldOf(value, "cwd"));
  const lastSeenAt = optionalNum(fieldOf(value, "lastSeenAt"));
  const lastViolationAt = optionalNum(fieldOf(value, "lastViolationAt"));
  const lastSuppressedAt = optionalNum(fieldOf(value, "lastSuppressedAt"));
  const digestKeys = digestKeysOf(fieldOf(value, "digestKeys"));
  return {
    id,
    project: strField(fieldOf(value, "project"), "default"),
    category: categoryOf(fieldOf(value, "category")),
    signature: normalizeSignature(fieldOf(value, "signature")),
    statement: strField(fieldOf(value, "statement"), ""),
    status: statusOf(fieldOf(value, "status")),
    createdAt: numField(fieldOf(value, "createdAt"), 0),
    updatedAt: numField(fieldOf(value, "updatedAt"), 0),
    occurrences: numField(fieldOf(value, "occurrences"), 0),
    sources: sourcesOf(fieldOf(value, "sources")),
    violation: numField(fieldOf(value, "violation"), 0),
    suppressed: numField(fieldOf(value, "suppressed"), 0),
    samples: numField(fieldOf(value, "samples"), 0),
    recurrences: numField(fieldOf(value, "recurrences"), 0),
    evidence: arrayOf(fieldOf(value, "evidence"))
      .filter((entry): entry is Record<string, unknown> => isRecord(entry))
      .map((entry) => normalizeEvidenceRow(entry)),
    origin: originOf(fieldOf(value, "origin")),
    ...(armedAt === null ? {} : { armedAt }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(lastSeenAt === null ? {} : { lastSeenAt }),
    ...(lastViolationAt === null ? {} : { lastViolationAt }),
    ...(lastSuppressedAt === null ? {} : { lastSuppressedAt }),
    ...(digestKeys.length === 0 ? {} : { digestKeys }),
  };
}

/**
 * 经验行逐字段归一：`category` 与 `signature` 之外的字段漂移不再整行丢弃，
 * 否则一次读取就会把历史经验从管理界面与提炼背景里抹掉。
 */
export function normalizeLessonRow(value: unknown): LessonRecord | null {
  const category = fieldOf(value, "category");
  const signature = fieldOf(value, "signature");
  if (typeof category !== "string" || typeof signature !== "string" || signature.trim() === "") {
    return null;
  }
  const cwd = nonEmptyString(fieldOf(value, "cwd"));
  const sessionId = nonEmptyString(fieldOf(value, "sessionId"));
  const turn = optionalNum(fieldOf(value, "turn"));
  const evidence = fieldOf(value, "evidence");
  return {
    ts: numField(fieldOf(value, "ts"), 0),
    source: sourceOf(fieldOf(value, "source")),
    // 空白 category 会把所有漂移行折进提炼去重的同一个桶，与卡片归一取同款处理。
    category: categoryOf(category),
    project: strField(fieldOf(value, "project"), "default"),
    signature,
    detail: strField(fieldOf(value, "detail"), ""),
    ...(cwd === undefined ? {} : { cwd }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(turn === null ? {} : { turn }),
    ...(isRecord(evidence) ? { evidence } : {}),
  };
}
