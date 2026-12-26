// lib/guard/exec-memo.ts —— 同一次工具执行的判定缓冲。
//
// 宿主的工具流水线先发 `tools/pre-execute`（需确认档在这里判），放行后再调
// `tools.guard`（守卫在这里判）——两次拿到的是**同一个 exec 对象**。两条判定链读同一批
// 宿主服务、算同一份档位事实、跑同一遍命令扫描；按 exec 对象缓存一次，第二次直接复用。
//
// 缓存挂在 WeakMap 上：exec 对象释放即整条消失，不需要清理口，也不会跨调用串数据。

import type { EffectiveDisposition } from "./effective-disposition.ts";
import type { BashHit } from "./danger-rules.ts";
import type { PolicyFacts } from "./mode-policy.ts";

/** 一次 bash 扫描的缓存值：命中结果与扫描耗时（守卫的判定计时复用这次测量）。 */
export interface MemoizedBashHit {
  readonly hit: BashHit | undefined;
  readonly ms: number;
}

export interface ExecDecisionMemo {
  /** 档位事实只读一次宿主服务。 */
  readonly factsOf: (exec: object, build: () => PolicyFacts) => PolicyFacts;
  /** 有效处置按 `effectiveMemoKeyOf` 分格：不同 cwd/沙箱位各自求值。 */
  readonly effectiveOf: (
    exec: object,
    key: string,
    build: () => EffectiveDisposition,
  ) => EffectiveDisposition;
  /** 命令扫描按同一格的键缓存：处置输入不同就不复用。 */
  readonly bashHitOf: (
    exec: object,
    key: string,
    build: () => BashHit | undefined,
  ) => MemoizedBashHit;
}

/** 有效处置的缓存格：cwd 与“本次调用是否真在沙箱下”共同决定输入。 */
export function effectiveMemoKeyOf(cwd: string | undefined, sandbox: boolean): string {
  return `${cwd ?? ""}\u0000${sandbox ? "1" : "0"}`;
}

interface Entry {
  facts?: PolicyFacts;
  effective?: { readonly key: string; readonly value: EffectiveDisposition };
  bash?: { readonly key: string; readonly value: MemoizedBashHit };
}

export function createExecDecisionMemo(): ExecDecisionMemo {
  const entries = new WeakMap<object, Entry>();
  const entryOf = (exec: object): Entry => {
    const found = entries.get(exec);
    if (found !== undefined) {
      return found;
    }
    const created: Entry = {};
    entries.set(exec, created);
    return created;
  };
  return {
    factsOf: (exec, build) => {
      const entry = entryOf(exec);
      entry.facts ??= build();
      return entry.facts;
    },
    effectiveOf: (exec, key, build) => {
      const entry = entryOf(exec);
      if (entry.effective?.key !== key) {
        entry.effective = { key, value: build() };
      }
      return entry.effective.value;
    },
    bashHitOf: (exec, key, build) => {
      const entry = entryOf(exec);
      if (entry.bash?.key !== key) {
        const startedAt = performance.now();
        const hit = build();
        entry.bash = { key, value: { hit, ms: performance.now() - startedAt } };
      }
      return entry.bash.value;
    },
  };
}
