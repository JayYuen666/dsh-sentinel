// test/client/fake-ctx.ts —— 客户端条目的假上下文：只装本包真正调用的那几个服务面。

import type { ConfigForm } from "@deepseek-ai/dsh-client-ui-settings/client";
import type { ClientCtx } from "../../src/client-entry.ts";

/** 一条没有后续动作的撤除器：假 effect 不持有真实订阅，回收时无事可做。 */
const NO_ASYNC_CLEANUP = (): Promise<void> => Promise.resolve();

/** 假上下文没有可选服务：`ctx.get` 一律读到缺席。 */
const ABSENT_SERVICE: unknown = null;
const NO_DISPOSER: (() => void) | undefined = undefined;

/** 分区标签是 thunk（每次读重新求值）：假注册处当场求一次并按空串回退。 */
function labelTextOf(label: unknown): string {
  return typeof label === "function" ? String(Reflect.apply(label, undefined, [])) : "";
}

/** 一次槽位注册的完整回执：用例据此执行组件与注入面。 */
export interface FakeRegistration {
  readonly slot: string;
  readonly options: Readonly<Record<string, unknown>>;
  readonly component: unknown;
}

/** 假上下文暴露给用例的观测面：注册发生了没有、注册在哪一层。 */
export interface FakeClientRig {
  readonly ctx: ClientCtx;
  /** 每条 `ctx.effect` 的标签，按调用顺序。 */
  readonly effects: readonly string[];
  /** 依次注入过的槽名。 */
  readonly slotsSeen: readonly string[];
  /** `settings.section` 的注册项（id 与位次）。 */
  readonly sections: readonly { readonly id: string; readonly order: number }[];
  /** `settings.section.icon` 的注册 id。 */
  readonly icons: readonly string[];
  /** `plugins.bundle.config` 的 key。 */
  readonly bundleKeys: readonly string[];
  /** 三类槽位的注册回执（含组件与注入面）。 */
  readonly entries: readonly FakeRegistration[];
  /** 交上去的语言命名空间。 */
  readonly localeNs: string | undefined;
  /** 交上去的字典（两语齐全）。 */
  readonly dictionary: Readonly<Record<string, Record<string, string>>> | undefined;
  /** 依次求值过的分区标签。 */
  readonly labels: readonly string[];
  /** 订阅过的全局事件名。 */
  readonly onEvents: readonly string[];
  /** 触发一次连接重建事件（没有订阅时无事发生）。 */
  readonly resetConnections: () => void;
  /** 按 effect 的逆序跑一遍撤除：条目卸载后全局占位标记必须复位，否则下一次 apply 被拒。 */
  readonly dispose: () => void;
}

/** 一份总是 ready 的共享表单：快照引用恒定，写面一律受理。 */
export function fakeForm(value: Record<string, unknown> = {}): ConfigForm<Record<string, unknown>> {
  const snapshot = {
    status: "ready" as const,
    value,
    base: undefined,
    user: undefined,
    revision: 1,
    writable: true,
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {
      // 假表单不会有变更通知
    },
    mutate: async () => true,
    set: async () => true,
    unset: async () => true,
  };
}

/** 假上下文的可选行为：宿主槽位是否回撤除器（`false` 用来走「不回撤除器」的降级支）。 */
export interface FakeClientOptions {
  readonly disposeSlots?: boolean;
  readonly onDisposer?: boolean;
  /** 假 `remoteAccess` 服务：用例验证按端点准入安装/撤除分区。 */
  readonly remoteAccess?: unknown;
  /** 读 `remoteAccess` 时抛错：用例验证可选服务读取失败时的降级路径。 */
  readonly remoteAccessThrows?: boolean;
  /** 假 Remote 网关服务：只验证读面能否造出来，不真的挂载 describe 面。 */
  readonly remote?: unknown;
}

