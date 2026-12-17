// test/build-client.test.ts —— 客户端产物的外置面、卡面同源，与两个跨包门禁（新鲜度、schema 覆盖）。

// 两个跨包 helper 都按「用例文件在 `test/` 下、包根是它的上一级」解析路径，因此本文件不能放进子目录；
// 它们登记的用例挂在调用方文件名下，所以本文件必须自带本地用例——只用 helper 的文件在 `vitest list`
// 里会被报成「No test suite found」，测试登记门禁据此判无证据。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { isExternalModule } from "../build-client.mjs";
import { SENTINEL_NAMESPACE } from "../lib/remote/schema.ts";
import { SENTINEL_LOCALE_NS } from "../src/ui-messages.ts";
import { declareClientFreshness } from "./client-freshness.ts";
import { declareSchemaCoverage } from "./schema-coverage.ts";

const PACKAGE_NAME = "@jayyuen66/dsh-sentinel";
const SETTINGS_ENTRY_ID = "sentinel-settings";

/** 五个部署值只读展示、不进设置卡写面，所以它们不需要页面上的绑定。 */
const DEPLOYMENT_REASON =
  "装配期读一次的部署值：不进设置卡写面，只能在 profile 的 config 里调，卡片只读展示";

/** 产物正文：Browser 侧的 ModuleLoader 包装不是 ESM，本文件只读文本，不执行它。 */
async function clientSource(): Promise<string> {
  return readFile(path.join(import.meta.dirname, "..", "client.js"), "utf8");
}

describe("客户端产物的外形", () => {
  it("按包名注册进 ModuleLoader 外壳", async () => {
    const source = await clientSource();
    assert.ok(source.includes("window.__ModuleLoader__.load({"), "产物缺 ModuleLoader 外壳");
    assert.ok(source.includes(`id: "${PACKAGE_NAME}"`), "外壳里的 id 必须与包名逐字相同");
  });

  it("只依赖宿主模块表里登记过的三项：react、zod 与 shared 客户端行", async () => {
    const source = await clientSource();
    const required = Array.from(
      source.matchAll(/require\((?<quote>["\u0027])(?<specifier>[^"\u0027]+)\k<quote>\)/gu),
      (match) => match.groups?.["specifier"] ?? "",
    );
    assert.deepEqual(
      required.toSorted((left, right) => left.localeCompare(right)),
      ["@jayyuen66/dsh-plugin-shared/client", "react", "zod"],
    );
  });

  it("五张分区页与插件详情卡都进了产物", async () => {
    const source = await clientSource();
    for (const sectionId of [
      "sentinel-overview",
      "sentinel-guard",
      "sentinel-gate",
      "sentinel-rescue",
      "sentinel-lessons",
    ]) {
      assert.ok(source.includes(sectionId), `产物里没有分区 ${sectionId}`);
    }
    assert.ok(source.includes("settings.section"), "产物里没有 settings.section 注册");
    assert.ok(source.includes("plugins.bundle.config"), "产物里没有插件详情卡注册");
    assert.ok(source.includes(SETTINGS_ENTRY_ID), "产物里没有设置条目 id");
  });

  it("五张分区的图标与详情卡都在产物里注册", async () => {
    const source = await clientSource();
    assert.ok(source.includes("settings.section.icon"), "产物里没有 settings.section.icon 注册");
    assert.ok(source.includes(SENTINEL_NAMESPACE), "产物里没有数据面命名空间");
    assert.ok(source.includes(SENTINEL_LOCALE_NS), "产物里没有界面字典命名空间");
  });
});

describe("外置判据：客户端运行时只放行宿主 seed 表真有的那些", () => {
  it("登记过的说明符外置", () => {
    for (const id of [
      "react",
      "react-dom",
      "react-dom/client",
      "zod",
      "@jayyuen66/dsh-plugin-shared/client",
    ]) {
      assert.equal(isExternalModule(id), true, `${id} 应外置`);
    }
  });

  it("react 家族里未登记的说明符当场失败而不是静默内联", () => {
    for (const id of ["react/jsx-dev-runtime", "react-dom/server"]) {
      assert.throws(() => isExternalModule(id), /不在外置清单/u, `${id} 应构建失败`);
    }
  });

  it("宿主模块表之外的第三方模块走常规打包（不外置、不报错）", () => {
    for (const id of ["lodash", "./local.ts", "@jayyuen66/dsh-plugin-shared/tool"]) {
      assert.equal(isExternalModule(id), false, `${id} 应打包进产物`);
    }
  });
});

await declareClientFreshness(import.meta.url);

await declareSchemaCoverage(import.meta.url, {
  allowUnbound: [
    { field: "maxRootDepth", reason: DEPLOYMENT_REASON },
    { field: "gateStdoutMaxBytes", reason: DEPLOYMENT_REASON },
    { field: "digestTimeoutMs", reason: DEPLOYMENT_REASON },
    { field: "decayIntervalMs", reason: DEPLOYMENT_REASON },
    { field: "maxInjectedRules", reason: DEPLOYMENT_REASON },
  ],
});
