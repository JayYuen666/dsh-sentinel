// test/gate/roots.test.ts —— 从被编辑的文件向上找项目根：停点、深度上限与清单探测。
//
// 这一层全部走真实文件系统：它对「读不到 / 读坏了」的回答就是字段缺失，用内存替身测不出那条判据。

import { afterEach, beforeEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PKG_MANIFEST,
  PYPROJECT_MANIFEST,
  ROOT_MARKERS,
  TSCONFIG_MANIFEST,
  findManifestRoot,
  projectRootsOf,
  probeProjectRoot,
  rootForFileOf,
  stripJsonc,
  workspaceRootUpgrade,
} from "../../lib/gate/roots.ts";
import type { ProjectRoot } from "../../lib/gate/engine.ts";

const WORKSPACE = "pnpm-workspace.yaml";
const MONO = "mono";
const APP = "app";
const NO_GATES = (): readonly unknown[] => [];

let sandbox: string;

/** 撞到深度上限时什么都不做：多数用例不关心这条回调。 */
const NO_DEPTH_LIMIT = (): void => {
  /* empty: 这几条用例不校验深度上限回调 */
};

const R_PKG = "r/package.json";
const CS_PROJECT = "App.csproj";
const R_TSCONFIG = "r/tsconfig.json";
const R_SRC_A = "r/src/a.ts";

/** 在沙箱里落一个文件（父目录自动建出来），返回它的绝对路径。 */
function put(relative: string, body = ""): string {
  const target = path.join(sandbox, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, body);
  return target;
}

function dirOf(relative: string): string {
  return path.join(sandbox, relative);
}

