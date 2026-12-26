// src/client-entry.ts —— 客户端部分的唯一入口：五个设置分区、插件详情卡与一次共享表单读取。

import { createElement } from "react";
import type { ReactNode } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { BuiltInLocaleId } from "@deepseek-ai/dsh-client-locale/client";
import type { SlotRegistry } from "@deepseek-ai/dsh-client-ui-renderer/client";
import type { ConfigForm } from "@deepseek-ai/dsh-client-ui-settings/client";
// `plugins.bundle.config` 的槽位契约归 plugin-manager 所有：它用 `declare module` 把这一位并进
// `SlotMap`，注册点才认得出这个槽名。这个 `import type` 既是把那份 merge 载入类型程序的入口，
// 也是运行期 props 形状（`view` / `entryKey`）的唯一来源——自己抄一份就多一处会跟官方不一致的地方。
import type { PluginConfigViewProps } from "@deepseek-ai/dsh-client-ui-plugin-manager/client";
import { claimApply, isRecord } from "@jayyuen66/dsh-plugin-shared/client";
import { SETTINGS_NS } from "../lib/settings-names.ts";
import { SENTINEL_PACKAGE_NAME, createSentinelReader } from "./remote.ts";
import type { SentinelReader } from "./remote.ts";
import { OverviewPage } from "./pages/overview.ts";
import { GuardPage } from "./pages/guard.ts";
import { GatePage } from "./pages/gate.ts";
import { RescuePage } from "./pages/rescue.ts";
import { LessonsPage } from "./pages/lessons.ts";
import type { ConfigScope } from "./pages/shared.ts";
import { SENTINEL_LOCALE_NS, UI_MESSAGES } from "./ui-messages.ts";
import type { Translate } from "./ui-messages.ts";

/** 客户端条目依次需要的宿主服务：都是**已 inject 才可见**的可选面（cordis 的装配期门禁）。
 *
 *  数据面与 `remoteAccess` 刻意**不在** inject 里：前者按 `ctx.get("remote", false)`、后者按
 *  `ctx.get("remoteAccess", false)` 当可选面读。写进 inject 会让没有 Remote 网关或 remoteAccess
 *  的部署整条客户端入口不激活，那时连设置页骨架都画不出来。 */
export const SENTINEL_CLIENT_INJECT_NAMES = ["slots", "configForms", "locale"] as const;

/** 界面文案的 locale 命名空间。与设置命名空间（`sentinel-settings`）、槽位键（包名）刻意分开：
 *  三个键各自是不同账本的键，合成一个会让「改一个名字之后哪张卡失效」变成需要推理的问题。 */
export const LOCALE_NS = SENTINEL_LOCALE_NS;

/** `plugins.bundle.config` 按 **bundle 包名** keyed；它与设置条目 id 不是一个串。 */
export const BUNDLE_PACKAGE_NAME = SENTINEL_PACKAGE_NAME;

/** 官方 `settings.section` 的 owner props：分区页只用到关闭按钮。 */
interface SectionProps {
  readonly close: () => void;
}

/** 官方 `settings.section.icon` 的 owner props。 */
interface IconProps {
  readonly size: number;
  readonly active: boolean;
}

/** 官方 `plugins.bundle.config` 的 owner props；`form` 由宿主给，缺席时只画说明。 */
type BundleConfigProps = PluginConfigViewProps;

/** 一页拿到的注入面。 */
interface PageInject {
  readonly t: Translate;
  readonly scope: ConfigScope;
  readonly reader: SentinelReader | undefined;
}

/** 一个分区的静态描述：注册选项与组件各一份。 */
type SectionId =
  | "sentinel-overview"
  | "sentinel-guard"
  | "sentinel-gate"
  | "sentinel-rescue"
  | "sentinel-lessons";

interface SectionSpec {
  readonly id: SectionId;
  readonly order: number;
  readonly navKey: keyof typeof UI_MESSAGES.zh;
  readonly render: (inject: PageInject) => ReactNode;
}

/** 本包数据面的端点串：`${namespace}/${method}`，与宿主网关注册名一致。 */
const ENDPOINT_STATE = "sentinel/state";
const ENDPOINT_STATS = "sentinel/stats";
const ENDPOINT_RESTORE = "sentinel/restore";
const ENDPOINT_RESTORE_DECIDE = "sentinel/restoreDecide";
const ENDPOINT_RULES = "sentinel/rules";
const ENDPOINT_LESSON_DETAIL = "sentinel/lessonDetail";
const ENDPOINT_LESSON_ACTION = "sentinel/lessonAction";
const ENDPOINT_RESUME = "sentinel/resume";

