// lib/guard/confirm.ts —— 「需确认档」的决定构造：规则键 → **回给模型与弹窗的那两句话**，以及
// 「这条该不该问」的那一步（含每会话的上报去重）。

import { createHash } from "node:crypto";

import { bashVerdictOf } from "./danger-rules.ts";
import type { BashDangerOptions, BashHit, RuleTier } from "./danger-rules.ts";
import type { BashDenialKey, BashVerdict } from "./verdict-types.ts";
import { modeNoteApplies, modeNoteKeyOf, severityResolverOf } from "./mode-policy.ts";
import type { PolicyFacts } from "./mode-policy.ts";
import { lruPut } from "./lru.ts";
import { MESSAGES } from "./messages.ts";
import type { DangerGuardMessages } from "./messages.ts";

/** 一次「需确认」请求的宿主无关形态（host 只把它包成官方 `{ kind: "ask", … }`）。 */
export interface AskRequest {
  /** 命中的规则键（文案与上报都指着它）。 */
  key: BashDenialKey;
  /** 被判定的那条命令原文（上报签名用，来自 `BashHit`）。 */
  command: string;
  /** 当次语言的说明（官方 `reason`：回给模型的那句）。 */
  reason: string;
  /** 全语言的展示文案（官方 `displayReason` 形状：弹窗上给用户看的那句）。 */
  displayReason: { en: string; [locale: string]: string };
}

/**
 * 弹窗上给用户看的逐语言文案：规则文案 + 该档位的说明。
 *
 * 为什么不能只交 `displayReasonOf(key)`：那只含规则文案，于是模型侧看得到档位说明、
 * 用户在弹窗里看不到——同一件事的两头说两套话，而弹窗才是用户做决定的那一处。
 *
 * @param key   命中的规则键。
 * @param facts 档位事实。
 * @returns 每门语言一份「规则文案 + 换行 + 档位说明」。
 */
/** 模型侧那句「规则文案 + 本档位说明」；弹窗文案与它同源（见 `displayReasonWithNote`）。 */
function reasonWithNote(
  key: BashDenialKey,
  facts: PolicyFacts,
  messages: DangerGuardMessages,
): string {
  return modeNoteApplies(facts, key)
    ? `${messages[key]}\n${messages[modeNoteKeyOf(facts)]}`
    : messages[key];
}

const LOCALE_OF_MESSAGES = new WeakMap<DangerGuardMessages, string>(
  Object.entries(MESSAGES).map(([locale, table]) => [table, locale]),
);

function displayReasonWithNote(
  key: BashDenialKey,
  facts: PolicyFacts,
  messages: DangerGuardMessages,
): { en: string; [locale: string]: string } {
  // 档位说明只在**这一档的成因与这条规则有关**时才接：把删除那段话接在 `noVerify` 后面，
  // 等于让用户去考虑一个与本条无关的方面（判据与 `policy-deny` 同一份，见 `NOTE_APPLIES`）。
  const noteKey = modeNoteApplies(facts, key) ? modeNoteKeyOf(facts) : undefined;
  // `en` 用内置表作为后备：即便入参不是内置表，弹窗也不会出现空文案。
  const out: { en: string; [locale: string]: string } = { en: MESSAGES.en[key] };
  for (const [locale, table] of Object.entries(MESSAGES)) {
    out[locale] = noteKey === undefined ? table[key] : `${table[key]}\n${table[noteKey]}`;
  }
  const locale = LOCALE_OF_MESSAGES.get(messages);
  if (locale === undefined) {
    throw new TypeError("messages must be one of the built-in MESSAGES tables");
  }
  // 模型侧那句取自调用点的 `messages`；把它覆盖进同一门语言的槽位，两头逐字同源。
  out[locale] = reasonWithNote(key, facts, messages);
  return out;
}

/**
 * 目标型读取命中的审批请求：`read` / `read_image` / MCP 读工具没有命令原文，`command`
 * 位置交给**被读目标**，去重与经验签名因此仍是「同一件事的同一个键」。
 *
 * 与 {@link askRequestOf} 共用同一份 `reasonWithNote` 与 `displayReasonWithNote`：
 * 任一处改了档位说明的接法，另一处不会静默说另一套话。
 */
