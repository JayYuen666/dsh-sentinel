// test/scaffold.test.ts —— 骨架期的**形状契约**：双条目 bulkhead 拓扑、inject 面、客户端入口。

import { describe, it, onTestFinished } from "vitest";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import host, { SENTINEL_INJECT_NAMES, RUNTIME_SERVICE, apply as applyHost } from "../host.ts";
import pkg from "../package.json" with { type: "json" };
import settingsHost from "../settings-host.ts";
import { SETTINGS_READER, SETTINGS_NS } from "../lib/settings-names.ts";
import { LOCALE_NS, apply as applyClient, inject as clientInject } from "../src/client-entry.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");

/** 最小宿主面：只提供 provide；补一个 effect 收集器让装配期打开的经验库在用例结束后关闭。 */
function hostContextOf(provide: (name: string, value?: unknown) => void): Record<string, unknown> {
  const effects: (() => () => unknown)[] = [];
  onTestFinished(async () => {
    for (const entry of effects.toReversed()) {
      const dispose = entry();
      // oxlint-disable-next-line eslint/no-await-in-loop -- 释放顺序必须逆着挂载顺序，前一个落地后才轮到下一个
      await Promise.resolve(dispose());
    }
  });
  return {
    provide,
    effect: (factory: () => () => unknown): void => {
      effects.push(factory);
    },
  };
}

/** 运行条目 inject 的**期望名单**（独立写死，不从 `SENTINEL_INJECT_NAMES` 派生）。
 *  从实现派生等于让实现自证：删一项时两边一起变，测试照样绿。 */
const EXPECTED_RUNTIME_INJECT = [
  "tools",
  "settings",
  "std:timer",
  "agents",
  "sessions",
  "sessionProjections",
  "commands",
  "typert",
] as const;

/** 客户端 inject 的期望名单，同上独立写死。数据面按 `ctx.get("remote", false)` 当可选面读，不写进 inject。 */
const EXPECTED_CLIENT_INJECT = ["slots", "configForms", "locale"] as const;

