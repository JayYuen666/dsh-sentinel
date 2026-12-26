// test/gate/registry.test.ts —— pnpm lockfile 直接依赖解析与 registry 核对的单测。

import { afterAll, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  checkRegistryDependencies,
  lookupPackage,
  readDirectDependencies,
  registryBaseUrl,
} from "../../lib/gate/registry.ts";

const SCOPED_PKG = "@scope/pkg";
const LOCKFILE = String.raw`lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      '@scope/pkg':
        specifier: ^1.2.3
        version: 1.2.3(@scope/peer@4.0.0)
      linked:
        specifier: link:../linked
        version: link:../linked
    devDependencies:
      zod:
        specifier: ^3.25.0
        version: 3.25.76
    optionalDependencies:
      optional-pkg:
        specifier: ^2.0.0
        version: 2.0.0

  packages/other:
    dependencies:
      ignored:
        specifier: ^9.0.0
        version: 9.0.0

packages:

  '@scope/pkg@1.2.3':
    resolution: {integrity: sha512-x}
`;

const NPM_REGISTRY = "https://registry.npmjs.org/";
const EXAMPLE_REGISTRY = "https://registry.example.test/";
const EXAMPLE_NPM_REGISTRY = "https://registry.example.test/npm/";

let dir: string;

/** 假 fetch：按调用次数返回预设响应；参数不参与断言，URL 由单独用例覆盖。 */
function fetchOf(handler: (url: string) => Response | Promise<Response>): typeof fetch {
  return async (input: string | URL | Request): Promise<Response> => {
    let url: string;
    if (typeof input === "string") {
      url = input;
    } else if (input instanceof URL) {
      url = input.toString();
    } else {
      const { url: requestUrl } = input;
      url = requestUrl;
    }
    return handler(url);
  };
}

/** 清掉 registry 环境变量后执行；npm 生命周期会注入 npm_config_registry，不能让它盖住项目 .npmrc。 */
async function withoutRegistryEnv<Value>(run: () => Promise<Value>): Promise<Value> {
  const keys = ["npm_config_registry", "NPM_CONFIG_REGISTRY", "PNPM_REGISTRY"] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of keys) {
    saved.set(key, process.env[key]);
    Reflect.deleteProperty(process.env, key);
  }
  try {
    return await run();
  } finally {
    for (const key of keys) {
      const value = saved.get(key);
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
  }
}

/** 假 fetch：挂起直到收到 abort；用来锁定超时与外部取消的出口。 */
const slowFetch: typeof fetch = (_input, init) => {
  const { promise, reject } = Promise.withResolvers<Response>();
  init?.signal?.addEventListener("abort", () => {
    reject(new Error("aborted"));
  });
  return promise;
};

/** 一个最小 packument。 */
function packument(versions: readonly string[]): Response {
  const versionsByName = Object.fromEntries(versions.map((version) => [version, {}]));
  return Response.json({ versions: versionsByName });
}

