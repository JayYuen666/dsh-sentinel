// lib/guard/lru.ts —— 派生记录共用的**容量规则**与 LRU 写入。

/** 记录容量（各记录共用；按插入序淘汰，防长驻进程无界增长）。 */
export const LEDGER_CAP = 200;

/** 容量规则：非法值（`NaN`/`Infinity`/非整数/非正数）在入口即抛，而不是落到"整表被冲空"
 *  （cap ≤ 0 或 NaN 时淘汰循环会删光全部条目）或"无界增长"（Infinity 等于关掉淘汰）。 */
function positiveCapOf(cap: number): number {
  if (!Number.isSafeInteger(cap) || cap <= 0) {
    throw new RangeError(`cap 必须是正安全整数，收到 ${String(cap)}`);
  }
  return cap;
}

/** LRU 写入：先删后插刷新位次；超容量按最旧淘汰。
 *  淘汰用 for-of 而非 `keys().next()` + undefined 收窄——容量判定已保证表非空，
 *  那个"取不到键"的分支永远不可达（测不到的分支就是覆盖率与可读性的双份负债）。
 *  不变量：**读取不续命**。`get` 不经过这里，位次只由写入刷新——它实际是"写入重排的
 *  FIFO"，热点读不会延长一项的存活；调用方若依赖"读得多的留得久"，这张表给不了。
 *  `cap` 可选：默认 `LEDGER_CAP` 适合"会话/目标"那几张（一次判定只碰几个键），而写入频率
 *  由**外部事件**决定的表（如 `fs/observed`，会话每碰一个文件就写一条）需要自己的上限——
 *  共用 200 会让它在大会话里被冲成一件摆设，而它记的是一个短路径串，放大一千倍仍是定长。 */
export function lruPut<Value>(
  map: Map<string, Value>,
  key: string,
  value: Value,
  cap = LEDGER_CAP,
): void {
  const bound = positiveCapOf(cap);
  map.delete(key);
  for (const oldest of map.keys()) {
    if (map.size < bound) {
      break;
    }
    map.delete(oldest);
  }
  map.set(key, value);
}
