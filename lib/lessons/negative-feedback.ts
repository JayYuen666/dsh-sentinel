// 从会话事件流投影出人工差评：feedback 三事件归并成当前态。
//
// 差评正文全量保留、不截断：它是用户手打的原文，在进提炼提示之前不该被本模块裁剪。
// 已撤回或改成好评的槽位一律不算负面信号。
import { fieldOf } from "@jayyuen66/dsh-plugin-shared/tool";

/** 一条人工差评（kind 区分消息差评与会话备注）。 */
export interface NegativeFeedback {
  readonly messageId?: string;
  readonly note: string;
  readonly category?: string;
  readonly kind: "message" | "session";
}

let fallbackSeq = 0;

/** 无法序列化的载荷要给一个不重复的替身：同一个 `[object Object]` 会让不同条目折进同一槽位。 */
function fallbackText(value: unknown): string {
  fallbackSeq += 1;
  return `${Object.prototype.toString.call(value)}#${fallbackSeq}`;
}

/**
 * 差评正文归一：字段缺省退空串；类型漂移退原始载荷的可读序列化。
 *
 * 人工输入不许凭空消失成一条空 note。JSON 序列化必须做保护：循环引用、内嵌 BigInt、
 * 自带抛错的 toJSON 都会让 stringify 直接抛，整条投影不能因为这些漂移载荷失败。
 */
function noteText(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  const scalar =
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    typeof value === "symbol" ||
    typeof value === "function";
  if (scalar) {
    return String(value);
  }
  // toJSON 返回 undefined 时 stringify 的运行时返回值是 undefined，类型声明上看不出这一条，
  // 所以按类型收窄而不是用 ?? 判空。
  try {
    const text: string | undefined = JSON.stringify(value);
    return typeof text === "string" ? text : fallbackText(value);
  } catch {
    return fallbackText(value);
  }
}

/** 消息差评投影：put 载荷即改后的完整当前值。 */
function messageFeedback(item: unknown): NegativeFeedback {
  const messageId = fieldOf(item, "messageId");
  const note = fieldOf(item, "note");
  const category = fieldOf(item, "category");
  return {
    ...(typeof messageId === "string" ? { messageId } : {}),
    note: noteText(note),
    ...(typeof category === "string" ? { category } : {}),
    kind: "message",
  };
}

/**
 * 无业务键条目的内容指纹：同一载荷重复回放折进同一槽位，不再放大成多条。
 *
 * 键用 JSON 拼装而不是分隔符连接：note 与 category 是上报方可控的自由文本，含 NUL 时
 * 分隔符连接会让两条不同的坏事件拼出同一个键。
 */
function fingerprintKey(scope: string, note: string, category: string | undefined): string {
  return JSON.stringify([scope, note, category ?? ""]);
}

/**
 * 业务键（messageId）的槽位键：与指纹共用一张表，所以带固定前缀——
 * 不带前缀的 messageId 恰好长成某条指纹的形状时，delete 会撤到别人的槽位上。
 */
function businessKey(messageId: string): string {
  return `id\u0000${messageId}`;
}

/** 一条消息差评的槽位键：有业务键用它，否则按内容指纹。 */
function slotKeyOf(feedback: NegativeFeedback, messageId: unknown): string {
  return typeof messageId === "string"
    ? businessKey(messageId)
    : fingerprintKey("anon", feedback.note, feedback.category);
}

/**
 * feedback/message-put：create-or-edit，按 rating 三分。
 * negative 落槽；positive 撤回；其余（rating 缺失或漂移）原样不动——
 * 只认显式好评当撤销，载荷漂移不许把已存在的真实差评静默清空。
 */
function applyMessagePut(
  data: unknown,
  ledger: Map<string, NegativeFeedback>,
  rating: unknown,
): void {
  const item = fieldOf(data, "item");
  const messageId = fieldOf(item, "messageId");
  if (rating === "negative") {
    // 无 id 的坏事件也按内容指纹落槽：重复回放不会变成多条，宁可多留一条背景，
    // 也不静默丢人工输入。代价是 delete 拿业务键撤不到它，只能被同载荷改好评清掉。
    const feedback = messageFeedback(item);
    ledger.set(slotKeyOf(feedback, messageId), feedback);
    return;
  }
  if (rating !== "positive") {
    return;
  }
  const feedback = messageFeedback(item);
  ledger.delete(slotKeyOf(feedback, messageId));
}

/** feedback/message-delete：撤回一条差评（没记录过的 messageId 与无 id 都无害）。 */
function applyMessageDelete(data: unknown, ledger: Map<string, NegativeFeedback>): void {
  const messageId = fieldOf(data, "messageId");
  if (typeof messageId !== "string") {
    return;
  }
  ledger.delete(businessKey(messageId));
}

/**
 * feedback/record：会话级备注（无 rating 语义、无撤回，原文全量纳入）。
 *
 * 同样没有业务键，按内容指纹落槽——同一备注重复提交或事件重复回放只记一条，
 * 重复输入不该放大它在提炼提示里的权重。
 */
function appendSessionRecord(data: unknown, ledger: Map<string, NegativeFeedback>): void {
  const note = noteText(fieldOf(data, "text"));
  const category = fieldOf(data, "category");
  // 空白分类视同缺省：算作「已定义」时，正文为空的会话备注能穿过空判落槽，
  // 同时在指纹上与「没填分类」混成同一个键。
  const catText = typeof category === "string" ? category.trim() : "";
  const catStr = catText.length > 0 ? catText : undefined;
  if (note.trim().length === 0 && catStr === undefined) {
    return;
  }
  const feedback: NegativeFeedback = {
    note,
    ...(catStr === undefined ? {} : { category: catStr }),
    kind: "session",
  };
  // 指纹按 trim 后的文本落槽，与上面的空判同一种归一：只差首尾空白的重复提交是同一条备注。
  // 槽里留最新一次提交的原文（输出不 trim）。
  ledger.set(fingerprintKey("record", note.trim(), catStr), feedback);
}

/** 单个事件对槽位记录的作用（非对象事件与未知类型都无副作用）。 */
function applyFeedbackEvent(event: unknown, ledger: Map<string, NegativeFeedback>): void {
  const type = fieldOf(event, "type");
  const data = fieldOf(event, "data");
  if (type === "feedback/message-put") {
    applyMessagePut(data, ledger, fieldOf(fieldOf(data, "item"), "rating"));
    return;
  }
  if (type === "feedback/message-delete") {
    applyMessageDelete(data, ledger);
    return;
  }
  if (type === "feedback/record") {
    appendSessionRecord(data, ledger);
  }
}

/**
 * 从会话事件流收集人工差评（negative 评级 + 会话级备注）。全量保留 note 原文。
 *
 * message-put 是 create-or-edit、message-delete 是撤回，所以必须按 messageId 归并出当前态：
 * 只追加会把「差评已改成好评」「差评已删除」继续当负面信号传给提炼模型，
 * 提炼结果再进规则卡注入到后续每个会话。
 */
export function collectNegativeFeedback(events: readonly unknown[]): NegativeFeedback[] {
  const ledger = new Map<string, NegativeFeedback>();
  for (const event of events) {
    applyFeedbackEvent(event, ledger);
  }
  return [...ledger.values()];
}