/** 各分区页面实际调用的远端端点。`remoteAccess` 服务存在时，分区只在这组端点全部放行期间
 *  注册，任一转拒即整块撤除；Guard / Rescue 两页只走设置表单，不调用远端端点，不受门控。 */
const SECTION_ACTIONS: Readonly<Record<SectionId, readonly string[]>> = {
  "sentinel-overview": [ENDPOINT_STATE, ENDPOINT_STATS, ENDPOINT_RESTORE, ENDPOINT_RESTORE_DECIDE],
  "sentinel-guard": [],
  "sentinel-gate": [ENDPOINT_STATE],
  "sentinel-rescue": [],
  "sentinel-lessons": [
    ENDPOINT_STATE,
    ENDPOINT_RULES,
    ENDPOINT_LESSON_DETAIL,
    ENDPOINT_LESSON_ACTION,
  ],
};

/** 插件详情卡复用 OverviewPage，端点集合与总览页一致。 */
const BUNDLE_ACTIONS = SECTION_ACTIONS["sentinel-overview"];

/** 官方 `remoteAccess` 客户端服务在本包用到的唯一职责；结构投影避免新增宿主依赖。
 *  `action` 是官方 `${namespace}/${method}` 端点串，本包端点不在宿主生成的 `TypertRemoteMap` 里。 */
interface RemoteAccessFace {
  readonly whenAccess: (action: string, callback: () => () => void) => () => void;
}

const isRemoteAccess = (value: unknown): value is RemoteAccessFace =>
  isRecord(value) && typeof value["whenAccess"] === "function";

/** 读可选的 `remoteAccess` 服务：缺席（旧宿主或替身）时返回 undefined，调用方按不设门处理。 */
function remoteAccessOf(ctx: ClientCtx): RemoteAccessFace | undefined {
  let raw: unknown;
  try {
    raw = ctx.get("remoteAccess", false);
  } catch {
    // gates-allow: [silent-catch] 可选服务读取失败只降级为不设门，不能让整条客户端入口装配失败
    raw = undefined;
  }
  return isRemoteAccess(raw) ? raw : undefined;
}

/** 在逐端点准入下安装一段槽位副作用：全部动作放行时安装，任一转拒即按逆序撤除，再放行时重装。 */
function installWhenAllowed(
  access: RemoteAccessFace,
  actions: readonly string[],
  install: () => () => void,
): () => void {
  const gated = (index: number): (() => void) => {
    const action = actions[index];
    if (action === undefined) {
      return install();
    }
    return access.whenAccess(action, () => gated(index + 1));
  };
  return gated(0);
}

/* 宿主已占 -10 / 0 / 10 / 15 / 20，scrapling 30、rtk 31、ocr-review 32；本包五页接在后面。 */
const SECTIONS: readonly SectionSpec[] = [
  {
    id: "sentinel-overview",
    order: 33,
    navKey: "navOverview",
    render: ({ t, reader }) => createElement(OverviewPage, { t, reader }),
  },
  {
    id: "sentinel-guard",
    order: 34,
    navKey: "navGuard",
    render: ({ t, scope }) => createElement(GuardPage, { t, scope }),
  },
  {
    id: "sentinel-gate",
    order: 35,
    navKey: "navGate",
    render: ({ t, scope, reader }) => createElement(GatePage, { t, scope, reader }),
  },
  {
    id: "sentinel-rescue",
    order: 36,
    navKey: "navRescue",
    render: ({ t, scope }) => createElement(RescuePage, { t, scope }),
  },
  {
    id: "sentinel-lessons",
    order: 37,
    navKey: "navLessons",
    render: ({ t, scope, reader }) => createElement(LessonsPage, { t, scope, reader }),
  },
] as const;

/** 官方 `ConfigForm` 在本包用到的那几位（provider 持有共享表单，调用方无从销毁）。 */
type SharedForm = Pick<
  ConfigForm<Record<string, unknown>>,
  "getSnapshot" | "subscribe" | "set" | "unset"
>;