describe("清单根与工程根换算", () => {
  beforeEach(() => {
    sandbox = mkdtempSync(path.join(os.tmpdir(), "sentinel-roots-"));
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  describe("清单名常量", () => {
    it("三个常用清单名逐字固定", () => {
      assert.equal(PKG_MANIFEST, "package.json");
      assert.equal(TSCONFIG_MANIFEST, "tsconfig.json");
      assert.equal(PYPROJECT_MANIFEST, "pyproject.toml");
    });

    it("停点只认清单：连一个配置文件名都不在表里", () => {
      assert.deepEqual(
        [...ROOT_MARKERS],
        [
          "package.json",
          "pyproject.toml",
          "Cargo.toml",
          "go.mod",
          WORKSPACE,
          "requirements.txt",
          "ruff.toml",
          ".ruff.toml",
          "pytest.ini",
          "tox.ini",
          "setup.cfg",
          "mypy.ini",
          ".mypy.ini",
          "pylintrc",
          ".pylintrc",
          "Gemfile",
          "Rakefile",
          "pom.xml",
          "MODULE.bazel",
          "WORKSPACE",
          "WORKSPACE.bazel",
          "build.gradle",
          "build.gradle.kts",
          "CMakeLists.txt",
          "Makefile",
          "composer.json",
          "phpunit.xml",
          "phpunit.xml.dist",
        ],
      );
      const markers: readonly string[] = ROOT_MARKERS;
      for (const config of [".eslintrc.json", ".prettierrc", "vitest.config.ts", "biome.json"]) {
        assert.equal(markers.includes(config), false, config);
      }
    });
  });

  describe("findManifestRoot", () => {
    it("从文件所在目录向上走到最近的清单根", () => {
      put("r/src/deep/a.ts");
      put(R_PKG, "{}");
      const found = findManifestRoot(path.join(dirOf("r/src/deep"), "a.ts"), 10);
      assert.deepEqual(found, { root: dirOf("r"), hitDepthLimit: false });
    });

    it("停在自己所在目录的清单上，不越级", () => {
      put(R_PKG, "{}");
      put("r/sub/pyproject.toml", "");
      const found = findManifestRoot(path.join(dirOf("r/sub"), "x.py"), 10);
      assert.equal(found.root, dirOf("r/sub"));
    });

    it("只看清单不看配置：只有 .eslintrc 的目录不算根", () => {
      put("r/.eslintrc.json", "{}");
      put(R_PKG, "{}");
      put(R_SRC_A);
      const found = findManifestRoot(path.join(dirOf("r/src"), "a.ts"), 10);
      assert.equal(found.root, dirOf("r"));
    });

    it("maxDepth 为 0 时直接判撞上限", () => {
      put(R_PKG, "{}");
      const found = findManifestRoot(path.join(dirOf("r"), "a.ts"), 0);
      assert.deepEqual(found, { root: undefined, hitDepthLimit: true });
    });

    it("层数不够时带 hitDepthLimit：门禁没跑必须能解释", () => {
      put(R_SRC_A);
      put(R_PKG, "{}");
      const limited = findManifestRoot(path.join(dirOf("r/src"), "a.ts"), 1);
      assert.deepEqual(limited, { root: undefined, hitDepthLimit: true });
      const enough = findManifestRoot(path.join(dirOf("r/src"), "a.ts"), 2);
      assert.deepEqual(enough, { root: dirOf("r"), hitDepthLimit: false });
    });

    it(".NET 工程文件按形状当清单", () => {
      put("r/App.csproj", "<Project />");
      put("r/src/a.cs");
      const found = findManifestRoot(path.join(dirOf("r/src"), "a.cs"), 10);
      assert.equal(found.root, dirOf("r"));
    });
  });

  describe("workspaceRootUpgrade", () => {
    it("子根之上有伞工作区清单时升级到伞根", () => {
      put(`${MONO}/${WORKSPACE}`, "");
      put(`${MONO}/${APP}/package.json`, "{}");
      assert.equal(workspaceRootUpgrade(dirOf(`${MONO}/${APP}`), 10), dirOf(MONO));
    });

    it("上面没有伞工作区清单时原样返回子根", () => {
      put(`${MONO}/${APP}/package.json`, "{}");
      assert.equal(workspaceRootUpgrade(dirOf(`${MONO}/${APP}`), 10), dirOf(`${MONO}/${APP}`));
    });

    it("层数不够时不升级", () => {
      put(`${MONO}/${WORKSPACE}`, "");
      put(`${MONO}/a/${APP}/package.json`, "{}");
      const sub = dirOf(`${MONO}/a/${APP}`);
      assert.equal(workspaceRootUpgrade(sub, 1), sub);
    });
  });

  describe("stripJsonc", () => {
    it("剥行注释与块注释", () => {
      const text = stripJsonc('{\n  // 前端\n  "aa": 1 /* 中间 */\n}');
      assert.deepEqual(JSON.parse(text), { aa: 1 });
    });

    it("剥尾逗号（对象与数组都剥）", () => {
      const text = stripJsonc('{"aa": [1, 2, ], "bb": 3,}');
      assert.deepEqual(JSON.parse(text), { aa: [1, 2], bb: 3 });
    });

    it("字符串里的注释记号与逗号一律不动", () => {
      const text = stripJsonc('{"url": "http://a/b", "ss": "x, ]"}');
      assert.deepEqual(JSON.parse(text), { url: "http://a/b", ss: "x, ]" });
    });

    it("转义引号不会把字符串提前结束", () => {
      const text = stripJsonc(String.raw`{"ss": "a\" // 不是注释\"", "tt": 1}`);
      assert.deepEqual(JSON.parse(text), { ss: 'a" // 不是注释"', tt: 1 });
    });

    it("纯 JSON 原样通过", () => {
      assert.equal(stripJsonc('{"a":1}'), '{"a":1}');
    });
  });

  describe("probeProjectRoot：只登记读到的事实", () => {
    it("空目录登记成空清单", () => {
      mkdirSync(dirOf("empty"), { recursive: true });
      assert.deepEqual(probeProjectRoot(dirOf("empty")), { root: dirOf("empty"), files: [] });
    });

    it("根目录不存在时按空清单登记而不是抛错", () => {
      assert.deepEqual(probeProjectRoot(dirOf("nope")), { root: dirOf("nope"), files: [] });
    });

    it(".NET 工程文件也按清单登记", () => {
      put(`r/${CS_PROJECT}`, "<Project />");
      assert.deepEqual(probeProjectRoot(dirOf("r")).files, [CS_PROJECT]);
    });

    it("清单名是目录时按读不到处理", () => {
      mkdirSync(dirOf(R_TSCONFIG), { recursive: true });
      assert.equal("tsconfigReferences" in probeProjectRoot(dirOf("r")), false);
    });

    it("只登记真正在盘上的清单名", () => {
      put(R_PKG, "{}");
      put("r/pnpm-lock.yaml", "");
      const probe = probeProjectRoot(dirOf("r"));
      assert.deepEqual(probe.files, [PKG_MANIFEST, "pnpm-lock.yaml"]);
    });

    it("有界嵌套标记与 tsconfig 也在登记面里", () => {
      put(R_PKG, "{}");
      put("r/src/main/java/Main.java");
      put(R_TSCONFIG, "{}");
      const probe = probeProjectRoot(dirOf("r"));
      assert.equal(probe.files.includes("src/main/java"), true);
      assert.equal(probe.files.includes(TSCONFIG_MANIFEST), true);
    });

    it("package.json 的 scripts 只收非空字符串声明", () => {
      const body = JSON.stringify({
        scripts: {
          check: "tsc --noEmit",
          empty: "",
          list: ["a", "b"],
          blank: [],
          mixed: ["a", ""],
          spaces: "   ",
        },
      });
      put(R_PKG, body);
      // npm 规范里 scripts 的值必须是字符串；数组是 Composer 的形状，不能当 pnpm 的声明。
      assert.deepEqual(probeProjectRoot(dirOf("r")).scripts, ["check"]);
    });

    it("composer.json 的 scripts 允许非空字符串数组", () => {
      put(
        "r/composer.json",
        JSON.stringify({
          scripts: {
            test: ["@php vendor/bin/phpunit"],
            check: "php -l",
            blank: [],
            mixed: ["a", ""],
            spaces: ["  "],
            weird: [1],
          },
        }),
      );
      assert.deepEqual(probeProjectRoot(dirOf("r")).composerScripts, ["test", "check"]);
    });

    it("带 UTF-8 BOM 的清单仍按正常 JSON 解析", () => {
      put(R_PKG, `\uFEFF${JSON.stringify({ scripts: { check: "tsc" } })}`);
      assert.deepEqual(probeProjectRoot(dirOf("r")).scripts, ["check"]);
      put("r/tsconfig.json", `\uFEFF${JSON.stringify({ references: [{ path: "./a" }] })}`);
      assert.equal(probeProjectRoot(dirOf("r")).tsconfigReferences, true);
    });

    it("package.json 读坏时不写 scripts 字段", () => {
      put(R_PKG, "{ 坏 JSON");
      assert.equal("scripts" in probeProjectRoot(dirOf("r")), false);
    });

    it("没有 package.json 就没有 scripts 字段", () => {
      put("r/README.md");
      assert.equal("scripts" in probeProjectRoot(dirOf("r")), false);
    });

    it("makefile 与 Rakefile 的声明目标各自登记", () => {
      put("r/Makefile", "check:\n\techo ok\nbuild:\n\techo b\nVERSION := 1");
      put("r/Rakefile", "task :check do\nend\ntask test: [:check]");
      const probe = probeProjectRoot(dirOf("r"));
      assert.deepEqual(probe.makeTargets ?? [], ["check", "build"]);
      assert.deepEqual(probe.rakeTargets ?? [], ["check", "test"]);
    });

    it("pom.xml 里有质量插件才标记 verify 已配置", () => {
      put("r/pom.xml", "<project><artifactId>maven-checkstyle-plugin</artifactId></project>");
      assert.equal(probeProjectRoot(dirOf("r")).mavenVerifyConfigured, true);
      put("s/pom.xml", "<project><artifactId>other</artifactId></project>");
      assert.equal(probeProjectRoot(dirOf("s")).mavenVerifyConfigured, false);
    });

    it("python 配置分散在三份文件里也能折全", () => {
      put("r/pyproject.toml", "[tool.ruff]\nline-length = 100\n[tool.ruff.format]\n[tool.mypy]\n");
      put("r/setup.cfg", "[flake8]\nmax-line-length = 100\n[tool:pytest]\n[pylint]\n");
      put("r/tox.ini", "[pytest]\n");
      const probe = probeProjectRoot(dirOf("r"));
      assert.equal(probe.ruffConfigured, true);
      assert.equal(probe.ruffFormatConfigured, true);
      assert.equal(probe.mypyConfigured, true);
      assert.equal(probe.pytestConfigured, true);
      assert.equal(probe.flake8Configured, true);
      assert.equal(probe.pylintConfigured, true);
    });

    it("pylint 只认 pyproject 与 setup.cfg，tox.ini 里的 [pylint] 不算", () => {
      put("r/tox.ini", "[pylint]\n");
      assert.equal("pylintConfigured" in probeProjectRoot(dirOf("r")), false);
    });

    it("独立的 ruff.toml 本身就算 ruff 已配置，[format] 段单独认", () => {
      put("r/ruff.toml", '[format]\nquote-style = "double"\n');
      const probe = probeProjectRoot(dirOf("r"));
      assert.equal(probe.ruffConfigured, true);
      assert.equal(probe.ruffFormatConfigured, true);
    });

    it("没有对应清单时一律不写 Python 开关", () => {
      put("r/README.md");
      const probe = probeProjectRoot(dirOf("r"));
      assert.equal("ruffConfigured" in probe, false);
      assert.equal("pytestConfigured" in probe, false);
    });

    it("tsconfig 的 references 只要有一条带非空 path 就算", () => {
      put(R_TSCONFIG, '{\n  // 注释\n  "references": [{ "path": "./a" }],\n}');
      assert.equal(probeProjectRoot(dirOf("r")).tsconfigReferences, true);
      put("s/tsconfig.json", '{"references": [{ "path": "" }],}');
      assert.equal(probeProjectRoot(dirOf("s")).tsconfigReferences, false);
      put("t/tsconfig.json", "{ 坏");
      assert.equal("tsconfigReferences" in probeProjectRoot(dirOf("t")), false);
    });
  });

  describe("rootForFileOf：升级只在需要时发生", () => {
    it("子根自己给得出门禁时不上移", () => {
      put(`${MONO}/${WORKSPACE}`, "");
      put(`${MONO}/package.json`, JSON.stringify({ scripts: { check: "tsc" } }));
      put(`${MONO}/${APP}/package.json`, "{}");
      const detect = (root: ProjectRoot): readonly unknown[] =>
        root.root === dirOf(`${MONO}/${APP}`) ? [1] : [];
      const chosen = rootForFileOf(dirOf(`${MONO}/${APP}`), 10, detect);
      assert.equal(chosen.root, dirOf(`${MONO}/${APP}`));
    });

    it("子根给不出门禁且外层给得出时升级到伞根", () => {
      put(`${MONO}/${WORKSPACE}`, "");
      put(`${MONO}/package.json`, JSON.stringify({ scripts: { check: "tsc" } }));
      put(`${MONO}/${APP}/package.json`, "{}");
      const detect = (root: ProjectRoot): readonly unknown[] =>
        root.root === dirOf(MONO) ? [1] : [];
      const chosen = rootForFileOf(dirOf(`${MONO}/${APP}`), 10, detect);
      assert.equal(chosen.root, dirOf(MONO));
    });

    it("外层虽然带 workspace 清单但自己给不出门禁时留在子根", () => {
      put(`${MONO}/${WORKSPACE}`, "");
      put(`${MONO}/package.json`, "{}");
      put(`${MONO}/${APP}/package.json`, "{}");
      const chosen = rootForFileOf(dirOf(`${MONO}/${APP}`), 10, NO_GATES);
      assert.equal(chosen.root, dirOf(`${MONO}/${APP}`));
    });

    it("上面没有伞工作区时原样留在子根", () => {
      put(`${MONO}/${APP}/package.json`, "{}");
      const chosen = rootForFileOf(dirOf(`${MONO}/${APP}`), 10, NO_GATES);
      assert.equal(chosen.root, dirOf(`${MONO}/${APP}`));
    });
  });

  describe("projectRootsOf：一批文件折成去重的根", () => {
    it("同一棵子树里的文件只出一个根", () => {
      put(R_PKG, "{}");
      put(R_SRC_A);
      put("r/src/b.ts");
      const files = [path.join(dirOf("r/src"), "a.ts"), path.join(dirOf("r/src"), "b.ts")];
      const roots = projectRootsOf(files, 10, NO_GATES, NO_DEPTH_LIMIT);
      assert.deepEqual(
        roots.map((root) => root.root),
        [dirOf("r")],
      );
    });

    it("没有清单的文件被跳过，不产生根", () => {
      put("r/a.ts");
      put("r/b.ts");
      const files = [path.join(dirOf("r"), "a.ts"), path.join(dirOf("r"), "b.ts")];
      assert.deepEqual(projectRootsOf(files, 10, NO_GATES, NO_DEPTH_LIMIT), []);
    });

    it("撞到深度上限的文件逐条交给回调", () => {
      put("r/deep/a.ts");
      put(R_PKG, "{}");
      const file = path.join(dirOf("r/deep"), "a.ts");
      const seen: string[] = [];
      assert.deepEqual(
        projectRootsOf([file], 1, NO_GATES, (hit) => {
          seen.push(hit);
        }),
        [],
      );
      assert.deepEqual(seen, [file]);
    });

    it("每个清单根只探一次（结果按出现顺序）", () => {
      put("a/package.json", "{}");
      put("b/package.json", "{}");
      put("a/x.ts");
      put("b/y.ts");
      put("a/z.ts");
      const calls: string[] = [];
      const detect = (root: ProjectRoot): readonly unknown[] => {
        calls.push(root.root);
        return [1];
      };
      const files = ["a/x.ts", "b/y.ts", "a/z.ts"].map((rel) => path.join(sandbox, rel));
      const roots = projectRootsOf(files, 10, detect, NO_DEPTH_LIMIT);
      assert.deepEqual(
        roots.map((root) => root.root),
        [dirOf("a"), dirOf("b")],
      );
      assert.deepEqual(calls, [dirOf("a"), dirOf("b")]);
    });
  });
});
