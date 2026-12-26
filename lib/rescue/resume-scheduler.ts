// lib/rescue/resume-scheduler.ts —— 自动续跑的纯状态机。
//
// 不持有定时器、不访问 agent、不做 I/O：宿主用 `ctx.std.timer.timeout` 建真定时器，经
// `attachTimer()` 把 disposer 挂进来；时钟由构造参数注入，测试可以完全控制。
//
// 每会话记录五件事：三类计数（配额闸门）、三类的上次触发时刻（冷却闸门）、当前待办
// （同一会话同时只有一条）、挂载的定时器 disposer、以及已处理过的最大回合号（旧轮重放闸门）。

/** 三种续跑：瞬时失败后的重激发、长度截断后的续写、清单未闭合时的补跑。 */
export type RescueKind = "resume" | "continue" | "unfinished";

/** 配额用尽的拒因。调用方与测试都按这个常量认，不抄字面量。 */
export const MAX_RESUMES_REASON = "max-resumes";

/** 跨版本脏快照的 `kind` 可能是空串：快照读取、结算与恢复三条路径共用这一条回落。 */
export function rescueKindOf(kind: RescueKind | ""): RescueKind {
  return kind || "resume";
}

/** 调度决策：判别联合——`skip` 必带 reason，`schedule` 必带 fireAt/delayMs/chained。
 *  写成「全可选的单一 interface」会逼调用方补出永远走不到的回退分支。 */
export type FailureDecision =
  | { readonly action: "skip"; readonly reason: string; readonly retryAfterMs?: number }
  | {
      readonly action: "schedule";
      readonly fireAt: number;
      readonly delayMs: number;
      readonly chained: boolean;
    };

export interface PendingRecord {
  turn: number;
  /** 三类之一，**外加空串**：恢复路径收的是别的进程交回的待办快照，那一份可能带空串。 */
  kind: RescueKind | "";
  fireAt: number;
  chained?: boolean;
}

interface SessionRecord {
  counts: Record<RescueKind, number>;
  /** 冷却时间戳按 kind 分别记录：三类各有自己的 cooldownMs，共享一位会让 resume 的冷却
   *  误拦 continue / unfinished。`null` 是「从未触发」的哨兵——`0` 是合法时钟值。 */
  lastFireAt: Record<RescueKind, number | null>;
  pending: PendingRecord | null;
  disposeTimer: (() => void) | null;
  /** 已处理过的最大回合号（0 = 还没处理过任何一轮）。 */
  lastHandledTurn: number;
  /** 已 steer 过的最大回合号：同一回合的 turn-stopping 可能重入，不能重复消耗配额。 */
  lastSteeredTurn: number;
  /** 待办被挂起中（等重连补发）：此刻 `pending` 与 `disposeTimer` 都空着，但这条记录
   *  **不空闲**——它欠着一次补发，counts 仍是有效的防失控闸门。 */
  suspended: boolean;
}

/** 记录被淘汰后留下的长期记忆：配额、冷却水位与两个回合水位。 */
interface SessionMemo {
  counts: Record<RescueKind, number>;
  lastFireAt: Record<RescueKind, number | null>;
  lastHandledTurn: number;
  lastSteeredTurn: number;
}

export interface SnapshotPending {
  turn: number;
  kind: RescueKind;
  fireAt: number;
  remainingMs: number;
  chained: boolean;
}

export interface SessionSnapshot {
  count: number;
  counts: Record<RescueKind, number>;
  lastFireAt: number;
  pending: SnapshotPending | null;
}

export interface OnFailureInput {
  sessionId: string;
  turn: number;
  kind?: RescueKind;
  delayMs: number;
  cooldownMs: number;
  maxResumes: number;
  chainDelayMs?: number;
}

export type TimerDisposer = () => void;

/** 会话记录上限：长驻进程防 Map 无界膨胀（每条记录很小，但会话数会一直涨）。 */
export const MAX_SESSIONS = 200;

/** 挂载竞态里已无待办 → 立刻释放刚建好的定时器（两个无待办出口共用）。 */
function releaseDisposer(dispose: TimerDisposer | null): void {
  if (typeof dispose === "function") {
    dispose();
  }
}