export function targetAskRequestOf(
  key: BashDenialKey,
  target: string,
  facts: PolicyFacts,
  messages: DangerGuardMessages,
): AskRequest {
  return {
    key,
    command: target,
    reason: reasonWithNote(key, facts, messages),
    displayReason: displayReasonWithNote(key, facts, messages),
  };
}

/**
 * 这次调用该不该走审批？该的话，两句话分别是什么。
 *
 * @param name    工具名（方言由 `dialectOfTool` 按**调用点身份**给，不从字形猜）。
 * @param args    调用参数（只读 `command`）。
 * @param opts    词表配置 + 调用点的实际处置（与 guard 共用同一份 `bashOptsOf`；其中的
 *                `severityOf` 若由宿主给，应包含沙箱覆盖等逐命中事实）。
 * @param facts   档位事实（宿主读好后传入；缺省处置与档位说明用）。
 * @param messages 当次语言的文案表（宿主在调用点实时获取，本模块不读设置也不自带语言）。
 *   **调用契约**：这份表必须取自本模块的 `MESSAGES`（按对象身份认语言），否则抛
 *   `TypeError`——弹窗的该语言槽位与模型侧的 `reason` 由同一份表产出，不会各说一套。
 * @returns 需要审批时返回请求；`allow`/`deny` 两种结论返回 `undefined`（分别由下游与 guard 统一处理）。
 */
export function askRequestOf(
  name: string | undefined,
  args: Record<string, unknown> | undefined,
  opts: BashDangerOptions | undefined,
  facts: PolicyFacts,
  messages: DangerGuardMessages,
): AskRequest | undefined {
  const base = opts?.severityOf ?? severityResolverOf(facts);
  // 同一个规则键在 `bashVerdictOf` 内部会被反复求值（排序与收工各一次），而它返回的
  // verdict 是重新拼出来的对象。自定义 `severityOf` 允许读逐命中事实，不保证纯函数，
  // 于是出口再求值一次就可能与内部结论错配。按规则键冻结本次处置，内部与出口读同一答案。
  const remembered = new Map<BashDenialKey, RuleTier | "allow">();
  const dispositionOf = (verdict: BashVerdict): RuleTier | "allow" => {
    const known = remembered.get(verdict.key);
    if (known !== undefined) {
      return known;
    }
    const resolved = base(verdict);
    remembered.set(verdict.key, resolved);
    return resolved;
  };
  const hit = bashVerdictOf(name, args, { ...opts, severityOf: dispositionOf });
  let request: AskRequest | undefined;
  if (hit !== undefined && dispositionOf(hit.verdict) === "ask") {
    const { key } = hit.verdict;
    request = {
      key,
      command: hit.command,
      reason: reasonWithNote(key, facts, messages),
      displayReason: displayReasonWithNote(key, facts, messages),
    };
  }
  return request;
}

/**
 * 已经跑过命令扫描的出口：直接按命中结果决定要不要问，不再扫第二遍。
 *
 * @param hit     命令扫描结果（`undefined` = 没有命中，或工具不是 shell 面）。
 * @param opts    调用点的实际处置（与扫描时的 `severityOf` 同一份）。
 * @param facts   档位事实。
 * @param messages 当次语言的文案表。
 * @returns `ask` 档返回审批请求；其余返回 `undefined`。
 */
export function askRequestFromHit(
  hit: BashHit | undefined,
  opts: BashDangerOptions | undefined,
  facts: PolicyFacts,
  messages: DangerGuardMessages,
): AskRequest | undefined {
  if (hit === undefined) {
    return undefined as AskRequest | undefined;
  }
  const base = opts?.severityOf ?? severityResolverOf(facts);
  if (base(hit.verdict) !== "ask") {
    return undefined as AskRequest | undefined;
  }
  const { key } = hit.verdict;
  return {
    key,
    command: hit.command,
    reason: reasonWithNote(key, facts, messages),
    displayReason: displayReasonWithNote(key, facts, messages),
  };
}

