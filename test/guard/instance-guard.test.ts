// test/guard/instance-guard.test.ts —— 拦截条目的单实例判据（market 热挂 + bundle 层双路径）。

import { afterEach, describe, it } from "vitest";
import assert from "node:assert/strict";

import { claimSingleInstance, INSTANCE_LOCK_KEY } from "../../lib/guard/instance-guard.ts";

/** 一份最小上下文：`services` 就是 `get` 读的那张表，`provide` 写它（重复即抛，复刻 cordis）。 */
function makeCtx(options: { readonly occupied?: boolean } = {}): {
  ctx: Parameters<typeof claimSingleInstance>[0];
  services: Map<string, unknown>;
} {
  const services = new Map<string, unknown>();
  if (options.occupied === true) {
    services.set(INSTANCE_LOCK_KEY, { held: true });
  }
  const ctx = {
    get: (name: string): unknown => services.get(name),
    reflect: {
      provide: (name: string, value?: unknown): unknown => {
        if (services.has(name)) {
          throw new Error(`service "${name}" has been registered`);
        }
        services.set(name, value);
        return (): void => {
          services.delete(name);
        };
      },
    },
  };
  return { ctx, services };
}

/** 窃听 `console.warn` 并把实参拼成一行（用完立刻还原，别让窃听漏进别的用例）。 */
function captureWarn(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]): void => {
    lines.push(args.map(String).join(" "));
  };
  return {
    lines,
    restore: (): void => {
      console.warn = original;
    },
  };
}

describe("锁键 INSTANCE_LOCK_KEY 是本包自己的身份", () => {
  it("键值是 @jayyuen66/dsh-sentinel/instance，前缀带本包名", () => {
    assert.equal(INSTANCE_LOCK_KEY, "@jayyuen66/dsh-sentinel/instance");
    assert.match(INSTANCE_LOCK_KEY, /dsh-sentinel/u);
  });
});

describe("claimSingleInstance：同一作用域只让一份走注册面", () => {
  let capture: ReturnType<typeof captureWarn> | undefined;

  afterEach(() => {
    capture?.restore();
    capture = undefined;
  });

  it("空作用域：抢到，且锁名落进服务表（后到者才读得到）", () => {
    const { ctx, services } = makeCtx();
    assert.equal(claimSingleInstance(ctx), true, "空作用域该抢到");
    assert.equal(services.has(INSTANCE_LOCK_KEY), true, "抢到的锁必须落进同一张服务表");
  });

  it("已有一份在册：让出返回 false，且不再尝试 provide", () => {
    const { ctx } = makeCtx({ occupied: true });
    assert.equal(claimSingleInstance(ctx), false, "已有一份时第二份必须让出");
  });

  it("让出时把原因说出来，且日志前缀是本包的 [sentinel]", () => {
    const { ctx } = makeCtx({ occupied: true });
    capture = captureWarn();
    assert.equal(claimSingleInstance(ctx), false);
    assert.equal(capture.lines.length, 1, "让出必须留一行日志");
    assert.match(capture.lines[0] ?? "", /^\[sentinel\] /u, "前缀必须是本包的日志身份");
    assert.match(capture.lines[0] ?? "", /让出/u, "日志要说清是让出，不是失败");
  });

  it("读与写之间被另一份抢走（provide 抛错且锁名现在读得到）：让出，不外抛", () => {
    const services = new Map<string, unknown>();
    const ctx = {
      get: (name: string): unknown => services.get(name),
      reflect: {
        provide: (name: string): unknown => {
          services.set(name, { held: true });
          throw new Error(`service "${name}" has been registered`);
        },
      },
    };
    capture = captureWarn();
    assert.equal(claimSingleInstance(ctx), false, "抢不到锁就是让出，异常不该穿出去");
    assert.equal(services.has(INSTANCE_LOCK_KEY), true, "让出的判据是锁名读得到，不是抛了什么");
  });

  it("provide 因别的原因失败（锁名读不到）：原样上抛，不安静关掉整份插件", () => {
    const boom = new Error("context has been disposed");
    const ctx = {
      get: (): unknown => undefined,
      reflect: {
        provide: (): unknown => {
          throw boom;
        },
      },
    };
    let caught: unknown;
    try {
      claimSingleInstance(ctx);
    } catch (error) {
      caught = error;
    }
    assert.equal(caught, boom, "上抛的必须是 provide 那一手的原始错因，不是包装件");
  });

  it("没有 get 面：按能力缺席放行（拦下来等于把闸门关掉）", () => {
    const provided: string[] = [];
    const ctx = {
      reflect: {
        provide: (name: string): unknown => {
          provided.push(name);
          return (): void => {
            void 0;
          };
        },
      },
    };
    assert.equal(claimSingleInstance(ctx), true, "读不到服务表就不该判重复");
    assert.deepEqual(provided, [INSTANCE_LOCK_KEY], "但仍然要占住锁，好挡住后到的另一份");
  });

  it("没有 reflect 面：按能力缺席放行（替身 / 精简宿主）", () => {
    assert.equal(claimSingleInstance({ get: (): unknown => undefined }), true);
  });

  it("两份先后装配：第一份抢到、第二份让出（双路径的完整回执）", () => {
    const { ctx, services } = makeCtx();
    capture = captureWarn();
    assert.equal(claimSingleInstance(ctx), true, "market 先到的那一份抢到");
    assert.equal(claimSingleInstance(ctx), false, "bundle 层后到的那一份让出");
    assert.equal(services.size, 1, "锁只有一把，不会因为第二份而变成两条记录");
  });
});
