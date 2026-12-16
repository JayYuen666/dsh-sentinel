// lib/guard/instance-guard.ts —— 拦截条目的单实例判据（market 热挂 + bundle 层双路径）。
//
// 为什么需要它：dshmarket 在运行期热装时会在 `<profile>/.dsh-market/` 下再造一棵 Include
// 子树（条目 id 形如 `mkt-<包>`），把同一份 host.js 再挂一次；profile 的 `dsh.profile.bundles`
// 那条 bundle 行仍会被宿主按 patch 重新组装。两条层条目解析到同一个模块实例，却各起一个
// fiber、各跑一次 `apply`。`tools.guard` 是 append（不去重、不抛），第二遍不报错，只让同一个
// 判定执行两遍、上报翻倍——所以让后到的那一份整份让出。

import { claimInstance } from "@jayyuen66/dsh-plugin-shared/tool";

/** 单实例锁的键：只有本包会用这个名字，不带随机后缀——它就是这把锁的身份。 */
export const INSTANCE_LOCK_KEY = "@jayyuen66/dsh-sentinel/instance";

/** 抢锁所需的上下文面：读服务的 `get` 与注册口 `reflect`，两位都可选。 */
export interface InstanceGuardContext {
  readonly get?: ((name: string) => unknown) | undefined;
  readonly reflect?:
    | { readonly provide?: ((name: string, value?: unknown) => unknown) | undefined }
    | undefined;
}

/**
 * 本次装配是否该继续。
 *
 * @param ctx - 宿主上下文（只用到 `get` 与 `reflect`）
 * @returns true = 本作用域里还没有本包（继续装配）；false = 已有一份在册（本次让出）
 */
export function claimSingleInstance(ctx: InstanceGuardContext): boolean {
  const readOf = typeof ctx.get === "function" ? ctx.get : undefined;
  const provideOf =
    ctx.reflect !== undefined && typeof ctx.reflect.provide === "function"
      ? ctx.reflect.provide
      : undefined;
  const claimed = claimInstance(
    {
      ...(readOf === undefined ? {} : { get: (name: string): unknown => readOf(name) }),
      ...(provideOf === undefined
        ? {}
        : {
            reflect: {
              provide: (name: string, value?: unknown): unknown =>
                Reflect.apply(provideOf, ctx.reflect, [name, value]),
            },
          }),
    },
    INSTANCE_LOCK_KEY,
  );
  if (!claimed) {
    console.warn(
      "[sentinel] 检测到本插件已在同一作用域内装载：本次装配让出，拦截与统计由在册的那一份提供。",
    );
  }
  return claimed;
}