/** 造一份假上下文；`effect` 当场执行工厂并把标签与撤除器都记下来。 */
export function fakeClientRig(
  form: ConfigForm<Record<string, unknown>> = fakeForm(),
  rigOptions: FakeClientOptions = {},
): FakeClientRig {
  const effects: string[] = [];
  const disposers: (() => void)[] = [];
  const slotsSeen: string[] = [];
  const sections: { readonly id: string; readonly order: number }[] = [];
  const icons: string[] = [];
  const bundleKeys: string[] = [];
  const entries: FakeRegistration[] = [];
  const labels: string[] = [];
  const onEvents: string[] = [];
  const onListeners = new Map<string, () => void>();
  let localeNs: string | undefined;
  let dictionary: Readonly<Record<string, Record<string, string>>> | undefined;
  const ctx = {
    // 官方 Cordis 的 effect 是回调式契约：工厂当场执行，撤除器由它自己收。
    effect: (factory: () => unknown, label?: string) => {
      effects.push(label ?? "");
      const disposer: unknown = factory();
      if (typeof disposer === "function") {
        disposers.push(() => {
          Reflect.apply(disposer as () => void, undefined, []);
        });
      }
      // 官方 effect 的撤除器可以是异步的；用例判「挂到 effect 上」，不判回收。
      return () => NO_ASYNC_CLEANUP;
    },
    get: (name?: string): unknown => {
      if (name === "remoteAccess" && rigOptions.remoteAccessThrows === true) {
        throw new Error("remoteAccess 服务读取失败");
      }
      if (name === "remoteAccess" && rigOptions.remoteAccess !== undefined) {
        return rigOptions.remoteAccess;
      }
      if (name === "remote" && rigOptions.remote !== undefined) {
        return rigOptions.remote;
      }
      return ABSENT_SERVICE;
    },
    on: (event: string, listener: () => void): (() => void) | undefined => {
      onEvents.push(event);
      onListeners.set(event, listener);
      if (rigOptions.onDisposer === false) {
        return NO_DISPOSER;
      }
      return () => {
        onListeners.delete(event);
      };
    },
    slots: {
      // 槽位注入同样是回调式契约：槽声明之后回调才跑，返回值是撤除器。
      // 形参叫 attach 而不是 callback：promise(prefer-await-to-callbacks) 按形参名判。
      inject: (slot: string, attach: () => () => void) => {
        slotsSeen.push(slot);
        const dispose = attach();
        if (typeof dispose === "function") {
          disposers.push(dispose);
        }
        return dispose;
      },
      register: (options: Record<string, unknown>, component: unknown) => {
        const { name } = options;
        const entry: FakeRegistration = { slot: String(name), options, component };
        entries.push(entry);
        if (name === "settings.section") {
          sections.push({ id: String(options["id"]), order: Number(options["order"]) });
          labels.push(labelTextOf(options["label"]));
        } else if (name === "settings.section.icon") {
          icons.push(String(options["id"]));
        } else if (name === "plugins.bundle.config") {
          bundleKeys.push(String(options["key"]));
        }
        return rigOptions.disposeSlots === false
          ? undefined
          : () => {
              const at = entries.indexOf(entry);
              if (at !== -1) {
                entries.splice(at, 1);
              }
              if (name === "settings.section") {
                const index = sections.findIndex((item) => item.id === String(options["id"]));
                if (index !== -1) {
                  sections.splice(index, 1);
                  labels.splice(index, 1);
                }
              } else if (name === "settings.section.icon") {
                const index = icons.indexOf(String(options["id"]));
                if (index !== -1) {
                  icons.splice(index, 1);
                }
              } else if (name === "plugins.bundle.config") {
                const index = bundleKeys.indexOf(String(options["key"]));
                if (index !== -1) {
                  bundleKeys.splice(index, 1);
                }
              }
            };
      },
    },
    configForms: { get: () => form },
    locale: {
      register: (ns: string, dicts: Record<string, Record<string, string>>) => {
        localeNs = ns;
        dictionary = dicts;
        return () => {
          // 同上
        };
      },
      bind: () => (key: string) => key,
    },
  };
  return {
    // type-escape: 假上下文只装本包真正调用的成员；官方 Context 的其余面在这些用例里不可达
    ctx: ctx as unknown as ClientCtx,
    effects,
    slotsSeen,
    sections,
    icons,
    bundleKeys,
    entries,
    get localeNs() {
      return localeNs;
    },
    get dictionary() {
      return dictionary;
    },
    labels,
    onEvents,
    resetConnections: () => {
      onListeners.get("connection/reset")?.();
    },
    dispose: () => {
      for (const dispose of disposers.toReversed()) {
        dispose();
      }
    },
  };
}
