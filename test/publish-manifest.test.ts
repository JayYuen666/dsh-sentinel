// test/publish-manifest.test.ts —— 出货面的形状锁：随包发布的文件、入口、依赖段与措辞。
//
// 为什么要有：`files` 漏一项、`exports` 指向未发布的产物、`publishConfig` 多一位，都不会让任何
// 功能用例失败——它们只在**装到用户 profile 里之后**才现形（装得上、跑不了、或者少一张详情页）。
// 所以这里逐条把出货面的判据写死，期望值独立写在本文件里，不从 package.json 现量派生。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const PACKAGE_NAME = "@jayyuen66/dsh-sentinel";
const HOST_SCOPE = "@deepseek-ai/";
const CHANGELOG = "CHANGELOG.md";
const NOTICES = "THIRD_PARTY_NOTICES.md";

/** 随包发布的静态入口：`files` 必须逐条覆盖（`exports` 指向的东西不发货 = 装完就解析不到）。 */
const SHIPPED_ENTRIES: readonly string[] = [
  "icon.svg",
  "locale/zh.json",
  "locale/en.json",
  "README.md",
  "README.zh-CN.md",
  CHANGELOG,
  NOTICES,
  "cordis.patch.yml",
];

/** 运行期产物：由构建脚本产出，不在版本库里，但必须出现在 `files` 里。 */
const RUNTIME_ARTIFACTS: readonly string[] = ["host.js", "settings.js", "client.js"];

/** 详情页必须随包发布（`meta.detail` 指向它，缺了插件页就退回读 README）。 */
const DETAIL_DOCS: readonly string[] = ["docs/DETAIL.md", "docs/DETAIL.zh.md"];

/** npm 只无条件附带这几类；其余一切要发货都得进 `files`。 */
const ALWAYS_SHIPPED = ["package.json", "README.md", "LICENSE"] as const;
/** devDependencies 上宿主包用的精确版本形。 */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-\w+(?:\.\d+)?)?$/u;
const ALLOWED_PUBLISH_CONFIG = ["access", "registry"] as const;

/** 注释与文档里不许出现的内部指涉：绝对路径会把作者机器带进发布物。 */
const FORBIDDEN_IN_TEXT: readonly (readonly [string, RegExp])[] = [
  ["日期", /\b(?:19|20)\d{2}-\d{2}-\d{2}\b/u],
  ["本机绝对路径", /(?<![\w.])\/(?:Users|home|root|mnt)\/[\w.-]+/u],
  ["Windows 用户目录", /\b[A-Za-z]:\\Users\\/u],
];
const COMMENT_SCAN_FILES: readonly string[] = [
  "host.ts",
  "settings-host.ts",
  "README.md",
  "README.zh-CN.md",
  "docs/DETAIL.md",
  "docs/DETAIL.zh.md",
  CHANGELOG,
  NOTICES,
];