/** 客户端条目的宿主上下文：`effect` / `slots` / `configForms` / `locale` 都取官方类型。 */
export interface ClientCtx {
  readonly effect: Context["effect"];
  readonly get: Context["get"];
  /** 官方 client-connection 在每次重建连接时 emit 的全局事件；最小上下文与替身可省略。 */
  readonly on?: (event: "connection/reset", listener: () => void) => (() => void) | undefined;
  readonly slots: Pick<SlotRegistry, "inject" | "register">;
  readonly configForms: { readonly get: (entryId: string) => SharedForm };
  readonly locale: {
    readonly register: (
      ns: string,
      dictionaries: Record<BuiltInLocaleId, Record<string, string>>,
    ) => () => void;
    readonly bind: (ns: string) => Translate;
  };
}

/** 重连补发只用到读面的这一位；接线函数不依赖其余方法，测试不必伪造整份读面。 */
type ReconnectReader = Pick<SentinelReader, "reconnect">;

/** 重连订阅用到的最小上下文：`on` 缺席时只登记 effect、不订阅。 */
interface ReconnectWiring {
  readonly effect: ClientCtx["effect"];
  readonly on?: ClientCtx["on"];
}

/** 重连补发是事件回调里的尽力而为：失败只能落一条告警，不能把派发失败。 */
async function reconnectVia(readerOf: () => ReconnectReader | undefined): Promise<void> {
  const current = readerOf();
  if (current === undefined) {
    return;
  }
  try {
    await current.reconnect();
  } catch (error: unknown) {
    // gates-allow: [silent-catch] 连接重建事件没有调用方可等：补发失败只能落告警，重抛会变成未处理拒绝。
    console.warn(`[sentinel] reconnect resume failed: ${String(error)}`);
  }
}

/** 连接恢复时让共享读面把挂起快照按原 fireAt 重新排上；失败只告警。 */
export function wireReconnect(
  ctx: ReconnectWiring,
  readerOf: () => ReconnectReader | undefined,
): void {
  ctx.effect(() => {
    const stop = ctx.on?.("connection/reset", () => {
      void reconnectVia(readerOf);
    });
    return () => {
      if (typeof stop === "function") {
        stop();
      }
    };
  }, "sentinel: reconnect resume");
}

/** 设置值只有布尔 / 数字 / 字符串与字符串数组：逐字段比较，不依赖上游快照的对象身份。 */
function sameConfigValue(
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
): boolean {
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) {
    return false;
  }
  return keys.every((key) => {
    const leftValue = left[key];
    const rightValue = right[key];
    if (Array.isArray(leftValue) && Array.isArray(rightValue)) {
      return (
        leftValue.length === rightValue.length &&
        leftValue.every((item, index) => Object.is(item, rightValue[index]))
      );
    }
    return Object.is(leftValue, rightValue);
  });
}

/** 把官方表单摊成页面认得的读者；只有字段真的变了才换引用，供 `useSyncExternalStore` 比较。
 *  上游即使每次重建快照对象或数组，这里也保持稳定引用。 */
function scopeOf(form: SharedForm): ConfigScope {
  const empty: Readonly<Record<string, unknown>> = Object.freeze({});
  let view: ReturnType<ConfigScope["getSnapshot"]> = {
    status: "loading",
    writable: false,
    value: empty,
    revision: undefined,
  };
  return {
    getSnapshot: () => {
      const next = form.getSnapshot();
      const value = next.value ?? empty;
      if (
        next.status !== view.status ||
        next.writable !== view.writable ||
        !sameConfigValue(value, view.value) ||
        next.revision !== view.revision
      ) {
        view = {
          status: next.status,
          writable: next.writable,
          value,
          revision: next.revision,
        };
      }
      return view;
    },
    subscribe: (listener) => form.subscribe(listener),
    set: (field, value) => form.set(field, value),
    unset: (field) => form.unset(field),
  };
}

/** 16px 分区图标：一个可辨认的几何形，颜色随主题（`currentColor`）。 */
function sectionIcon(active: boolean, size: number, shape: ReactNode): ReactNode {
  return createElement(
    "span",
    {
      className: "sentinel-icon",
      style: { width: size, height: size },
      "aria-hidden": true,
      "data-sentinel-section-icon": active ? "active" : "idle",
    },
    shape,
  );
}