/** 读 package.json 并收成索引面：它是外部 JSON，逐层探键比照抄一份镜像类型可靠。 */
async function pkgFaceOf(): Promise<Record<string, unknown>> {
  const raw = await readFile(path.join(PKG_DIR, "package.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  assert.ok(typeof parsed === "object" && parsed !== null, "package.json 必须是对象");
  // type-escape: JSON.parse 的静态类型就是 any/unknown，探键前先收成索引面
  return parsed as Record<string, unknown>;
}

/** 索引面取一层子对象（不是对象就判为失败，而不是让后续 Reflect.get 静默拿 undefined）。 */
function subFaceOf(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const child = parent[key];
  assert.ok(typeof child === "object" && child !== null, `package.json 的 ${key} 段必须是对象`);
  // type-escape: 已在本行断言过是对象，收成索引面继续探
  return child as Record<string, unknown>;
}

describe("bulkhead：双条目的拓扑", () => {
  it("运行条目不声明 Config（坏配置杀不掉闸门）", () => {
    // type-escape: 要证明的正是「这个键**不存在**」，类型面里本就没有它，只能收成索引面读运行时
    const runtimeFace = host as unknown as Record<string, unknown>;
    assert.equal(
      runtimeFace["Config"],
      undefined,
      "host.ts 一旦声明 Config，一行越界的 profile 配置就能让整条危险命令闸门 FAILED",
    );
  });

  it("设置条目持有严格 Config，inject 只含 settings", () => {
    const schema: unknown = settingsHost.Config;
    assert.ok(schema !== undefined, "settings-host.ts 必须持有严格 schema");
    assert.deepEqual([...settingsHost.inject], ["settings"]);
    // 设置条目 id 必须等于设置命名空间：`ctx.configForms.get(SETTINGS_NS)` 按它取共享表单。
    assert.equal(SETTINGS_NS, "sentinel-settings");
  });

  it("运行条目的 inject 名单逐项对齐（cordis 装配期门禁）", () => {
    assert.deepEqual([...SENTINEL_INJECT_NAMES], [...EXPECTED_RUNTIME_INJECT]);
    assert.deepEqual([...host.inject], [...EXPECTED_RUNTIME_INJECT]);
  });

  it("运行条目 provide 版本读数服务（可读的「装上了」判据）", async () => {
    const provided = new Map<string, unknown>();
    await applyHost(
      hostContextOf((name, value) => {
        provided.set(name, value);
      }),
    );
    const runtime = provided.get(RUNTIME_SERVICE);
    assert.ok(typeof runtime === "object" && runtime !== null);
    // type-escape: provide 的载荷在宿主侧是 unknown，这里只探 version 一位
    assert.equal(Reflect.get(runtime, "version"), pkg.version);
  });

  it("设置条目不 provide 取值接口时运行条目仍可装配（分家的意义）", async () => {
    await assert.doesNotReject(async () => {
      await applyHost(
        hostContextOf(() => {
          // 故意什么都不挂，模拟设置条目 FAILED 之后的状态
        }),
      );
    });
    assert.equal(SETTINGS_READER, "sentinelSettings");
  });
});

describe("客户端入口", () => {
  it("只导出单一入口的 inject 与 apply（仓根不放 client.ts）", () => {
    assert.deepEqual([...clientInject], [...EXPECTED_CLIENT_INJECT]);
    assert.equal(typeof applyClient, "function");
  });

  it("apply 走 effect 注册 locale 字典", async () => {
    const { fakeClientRig } = await import("./client/fake-ctx.ts");
    const rig = fakeClientRig();
    applyClient(rig.ctx);
    assert.equal(rig.localeNs, LOCALE_NS);
    const { dictionary } = rig;
    assert.ok(dictionary !== undefined, "locale 字典没有交上去");
    // 空串会被 t() 原样返回，界面一片空白比缺键更难查——字典里不许有。
    for (const [locale, entries] of Object.entries(dictionary)) {
      for (const [key, value] of Object.entries<string>(entries)) {
        assert.ok(value.trim().length > 0, `locale ${locale} 的键 ${key} 的值不能为空`);
      }
    }
    assert.ok(
      rig.effects.includes("sentinel: locale dictionaries"),
      "locale 注册必须挂在 effect 上，否则条目卸载后字典留在原地",
    );
  });
});

describe("package.json 与入口产物同源", () => {
  it("main / exports 指向的产物名与构建脚本一致", async () => {
    const face = await pkgFaceOf();
    assert.equal(face["name"], "@jayyuen66/dsh-sentinel");
    assert.equal(face["main"], "host.js");
    const entries = subFaceOf(face, "exports");
    assert.equal(entries["."], "./host.js");
    assert.equal(entries["./settings"], "./settings.js");
    assert.equal(entries["./client"], "./client.js");
    assert.equal(entries["./cordis.patch.yml"], "./cordis.patch.yml");
  });

  it("dsh 段声明 bundle.patch 与客户端外置清单", async () => {
    const face = await pkgFaceOf();
    const dsh = subFaceOf(face, "dsh");
    const bundle = subFaceOf(dsh, "bundle");
    assert.equal(bundle["patch"], "./cordis.patch.yml");
    const client = subFaceOf(dsh, "client");
    assert.equal(client["platform"], "web");
    assert.equal(client["immediately"], true);
    assert.deepEqual(client["external"], ["@jayyuen66/dsh-plugin-shared/client"]);
  });

  it("cordis.patch.yml 插入两条目并在顶层启用官方先读后改策略", async () => {
    const patch = await readFile(path.join(PKG_DIR, "cordis.patch.yml"), "utf8");
    assert.ok(patch.includes(`- id: ${SETTINGS_NS}`), "patch 缺设置条目行");
    assert.match(
      patch,
      new RegExp(`- id: ${SETTINGS_NS}\\n\\s+name: "@jayyuen66/dsh-sentinel/settings"`, "u"),
      "设置条目行必须紧跟 settings 入口",
    );
    assert.ok(patch.includes("- id: sentinel\n"), "patch 缺运行条目行");
    assert.ok(patch.includes("- id: fs-observation-policy"), "patch 缺官方先读后改策略的顶层覆盖");
    assert.ok(
      /fs-observation-policy[\s\S]*?disabled: false/u.test(patch),
      "先读后改策略必须被启用",
    );
    assert.ok(patch.includes("- id: dsh-plugin-shared"), "patch 缺 shared 供应行");
  });
});