/** 读 manifest 并收成索引面：它是外部 JSON，探键前先过一遍形状。 */
function manifestOf(): Record<string, unknown> {
  const raw = readFileSync(path.join(PKG_DIR, "package.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  assert.ok(typeof parsed === "object" && parsed !== null, "package.json 必须是对象");
  // type-escape: JSON.parse 交回的是 unknown，收成索引面后逐键探
  return parsed as Record<string, unknown>;
}

function recordOf(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const child = parent[key];
  assert.ok(typeof child === "object" && child !== null, `package.json 的 ${key} 段必须是对象`);
  // type-escape: 已断言是对象，收成索引面继续探
  return child as Record<string, unknown>;
}

function stringsOf(value: unknown, where: string): string[] {
  assert.ok(Array.isArray(value), `${where} 必须是数组`);
  return value.map((item: unknown) => {
    assert.equal(typeof item, "string", `${where} 的每一项都必须是字符串`);
    return String(item);
  });
}

/** `files` 的一项覆盖了哪个相对路径：目录项按前缀、通配项按后缀、其余按精确相等。 */
function coveredBy(files: readonly string[], target: string): boolean {
  return files.some((entry) => {
    if (entry === target) {
      return true;
    }
    if (entry.includes("*")) {
      const suffix = entry.slice(entry.lastIndexOf("*")).replace(/^\*/u, "");
      return target.endsWith(suffix);
    }
    return target.startsWith(`${entry}/`);
  });
}

/** 展开一项 exports 目标：通配项按盘上的实际文件展开，其余原样交回。 */
function expandOf(rel: string): string[] {
  if (!rel.includes("*")) {
    return [rel];
  }
  const dir = path.posix.dirname(rel);
  const suffix = rel.slice(rel.lastIndexOf("*") + 1);
  const abs = path.join(PKG_DIR, dir);
  if (!existsSync(abs)) {
    return [];
  }
  return readdirSync(abs)
    .map((name) => path.posix.join(dir, name))
    .filter((item) => item.endsWith(suffix))
    .toSorted((left, right) => left.localeCompare(right));
}

/** 取注释行：`.md` 全量，`.ts` 只取 `//` 与块注释行（行首 `*` 也算）。 */
function commentLinesOf(file: string, text: string): string[] {
  if (file.endsWith(".md")) {
    return text.split(/\r?\n/u);
  }
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("//") || line.startsWith("*") || line.startsWith("/*"));
}

describe("出货面：files 与入口", () => {
  const manifest = manifestOf();
  const files = stringsOf(manifest["files"], "files");

  it("包名与入口名对得上", () => {
    assert.equal(manifest["name"], PACKAGE_NAME);
    assert.equal(manifest["main"], "host.js");
  });

  it("每个 exports 目标都进 files 且在盘上", () => {
    const exportsFace = recordOf(manifest, "exports");
    const entries = Object.entries(exportsFace).filter(([subpath]) => subpath !== "./package.json");
    assert.notEqual(entries.length, 0, "exports 必须有 package.json 之外的子路径");
    for (const [subpath, target] of entries) {
      assert.equal(typeof target, "string", `exports 的 ${subpath} 必须是字符串目标`);
      const rel = String(target).replace(/^\.\//u, "");
      const expanded = expandOf(rel);
      assert.notEqual(expanded.length, 0, `exports 的 ${subpath} → ${rel} 在盘上展开为空`);
      for (const real of expanded) {
        assert.ok(coveredBy(files, real), `exports 的 ${subpath} → ${real} 没有进 files`);
        assert.ok(existsSync(path.join(PKG_DIR, real)), `${real} 不在盘上：入口指向了没构建的产物`);
      }
    }
  });

  it("运行期产物、静态入口与详情页都在 files 里", () => {
    for (const rel of [...RUNTIME_ARTIFACTS, ...SHIPPED_ENTRIES, ...DETAIL_DOCS]) {
      assert.ok(coveredBy(files, rel), `${rel} 没有进 files：装到 profile 里会缺这一份`);
    }
  });

  it("第三方归属声明随包发布（npm 不会自动附带它）", () => {
    // 判据前提：npm 只无条件附带 ALWAYS_SHIPPED 那三份。
    const alwaysShipped: readonly string[] = ALWAYS_SHIPPED;
    assert.ok(!alwaysShipped.includes(NOTICES), "判据前提变了：npm 开始自动附带它");
    assert.ok(coveredBy(files, NOTICES), "许可与归属声明必须进 files");
  });

  it("docs 紧跟 locale 资源之后（根门 test/detail-doc.test.mjs 逐位锁定）", () => {
    const localeIndex = files.findIndex((entry) => entry.startsWith("locale/"));
    assert.notEqual(localeIndex, -1, "files 必须列出 locale 资源");
    assert.equal(files[localeIndex + 2], "docs", "docs 必须落在 locale 两项之后的第三位");
  });

  it("publishConfig 只留 access 与 registry", () => {
    const publishConfig = recordOf(manifest, "publishConfig");
    assert.deepEqual(Object.keys(publishConfig).toSorted(), [...ALLOWED_PUBLISH_CONFIG]);
    assert.equal(publishConfig["access"], "public");
  });
});

/** 与宿主分属不同家族线的三个：cordis 组（含 timer 插件）与 schemastery 各走各的版本表。 */
const SELF_PINNED_FAMILIES = new Set<string>([
  "@deepseek-ai/cordis",
  "@deepseek-ai/cordis-plugin-timer",
  "@deepseek-ai/schemastery",
]);

describe("出货面：依赖段", () => {
  const manifest = manifestOf();
  const dev = recordOf(manifest, "devDependencies");
  const peer = recordOf(manifest, "peerDependencies");
  const engines = recordOf(manifest, "engines");

  it("宿主包不进 dependencies：它们由宿主实例提供", () => {
    const deps = recordOf(manifest, "dependencies");
    for (const name of Object.keys(deps)) {
      assert.ok(!name.startsWith("@deepseek-ai/"), `${name} 不能写进 dependencies`);
    }
  });

  it("devDependencies 的宿主包全部精确钉版，且同一条线", () => {
    const pinned = Object.entries(dev).filter(([name]) => name.startsWith(HOST_SCOPE));
    assert.notEqual(pinned.length, 0, "devDependencies 必须声明宿主包");
    for (const [name, version] of pinned) {
      assert.match(String(version), EXACT_VERSION, `${name} 必须精确钉版`);
    }
    const versions = new Set(
      pinned
        .filter(([name]) => !SELF_PINNED_FAMILIES.has(name))
        .map(([, version]) => String(version)),
    );
    assert.equal(versions.size, 1, `宿主包出现了多条版本线：${[...versions].join(", ")}`);
  });

  it("peer 的宿主线与 engines.dsh 同一条范围", () => {
    const hostPeers = Object.entries(peer).filter(
      ([name]) => name !== "react" && name !== "react-dom" && name !== "@deepseek-ai/schemastery",
    );
    assert.notEqual(hostPeers.length, 0, "peerDependencies 必须声明宿主包");
    for (const [name, range] of hostPeers) {
      assert.ok(name.startsWith(HOST_SCOPE), `peer 里出现了非宿主包 ${name}`);
      assert.match(String(range), /^\^/u, `${name} 的 peer 必须写 caret 范围`);
    }
    const ranges = new Set(hostPeers.map(([, range]) => String(range)));
    assert.deepEqual(
      [...ranges],
      [String(engines["dsh"])],
      "peer 的宿主线与 engines.dsh 必须同一条",
    );
  });

  it("schemastery 与 react 的 peer 写 caret、dev 写精确", () => {
    assert.match(String(peer["@deepseek-ai/schemastery"]), /^\^/u);
    assert.match(String(dev["@deepseek-ai/schemastery"]), /^\d/u);
    assert.match(String(peer["react"]), /^\^/u);
    assert.equal(dev["react"], "catalog:");
  });
});

describe("出货面：措辞与版本", () => {
  it("注释与文档里没有日期、本机绝对路径这类内部指涉", () => {
    const offenders: string[] = [];
    for (const file of COMMENT_SCAN_FILES) {
      const text = readFileSync(path.join(PKG_DIR, file), "utf8");
      for (const line of commentLinesOf(file, text)) {
        for (const [label, pattern] of FORBIDDEN_IN_TEXT) {
          if (pattern.test(line)) {
            offenders.push(`${file}: ${label}: ${line.slice(0, 100)}`);
          }
        }
      }
    }
    assert.deepEqual(offenders, [], "发布物里不该出现作者机器与流水日期");
  });

  it("changelog 顶部版本标题等于 manifest 的 version", () => {
    const manifest = manifestOf();
    const changelog = readFileSync(path.join(PKG_DIR, CHANGELOG), "utf8");
    const heading = /^##\s+(?<version>\S+)\s*$/mu.exec(changelog)?.groups?.["version"];
    assert.equal(heading, String(manifest["version"]));
  });
});