describe("registry fixtures", () => {
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "sentinel-registry-"));
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), LOCKFILE, "utf8");
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("readDirectDependencies", () => {
    it("只读根 importer 的 dependencies/devDependencies/optionalDependencies", () => {
      const deps = readDirectDependencies(path.join(dir, "pnpm-lock.yaml"));
      assert.deepEqual(deps, [
        { name: SCOPED_PKG, version: "1.2.3" },
        { name: "zod", version: "3.25.76" },
        { name: "optional-pkg", version: "2.0.0" },
      ]);
    });

    it("根 importer 没有依赖时返回空数组（不需要安装）", () => {
      const empty = path.join(dir, "empty-lock.yaml");
      writeFileSync(
        empty,
        "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies: {}\n",
        "utf8",
      );
      assert.deepEqual(readDirectDependencies(empty), []);
    });

    it("没有 importers 段或文件读不到时返回 undefined", () => {
      const legacy = path.join(dir, "legacy-lock.yaml");
      writeFileSync(legacy, "lockfileVersion: 5.4\n\ndependencies:\n  zod: 3.25.76\n", "utf8");
      assert.equal(readDirectDependencies(legacy), undefined);
      assert.equal(readDirectDependencies(path.join(dir, "missing-lock.yaml")), undefined);
    });

    it("同一 importer 重复出现时不覆盖已收集的依赖", () => {
      const file = path.join(dir, "duplicate-importer.yaml");
      writeFileSync(
        file,
        String.raw`lockfileVersion: '9.0'

importers:

  orphan: value
  .:
    dependencies:
      first:
        specifier: ^1.0.0
        version: 1.0.0
    scripts:
      ignored:
        version: 9.9.9
  .:
    dependencies:
      second:
        specifier: ^2.0.0
        version: 2.0.0
`,
        "utf8",
      );
      assert.deepEqual(readDirectDependencies(file), [
        { name: "first", version: "1.0.0" },
        { name: "second", version: "2.0.0" },
      ]);
    });

    it("行内依赖段逐项解析，坏项与非 registry 值跳过，非依赖段不误收", () => {
      const file = path.join(dir, "inline-lock.yaml");
      writeFileSync(
        file,
        [
          "lockfileVersion: '9.0'",
          "",
          "importers:",
          "",
          "  .:",
          "    dependencies: {alpha: 1.0.0, '@scope/beta': 2.0.0, broken, : 3.0.0, local: link:../x}",
          "    foo: bar",
          "    scripts: {test: echo ok}",
          "    optionalDependencies: {}",
          "    devDependencies: {gamma: 4.1.0}",
          "",
        ].join("\n"),
        "utf8",
      );
      assert.deepEqual(readDirectDependencies(file), [
        { name: "alpha", version: "1.0.0" },
        { name: "@scope/beta", version: "2.0.0" },
        { name: "gamma", version: "4.1.0" },
      ]);
    });

    it("依赖段里的纯空白行不结束该段", () => {
      const file = path.join(dir, "blank-in-section.yaml");
      writeFileSync(
        file,
        [
          "lockfileVersion: '9.0'",
          "",
          "importers:",
          "",
          "  .:",
          "    dependencies:",
          "    ",
          "      after-blank:",
          "        specifier: ^1.0.0",
          "        version: 1.0.0",
          "",
        ].join("\n"),
        "utf8",
      );
      assert.deepEqual(readDirectDependencies(file), [{ name: "after-blank", version: "1.0.0" }]);
    });

    it("双引号标量按 YAML 文本折回，非 semver 版本不进核对表", () => {
      const file = path.join(dir, "quoted-lock.yaml");
      writeFileSync(
        file,
        String.raw`lockfileVersion: '9.0'

importers:

  .:
    dependencies:
      "quoted-pkg":
        specifier: ^1.0.0
        version: "1.2.3"
      "numeric":
        specifier: ^1.0.0
        version: "123"
      "broken":
        specifier: ^1.0.0
        version: "bad\q"
`,
        "utf8",
      );
      assert.deepEqual(readDirectDependencies(file), [{ name: "quoted-pkg", version: "1.2.3" }]);
    });
  });

  describe("registryBaseUrl", () => {
    it("读 npm_config_registry / NPM_CONFIG_REGISTRY，缺省公开 npm", () => {
      assert.equal(registryBaseUrl({}), NPM_REGISTRY);
      assert.equal(
        registryBaseUrl({ npm_config_registry: EXAMPLE_NPM_REGISTRY }),
        EXAMPLE_NPM_REGISTRY,
      );
      assert.equal(registryBaseUrl({ NPM_CONFIG_REGISTRY: EXAMPLE_REGISTRY }), EXAMPLE_REGISTRY);
    });

    it("非 http/https 或坏地址回退公开 npm", () => {
      assert.equal(registryBaseUrl({ npm_config_registry: "file:///tmp/registry" }), NPM_REGISTRY);
      assert.equal(registryBaseUrl({ npm_config_registry: "not a url" }), NPM_REGISTRY);
      assert.equal(registryBaseUrl({ PNPM_REGISTRY: EXAMPLE_REGISTRY }), EXAMPLE_REGISTRY);
    });
  });

  it("项目 .npmrc 提供默认源与 scope 源，坏行与空值跳过", async () => {
    const project = path.join(dir, "npmrc-project");
    mkdirSync(project);
    writeFileSync(
      path.join(project, ".npmrc"),
      [
        "# 注释",
        "; 另一种注释",
        "registry=https://registry.example.test/",
        "@scope:registry='https://scope.example.test/'",
        "malformed-line",
        "=missing-key",
        "empty-value=",
        "broken-url=not a url",
        "",
      ].join("\n"),
      "utf8",
    );
    assert.equal(registryBaseUrl({}, project), EXAMPLE_REGISTRY);

    const envKeys = [
      "npm_config_registry",
      "NPM_CONFIG_REGISTRY",
      "PNPM_REGISTRY",
      "npm_config_@scope:registry",
      "NPM_CONFIG_@scope:registry",
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const key of envKeys) {
      saved.set(key, process.env[key]);
      Reflect.deleteProperty(process.env, key);
    }
    try {
      const urls: string[] = [];
      const options = {
        projectRoot: project,
        fetch: fetchOf((url) => {
          urls.push(url);
          return packument(["1.0.0"]);
        }),
      };
      await lookupPackage("plain", "1.0.0", options);
      await lookupPackage(SCOPED_PKG, "1.0.0", options);
      assert.deepEqual(urls, [
        "https://registry.example.test/plain",
        "https://scope.example.test/@scope%2Fpkg",
      ]);

      const plainProject = path.join(dir, "npmrc-plain");
      mkdirSync(plainProject);
      writeFileSync(path.join(plainProject, ".npmrc"), "registry=https://registry.example.test/\n");
      process.env["npm_config_@scope:registry"] = "https://env-scope.example.test/";
      try {
        const scoped: string[] = [];
        await lookupPackage(SCOPED_PKG, "1.0.0", {
          projectRoot: plainProject,
          fetch: fetchOf((url) => {
            scoped.push(url);
            return packument(["1.0.0"]);
          }),
        });
        assert.deepEqual(scoped, ["https://env-scope.example.test/@scope%2Fpkg"]);
      } finally {
        delete process.env["npm_config_@scope:registry"];
      }
      assert.equal(
        registryBaseUrl({}, path.join(dir, "no-such-project")),
        NPM_REGISTRY,
        ".npmrc 读不到时回公开 npm",
      );
    } finally {
      for (const key of envKeys) {
        const value = saved.get(key);
        if (value === undefined) {
          Reflect.deleteProperty(process.env, key);
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  describe("lookupPackage", () => {
    it("scoped 包按 @scope%2Fname 查询，版本存在即 resolved", async () => {
      const urls: string[] = [];
      const status = await lookupPackage(SCOPED_PKG, "1.2.3", {
        registry: EXAMPLE_REGISTRY,
        fetch: fetchOf((url) => {
          urls.push(url);
          return packument(["1.2.3"]);
        }),
      });
      assert.deepEqual(status, { kind: "resolved" });
      assert.equal(urls[0], "https://registry.example.test/@scope%2Fpkg");
    });

    it("scoped 包名里的每个斜杠都编码为 %2F", async () => {
      const urls: string[] = [];
      const status = await lookupPackage("@scope/pkg/extra", "1.2.3", {
        registry: EXAMPLE_REGISTRY,
        fetch: fetchOf((url) => {
          urls.push(url);
          return packument(["1.2.3"]);
        }),
      });
      assert.deepEqual(status, { kind: "resolved" });
      assert.equal(urls[0], "https://registry.example.test/@scope%2Fpkg%2Fextra");
    });

    it("404 记 missing，401/403 记 unchecked", async () => {
      const missing = await lookupPackage("gone", "1.0.0", {
        fetch: fetchOf(() => new Response("{}", { status: 404 })),
      });
      const privatePkg = await lookupPackage("@private/pkg", "1.0.0", {
        fetch: fetchOf(() => new Response("{}", { status: 401 })),
      });
      assert.deepEqual(missing, { kind: "missing", name: "gone", version: "1.0.0" });
      assert.equal(privatePkg.kind, "unchecked");
    });

    it("非 2xx、坏 JSON、网络错误都记 unavailable", async () => {
      const serverError = await lookupPackage("x", "1.0.0", {
        fetch: fetchOf(() => new Response("{}", { status: 500 })),
      });
      const badJson = await lookupPackage("x", "1.0.0", {
        fetch: fetchOf(() => new Response("not-json", { status: 200 })),
      });
      const network = await lookupPackage("x", "1.0.0", {
        fetch: fetchOf(() => {
          throw new Error("ECONNREFUSED");
        }),
      });
      const stringError = await lookupPackage("x", "1.0.0", {
        fetch: fetchOf(() => {
          // oxlint-disable-next-line eslint/no-throw-literal, typescript/only-throw-error -- 非 Error 抛出物是 errorDetail 的降级分支
          throw "plain failure";
        }),
      });
      assert.equal(serverError.kind, "unavailable");
      assert.equal(badJson.kind, "unavailable");
      assert.equal(network.kind, "unavailable");
      assert.equal(network.detail.includes("ECONNREFUSED"), true);
      assert.equal(
        stringError.kind === "unavailable" && stringError.detail.includes("plain"),
        true,
      );
    });

    it("外部 signal 已取消时直接 aborted", async () => {
      const controller = new AbortController();
      controller.abort();
      const status = await lookupPackage("x", "1.0.0", { signal: controller.signal });
      assert.deepEqual(status, { kind: "aborted" });
    });

    it("registry 不带尾斜杠与普通包名都走同一条 URL 规则", async () => {
      const urls: string[] = [];
      const status = await lookupPackage("plain pkg", "1.0.0", {
        registry: "https://registry.example.test",
        fetch: fetchOf((url) => {
          urls.push(url);
          return packument(["1.0.0"]);
        }),
      });
      assert.deepEqual(status, { kind: "resolved" });
      assert.equal(urls[0], "https://registry.example.test/plain%20pkg");
    });

    it("packument 形状不对时归 unavailable", async () => {
      const nullBody = await lookupPackage("x", "1.0.0", {
        fetch: fetchOf(() => Response.json(null)),
      });
      const noVersions = await lookupPackage("x", "1.0.0", {
        fetch: fetchOf(() => Response.json({})),
      });
      const missingVersion = await lookupPackage("x", "1.0.0", {
        fetch: fetchOf(() => packument(["2.0.0"])),
      });
      assert.equal(nullBody.kind, "unavailable");
      assert.equal(noVersions.kind, "unavailable");
      assert.deepEqual(missingVersion, { kind: "missing", name: "x", version: "1.0.0" });
    });

    it("超时与 fetch 期间的外部取消都折成对应状态", async () => {
      const timeout = await lookupPackage("slow", "1.0.0", {
        timeoutMs: 5,
        fetch: slowFetch,
      });
      assert.equal(timeout.kind, "unavailable");
      assert.equal(JSON.stringify(timeout).includes("timeout"), true);

      const controller = new AbortController();
      const pending = lookupPackage("slow", "1.0.0", {
        signal: controller.signal,
        fetch: slowFetch,
      });
      controller.abort();
      assert.deepEqual(await pending, { kind: "aborted" });
    });

    it("fetch 已返回但外部 signal 在这期间取消，仍判 aborted", async () => {
      const controller = new AbortController();
      const { promise, resolve } = Promise.withResolvers<Response>();
      const pendingFetch: typeof fetch = () => promise;
      const pending = lookupPackage("late", "1.0.0", {
        signal: controller.signal,
        fetch: pendingFetch,
      });
      controller.abort();
      resolve(packument(["1.0.0"]));
      assert.deepEqual(await pending, { kind: "aborted" });
    });

    it("没有注入 fetch 时使用全局 fetch，没有 registry 时读环境默认值", async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = fetchOf(() => packument(["1.0.0"]));
      try {
        const status = await lookupPackage("x", "1.0.0");
        assert.deepEqual(status, { kind: "resolved" });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe("checkRegistryDependencies", () => {
    it("全部可解析时返回 ok", async () => {
      const status = await checkRegistryDependencies(
        [
          { name: "a", version: "1.0.0" },
          { name: "b", version: "2.0.0" },
        ],
        { fetch: fetchOf(() => packument(["1.0.0", "2.0.0"])) },
      );
      assert.deepEqual(status, { kind: "ok" });
    });

    it("任一缺失优先返回 missing", async () => {
      const status = await checkRegistryDependencies(
        [
          { name: "a", version: "1.0.0" },
          { name: "gone", version: "1.0.0" },
        ],
        {
          fetch: fetchOf((url) =>
            url.endsWith("/gone") ? new Response("{}", { status: 404 }) : packument(["1.0.0"]),
          ),
        },
      );
      assert.deepEqual(status, {
        kind: "missing",
        dependency: { name: "gone", version: "1.0.0" },
      });
    });

    it("网络失败在缺失之后报告 unavailable", async () => {
      const status = await checkRegistryDependencies([{ name: "a", version: "1.0.0" }], {
        fetch: fetchOf(() => {
          throw new Error("ETIMEDOUT");
        }),
      });
      assert.equal(status.kind, "unavailable");
    });

    it("401 记为 unchecked，不冒充缺失", async () => {
      const status = await checkRegistryDependencies([{ name: "@private/pkg", version: "1.0.0" }], {
        fetch: fetchOf(() => new Response("{}", { status: 403 })),
      });
      assert.equal(status.kind, "unchecked");
    });

    it("外部取消优先于已返回的结果", async () => {
      const controller = new AbortController();
      controller.abort();
      const status = await checkRegistryDependencies([{ name: "a", version: "1.0.0" }], {
        signal: controller.signal,
        fetch: fetchOf(() => packument(["1.0.0"])),
      });
      assert.deepEqual(status, { kind: "aborted" });
    });

    it("没有依赖时直接 ok，不发起任何请求", async () => {
      let calls = 0;
      const status = await checkRegistryDependencies([], {
        fetch: fetchOf(() => {
          calls += 1;
          return packument(["1.0.0"]);
        }),
      });
      assert.deepEqual(status, { kind: "ok" });
      assert.equal(calls, 0);
    });

    it("重复依赖去重，concurrency 被夹在 1..12", async () => {
      let calls = 0;
      const dependencies = [
        { name: "a", version: "1.0.0" },
        { name: "a", version: "1.0.0" },
      ];
      const status = await checkRegistryDependencies(dependencies, {
        concurrency: 99,
        fetch: fetchOf(() => {
          calls += 1;
          return packument(["1.0.0"]);
        }),
      });
      assert.deepEqual(status, { kind: "ok" });
      assert.equal(calls, 1);

      const zero = await checkRegistryDependencies([{ name: "a", version: "1.0.0" }], {
        concurrency: 0,
        fetch: fetchOf(() => packument(["1.0.0"])),
      });
      assert.deepEqual(zero, { kind: "ok" });
    });

    it("一次批量核对只解析一次项目 .npmrc", async () => {
      const project = path.join(dir, "npmrc-once");
      mkdirSync(project, { recursive: true });
      const npmrc = path.join(project, ".npmrc");
      writeFileSync(npmrc, "registry=https://registry.first.test/\n", "utf8");
      const urls: string[] = [];
      const status = await withoutRegistryEnv(() =>
        checkRegistryDependencies(
          [
            { name: "a", version: "1.0.0" },
            { name: "b", version: "1.0.0" },
          ],
          {
            projectRoot: project,
            concurrency: 1,
            fetch: fetchOf((url) => {
              urls.push(url);
              writeFileSync(npmrc, "registry=https://registry.second.test/\n", "utf8");
              return packument(["1.0.0"]);
            }),
          },
        ),
      );
      assert.deepEqual(status, { kind: "ok" });
      assert.equal(urls.length, 2);
      assert.ok(urls.every((url) => url.startsWith("https://registry.first.test/")));
    });
  });
});