function shieldShape(): ReactNode {
  return createElement("span", { className: "sentinel-glyph" }, "◈");
}

/**
 * 装配客户端条目。
 * @param ctx 宿主上下文（浏览器侧）
 */
export function apply(ctx: ClientCtx): void {
  const scope = scopeOf(ctx.configForms.get(SETTINGS_NS));
  const t = ctx.locale.bind(LOCALE_NS);
  if (!claimApply(ctx, "__dshSentinelCardApplied", "dsh-sentinel card")) {
    return;
  }
  const access = remoteAccessOf(ctx);
  // 读面以 `sentinel/state` 为根端点：remoteAccess 在时跟随它的准入翻转读写面是否可用；
  // 服务缺席（旧宿主 / 替身）时不设门，保持原有行为。
  let readAllowed = access === undefined;
  let resumeAllowed = access === undefined;
  if (access !== undefined) {
    ctx.effect(
      () =>
        access.whenAccess(ENDPOINT_STATE, () => {
          readAllowed = true;
          return () => {
            readAllowed = false;
          };
        }),
      "sentinel: remote access gate",
    );
    ctx.effect(
      () =>
        access.whenAccess(ENDPOINT_RESUME, () => {
          resumeAllowed = true;
          return () => {
            resumeAllowed = false;
          };
        }),
      "sentinel: remote access gate",
    );
  }
  // 一个条目只造一个读面：每个读面各挂一次 descriptor 会被网关判成重复挂载。
  let reader: SentinelReader | undefined;
  const readerOf = (): SentinelReader | undefined =>
    readAllowed ? (reader ??= createSentinelReader(ctx)) : undefined;
  ctx.effect(() => ctx.locale.register(LOCALE_NS, UI_MESSAGES), "sentinel: locale dictionaries");
  wireReconnect(ctx, () => (resumeAllowed ? readerOf() : undefined));
  const registerSection = (spec: SectionSpec): (() => void) => {
    const disposeSection = ctx.slots.inject("settings.section", () =>
      ctx.slots.register(
        {
          name: "settings.section",
          id: spec.id,
          order: spec.order,
          label: () => t(spec.navKey),
          locale: LOCALE_NS,
          inject: () => ({ t, scope, reader: readerOf() }),
        },
        (props: SectionProps & PageInject) =>
          createElement("div", { className: "sentinel-page" }, spec.render(props)),
      ),
    );
    const disposeIcon = ctx.slots.inject("settings.section.icon", () =>
      ctx.slots.register(
        { name: "settings.section.icon", id: spec.id, order: spec.order },
        (props: IconProps) => sectionIcon(props.active, props.size, shieldShape()),
      ),
    );
    return () => {
      if (typeof disposeSection === "function") {
        disposeSection();
      }
      if (typeof disposeIcon === "function") {
        disposeIcon();
      }
    };
  };
  const registerCard = (): (() => void) => {
    const disposeCard = ctx.slots.inject("plugins.bundle.config", () =>
      ctx.slots.register(
        {
          name: "plugins.bundle.config",
          key: BUNDLE_PACKAGE_NAME,
          locale: LOCALE_NS,
          inject: () => ({ t, scope, reader: readerOf() }),
        },
        (props: BundleConfigProps & PageInject) =>
          props.view === "page"
            ? createElement(
                "div",
                { className: "sentinel-page" },
                createElement(OverviewPage, { t, reader: props.reader }),
              )
            : createElement("p", { className: "dsu-muted" }, t("cardSubtitle")),
      ),
    );
    return () => {
      if (typeof disposeCard === "function") {
        disposeCard();
      }
    };
  };
  ctx.effect(() => {
    const disposers: (() => void)[] = [];
    const install = (actions: readonly string[], register: () => () => void): void => {
      if (access === undefined || actions.length === 0) {
        disposers.push(register());
        return;
      }
      disposers.push(installWhenAllowed(access, actions, register));
    };
    for (const spec of SECTIONS) {
      install(SECTION_ACTIONS[spec.id], () => registerSection(spec));
    }
    install(BUNDLE_ACTIONS, registerCard);
    return () => {
      for (const dispose of disposers.toReversed()) {
        dispose();
      }
    };
  }, "sentinel: settings sections");
}

export const inject = SENTINEL_CLIENT_INJECT_NAMES;