/** 释放记录上挂着的定时器并置回 null。
 *  三个出口（cancel / suspendSession / disposeAll）共用这一份：「释放」只该有一个定义，
 *  漏改其中一处就是定时器泄漏，而泄漏的表现只是「进程退出慢一点」。
 *  `settle()` 刻意不走这里：那里定时器已经触发过，再调一次 disposer 是重复释放。 */
function releaseTimer(rec: SessionRecord): void {
  if (rec.disposeTimer !== null) {
    try {
      rec.disposeTimer();
    } catch {
      // gates-allow: [silent-catch] 释放失败不阻断当前动作：记录马上就要被丢弃或重置。
    }
    rec.disposeTimer = null;
  }
}

export class ResumeScheduler {
  private readonly sessions = new Map<string, SessionRecord>();
  /** 被淘汰记录留下的记忆：配额与回合水位都不能随记录一起消失。只记配额会让重放的旧轮
   *  重新通过闸门、同一回合的 steer 被二次消耗；只记水位会让已经烧掉的次数悄悄复位。 */
  private readonly quotaMemo = new Map<string, SessionMemo>();
  private readonly now: () => number;

  public constructor({ now }: { now?: () => number } = {}) {
    this.now = typeof now === "function" ? now : (): number => Date.now();
  }