/**
 * 这次命中在**本会话里**是否已经上报过（同一规则键 + 同一命令原文）。
 *
 * 为什么要有这一步：模型重试同一串命令是常态，而每次都往经验总线报一条一模一样的证据，
 * 只会破坏那张卡。所以重复的那次不再上报（只在统计里记一格）——**判定与弹卡不变**，
 * 这一层不承担"少问用户一次"的职责。
 *
 * 容量规则：按会话分片、每会话固定上限；分片数也有上限（超出的按插入序淘汰），宿主进程
 * 退出即消失，不写到磁盘。会话结束由宿主调 `drop` 回收分片——那只是提前回收，不是有界的前提。
 */
export class AskDeduper {
  /** 每会话一张键表（插入序保留）；分片数由 `maxSessions` 按插入序淘汰。 */
  private readonly seen = new Map<string, string[]>();

  /** 每会话记住的去重键上限：键是摘要而不是命令原文，所以这一格就是内存上界。 */
  private readonly perSession: number;

  /** 分片数上限：`session/disposed` 是否必然触发不由本类保证，漏调 drop 时靠它回收，
   *  外层 Map 才真正有界（否则会话标识按请求生成时，分片数随请求数无界增长）。 */
  private readonly maxSessions: number;

  /**
   * @param perSession 每会话最多记住的键数，必须是正安全整数。非法值直接拒绝：
   *                   `NaN`/`Infinity` 会让分片永不清空，`0`/负数会让容量语义失真，
   *                   而"有界"正是这张表在长驻宿主里成立的前提。
   * @param maxSessions 最多同时记几个会话的分片，必须是正安全整数；超出的按插入序淘汰
   *                   最旧的分片（丢历史只会让某条命令被再上报一次，可接受的退化）。
   */
  public constructor(perSession = 64, maxSessions = 256) {
    if (!Number.isSafeInteger(perSession) || perSession <= 0) {
      throw new RangeError("perSession 必须是正安全整数");
    }
    if (!Number.isSafeInteger(maxSessions) || maxSessions <= 0) {
      throw new RangeError("maxSessions 必须是正安全整数");
    }
    this.perSession = perSession;
    this.maxSessions = maxSessions;
  }

  /**
   * 记一次命中，回它是不是**本会话第一次出现**（第一次 = 该上报）。
   *
   * 返回值**不控制审批**：调用方仍须照常交回 `{ kind: "ask" }`；它只决定这趟要不要把
   * 同一份证据再塞进经验总线。
   *
   * @param sessionKey 会话标识（缺省时退化成一张共用表：无会话上下文的调用仍然只上报一次）。
   * @param dedupKey   去重键（规则键 + 命令原文的稳定摘要）。
   * @returns 首次出现返回 `true`（该上报）。
   */
  public shouldReport(sessionKey: string | undefined, dedupKey: string): boolean {
    const key = sessionKey ?? "";
    let table = this.seen.get(key);
    if (table === undefined) {
      table = [];
      lruPut(this.seen, key, table, this.maxSessions);
    }
    if (table.includes(dedupKey)) {
      return false;
    }
    if (table.length >= this.perSession) {
      // 只淘汰最旧的一个：整表清空会让刚上报过的键立刻重新算「首次」，突发重复上报。
      table.shift();
    }
    table.push(dedupKey);
    return true;
  }

  /** 丢掉一个会话的分片（`session/disposed` 时调；缺席只是多留一个分片，最多 `perSession` 条）。 */
  public drop(sessionKey: string | undefined): void {
    this.seen.delete(sessionKey ?? "");
  }

  /** 清空（插件重装时归零，与事实门 reset 同一条理由）。 */
  public reset(): void {
    this.seen.clear();
  }
}

/**
 * 去重键：规则键 + 命令原文的稳定摘要。
 *
 * 为什么不是原文本身：命令可以长到判据自己的长度上限，拿原文当 Map 键等于让这条去重表
 * 随模型输入线性涨。摘要只用来判"是不是同一条"，不需要可逆。
 *
 * @param key     规则键。
 * @param command 命令原文。
 * @returns 稳定键。
 */
export function dedupKeyOf(key: string, command: string): string {
  const digest = createHash("sha256").update(command, "utf8").digest("hex");
  return `${key}:${digest}:${command.length}`;
}
