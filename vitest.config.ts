import path from "node:path";
import { createRequire } from "node:module";
import { defineConfig } from "vitest/config";
import { parseAst } from "rolldown/parseAst";
import { definePackageConfig } from "@jayyuen66/dsh-plugin-shared/config/vitest.base";
import { viteDecorators } from "@jayyuen66/dsh-plugin-shared/lib/decorator-lowering";

// 装饰器降级要一个 tsc（同 build-host.mjs）。入口在本仓解析后注入。
const tscEntry = path.join(
  path.dirname(createRequire(import.meta.url).resolve("typescript/package.json")),
  "bin",
  "tsc",
);

const parseSource = (code: string, id: string): ReturnType<typeof parseAst> =>
  parseAst(code, { lang: "ts" }, id);

const POSIX_PERMISSION_SUITE = process.platform !== "win32" && process.getuid?.() !== 0;

const sharedConfig: unknown = createRequire(import.meta.url)(
  "@jayyuen66/dsh-plugin-shared/config/vitest.base",
);
const rawExcludes: unknown =
  typeof sharedConfig === "object" && sharedConfig !== null
    ? Reflect.get(sharedConfig, "COVERAGE_EXCLUDES")
    : undefined;
const COVERAGE_EXCLUDES: readonly string[] | undefined =
  Array.isArray(rawExcludes) &&
  rawExcludes.every((item): item is string => typeof item === "string")
    ? rawExcludes
    : undefined;

const base = definePackageConfig({
  coverageInclude: ["host.ts", "settings-host.ts", "lib/**/*.ts"],
  ...(COVERAGE_EXCLUDES === undefined ? {} : { coverage: { exclude: [...COVERAGE_EXCLUDES] } }),
  test: {
    setupFiles: ["test/setup-home.ts", "test/setup-logs.ts"],
    ...(POSIX_PERMISSION_SUITE ? {} : { exclude: ["test/platform/posix/**"] }),
  },
});

export default defineConfig({
  ...base,
  plugins: [...(base.plugins ?? []), viteDecorators({ tscEntry, parseAst: parseSource })],
});