  private rec(sessionId: string): SessionRecord {
    const existing = this.sessions.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }
    this.evictIdleSessions(sessionId);
    const remembered = this.quotaMemo.get(sessionId);
    this.quotaMemo.delete(sessionId);
    const created: SessionRecord = {
      counts: remembered?.counts ?? { resume: 0, continue: 0, unfinished: 0 },
      lastFireAt: remembered?.lastFireAt ?? { resume: null, continue: null, unfinished: null },
      pending: null,
      disposeTimer: null,
      lastHandledTurn: remembered?.lastHandledTurn ?? 0,
      lastSteeredTurn: remembered?.lastSteeredTurn ?? 0,
      suspended: false,
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  /** 还能不能为新会话建记录：满了先淘汰空闲记录，仍满则拒绝（调用方必须跳过而不是硬建）。 */
  private hasCapacity(creatingFor?: string): boolean {
    let ok = this.sessions.size < MAX_SESSIONS;
    if (!ok) {
      this.evictIdleSessions(creatingFor);
      ok = this.sessions.size < MAX_SESSIONS;
    }
    return ok;
  }

  /** 记下即将被丢弃记录的配额，并把记忆表按「最近被淘汰的留在后面」排好。
   *  Map 的 set 对已存在的键不改变插入位置，所以先删再写。`protect` 那一格让开：
   *  它正是此刻要登座的会话，为它腾位却把它自己的配额挤掉，等于这次修复关掉自己。 */
  private rememberQuota(sessionId: string, rec: SessionRecord, protect?: string): void {
    this.quotaMemo.delete(sessionId);
    this.quotaMemo.set(sessionId, {
      counts: { ...rec.counts },
      lastFireAt: { ...rec.lastFireAt },
      lastHandledTurn: rec.lastHandledTurn,
      lastSteeredTurn: rec.lastSteeredTurn,
    });
    for (const key of this.quotaMemo.keys()) {
      if (this.quotaMemo.size <= MAX_SESSIONS) {
        break;
      }
      if (key !== protect) {
        this.quotaMemo.delete(key);
      }
    }
  }

  /** 腾位：删最旧的**空闲**记录（无待办、无定时器、不在挂起中）直到未超限。
   *  挂起中的记录绝不淘汰——被恢复时拿到一个 counts 全 0 的新记录等于把闸门清零。 */
  private evictIdleSessions(protect?: string): void {
    if (this.sessions.size < MAX_SESSIONS) {
      return;
    }
    for (const [key, rec] of this.sessions) {
      if (rec.pending === null && rec.disposeTimer === null && !rec.suspended) {
        this.rememberQuota(key, rec, protect);
        this.sessions.delete(key);
      }
      if (this.sessions.size < MAX_SESSIONS) {
        return;
      }
    }
  }

  /** 对一次新的失败/截断做调度决策；除状态外无副作用。
   *  `kind` 缺省 `resume`；`chainDelayMs > 0` 表示本次失败轮由本插件上一次触发开启
   *  （续跑链中段）：冷却不拦它，延迟取两者较大的那个。 */
  public onFailure(input: OnFailureInput): FailureDecision {
    const { sessionId, turn, kind = "resume", delayMs, cooldownMs, maxResumes } = input;
    const chainDelayMs = input.chainDelayMs ?? 0;
    if (sessionId === "") {
      return { action: "skip", reason: "invalid-session" };
    }
    if (!this.sessions.has(sessionId) && !this.hasCapacity(sessionId)) {
      return { action: "skip", reason: "capacity" };
    }
    const rec = this.rec(sessionId);
    if (rec.suspended) {
      return { action: "skip", reason: "suspended" };
    }
    if (rec.pending !== null) {
      return { action: "skip", reason: "pending" };
    }
    if (rec.counts[kind] >= maxResumes) {
      return { action: "skip", reason: MAX_RESUMES_REASON };
    }
    const nowTime = this.now();
    const firedAt = rec.lastFireAt[kind];
    const inCooldown = firedAt !== null && nowTime - firedAt < cooldownMs;
    if (inCooldown && chainDelayMs <= 0) {
      return { action: "skip", reason: "cooldown", retryAfterMs: cooldownMs - (nowTime - firedAt) };
    }
    const effectiveDelay = chainDelayMs > delayMs ? chainDelayMs : delayMs;
    rec.pending = {
      turn,
      kind,
      fireAt: nowTime + effectiveDelay,
      chained: chainDelayMs > 0,
    };
    return {
      action: "schedule",
      fireAt: rec.pending.fireAt,
      delayMs: effectiveDelay,
      chained: chainDelayMs > 0,
    };
  }

  /** 挂载宿主定时器的 disposer；此刻已无待办（竞态）则立即释放。 */
  public attachTimer(sessionId: string, dispose: TimerDisposer | null): boolean {
    const rec = this.sessions.get(sessionId);
    if (!rec?.pending) {
      releaseDisposer(dispose);
      return false;
    }
    // 没有可调用的 disposer 就等于没有定时器：保留 pending 会让后续 onFailure 一直按
    // 「已有待办」跳过，这个会话的自动续跑永久卡死。清掉待办、交回失败，由调用方按跳过结算。
    if (typeof dispose !== "function") {
      rec.pending = null;
      rec.disposeTimer = null;
      return false;
    }
    // 覆盖前先释放旧的那一个：直接赋值会丢引用，而它的定时器还挂在宿主计时器表里。
    releaseTimer(rec);
    rec.disposeTimer = dispose;
    return true;
  }

  /** 用户取消（设置卡按钮 / 数据面）：释放定时器、清待办，不增计数。 */
  public cancel(sessionId: string): { cancelled: boolean; reason?: string; turn?: number } {
    const rec = this.sessions.get(sessionId);
    if (!rec?.pending) {
      return { cancelled: false, reason: "no-pending" };
    }
    releaseTimer(rec);
    const { turn } = rec.pending;
    rec.pending = null;
    return { cancelled: true, turn };
  }

  /** 定时器已触发后的结算：`fired` 计入配额并开始冷却，`skipped` 静默解除、不计不入冷却。
   *  定时器已经跑过，这里不再 dispose。 */
  public settle(sessionId: string, outcome: "fired" | "skipped"): boolean {
    const rec = this.sessions.get(sessionId);
    if (!rec?.pending) {
      return false;
    }
    const kind = rescueKindOf(rec.pending.kind);
    rec.pending = null;
    rec.disposeTimer = null;
    if (outcome === "fired") {
      rec.counts[kind] += 1;
      rec.lastFireAt[kind] = this.now();
    }
    return true;
  }

  /** 一个**成功完成**的回合到来：复位 resume 与 continue 的计数。
   *  次数上限挡的是「失败→续跑→同样失败」的失控链，不是整个会话的累计次数；一次成功
   *  说明失败序列已断，配额理应恢复。冷却不动（那是防抖，与配额无关）。
   *  **故意不复位 unfinished**：它的触发条件本身就是「completed 且有未闭合项」，
   *  成功回合也回满会形成 注入→仍带未完成清单完成→再注入 的死循环。 */
  public onSuccess(sessionId: string): void {
    const counts = this.quotaOf(sessionId);
    if (counts !== undefined) {
      counts.resume = 0;
      counts.continue = 0;
    }
  }

  /** 清单已闭合（completed 回合且待办全部完成）：恢复 unfinished 配额。
   *  只有确实做完了才重新给补跑机会。 */
  public onTodosClosed(sessionId: string): void {
    const counts = this.quotaOf(sessionId);
    if (counts !== undefined) {
      counts.unfinished = 0;
    }
  }

  /** 配额读写的位置：记录在位读记录，记录已被淘汰读记忆。少了这一层，
   *  「先被淘汰、之后才来一次成功」的会话会被记忆里的旧计数锁住。 */
  private quotaOf(sessionId: string): Record<RescueKind, number> | undefined {
    const rec = this.sessions.get(sessionId);
    return rec === undefined ? this.quotaMemo.get(sessionId)?.counts : rec.counts;
  }

  /** 该会话是否有已武装的待办（steer 模式的让出判据：既有待办在等，不再叠加一次）。 */
  public hasPending(sessionId: string): boolean {
    const pending = this.sessions.get(sessionId)?.pending;
    return pending !== undefined && pending !== null;
  }

  /** 该会话已经触发过几次自动续跑：失败链判据（>0 才是同一条链的下一段）。 */
  public resumeCountOf(sessionId: string): number {
    const rec = this.sessions.get(sessionId);
    return rec === undefined
      ? (this.quotaMemo.get(sessionId)?.counts.resume ?? 0)
      : rec.counts.resume;
  }

  /** 该回合是否已经被 idle 结束处理过（事件可能晚于 idle 到达）。 */
  public handledTurn(sessionId: string, turn: number): boolean {
    return (this.sessions.get(sessionId)?.lastHandledTurn ?? 0) >= turn;
  }

  /** 撤销一次还没真正生效的 steer 名额（配额不足或插话失败时回滚）。 */
  public unclaimSteer(sessionId: string, turn: number): void {
    const rec = this.sessions.get(sessionId);
    if (rec?.lastSteeredTurn === turn) {
      rec.lastSteeredTurn = Math.max(0, turn - 1);
    }
  }

  /** 归还一次未用成的补跑配额。 */
  public refundUnfinishedQuota(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (rec !== undefined && rec.counts.unfinished > 0) {
      rec.counts.unfinished -= 1;
    }
  }

  /** 同一个回合只允许 steer 一次；true = 本次拿到这一回合的 steer 名额。 */
  public claimSteer(sessionId: string, turn: number): boolean {
    if (!this.sessions.has(sessionId) && !this.hasCapacity(sessionId)) {
      return false;
    }
    const rec = this.rec(sessionId);
    if (turn <= rec.lastSteeredTurn) {
      return false;
    }
    rec.lastSteeredTurn = turn;
    return true;
  }

  /** 该回合是否已经 steer 过：结束核对据此避免再排一条 followup。 */
  public steerHandled(sessionId: string, turn: number): boolean {
    const rec = this.sessions.get(sessionId);
    return rec !== undefined && rec.lastSteeredTurn >= turn;
  }

  /** steer 续跑消耗补跑配额（与 unfinished 注入共享同一道闸门与恢复路径）。
   *  交回 false = 配额不足，调用方放弃 steer、让回合照常结束。 */
  public consumeUnfinishedQuota(sessionId: string, maxUnfinished: number): boolean {
    if (!this.sessions.has(sessionId) && !this.hasCapacity(sessionId)) {
      return false;
    }
    const rec = this.rec(sessionId);
    const ok = rec.counts.unfinished < maxUnfinished;
    if (ok) {
      rec.counts.unfinished += 1;
    }
    return ok;
  }

  /** JSON 安全快照，供数据面序列化。 */
  public stateSnapshot(): Record<string, SessionSnapshot> {
    const nowTime = this.now();
    const out: Record<string, SessionSnapshot> = {};
    for (const [sessionId, rec] of this.sessions) {
      out[sessionId] = {
        count: rec.counts.resume + rec.counts.continue + rec.counts.unfinished,
        counts: { ...rec.counts },
        // 对外仍报单一「最近一次触发时刻」（界面只做展示，闸门在内部按 kind 判）。
        lastFireAt: Math.max(
          0,
          ...Object.values(rec.lastFireAt).filter((at): at is number => at !== null),
        ),
        pending:
          rec.pending === null
            ? null
            : {
                turn: rec.pending.turn,
                kind: rescueKindOf(rec.pending.kind),
                fireAt: rec.pending.fireAt,
                remainingMs: Math.max(0, rec.pending.fireAt - nowTime),
                chained: rec.pending.chained === true,
              },
      };
    }
    return out;
  }

  /** 插件停止：释放所有待办定时器，清空全部记录。 */
  public disposeAll(): void {
    for (const rec of this.sessions.values()) {
      releaseTimer(rec);
      rec.pending = null;
    }
    this.sessions.clear();
  }

  /** 记「本会话这一轮的终态已处理过」。返回 false = 这一轮不比上次处理的更新，
   *  即**旧轮重放**：宿主在回合边界行写盘失败的支线上照样会走一次 `agent/status → idle`，
   *  而读侧只能取「日志里最后一条 turn/end」。没有这道水位就会拿上一轮的旧终态再走一遍。 */
  public noteTurnHandled(sessionId: string, turn: number): boolean {
    // 满且淘汰不出空闲记录时不能凭空放行：那等于让旧轮重放闸门对这批会话永久失效。
    if (!this.sessions.has(sessionId) && !this.hasCapacity(sessionId)) {
      return false;
    }
    const rec = this.rec(sessionId);
    const fresh = turn > rec.lastHandledTurn;
    if (fresh) {
      rec.lastHandledTurn = turn;
    }
    return fresh;
  }

  /** 单会话挂起：发送抛错（连接/传输类）时取出待办、释放定时器，交回快照等重连补发。 */
  public suspendSession(sessionId: string): PendingRecord | null {
    const rec = this.sessions.get(sessionId);
    let out: PendingRecord | null = null;
    if (rec !== undefined && rec.pending !== null) {
      releaseTimer(rec);
      out = { ...rec.pending };
      rec.pending = null;
      rec.suspended = true;
    }
    return out;
  }

  /** 恢复一个被挂起的待办：重新登记 pending（保原 fireAt），由调用方挂新定时器。
   *  返回 false = 这份快照作废：该会话此刻已有别的待办、已不再被调度器记录，或它根本
   *  没有挂起在等这次补发。**绝不凭空造记录**——那会拿到满额配额，闸门被静默复位。 */
  public restorePending(sessionId: string, pending: PendingRecord): boolean {
    const rec = this.sessions.get(sessionId);
    const ok =
      rec !== undefined &&
      rec.suspended &&
      rec.pending === null &&
      pending.turn > rec.lastHandledTurn;
    if (!ok) {
      return false;
    }
    rec.pending = { ...pending };
    rec.suspended = false;
    return true;
  }

  /** 宿主丢弃某会话的挂起快照之后必须调：把 `suspended` 落回 false 让它重新可淘汰。
   *  幂等；对没有记录的会话是 no-op。 */
  public releaseSuspended(sessionId: string): void {
    const rec = this.sessions.get(sessionId);
    if (rec !== undefined) {
      rec.suspended = false;
    }
  }

  /** 任意 fireAt 的剩余时间（ms，过期钳 0）：一律走注入的 now()，不在调用点直读 Date.now。 */
  public remainingMsFor(fireAt: number): number {
    return Math.max(0, fireAt - this.now());
  }
}
