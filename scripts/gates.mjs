import path from "node:path";

import { parseAst } from "rolldown/parseAst";
import {
  gatesCli,
  markdownlintConfigPath,
  presetMarkdownlint,
  presetOxfmt,
  presetOxlint,
  presetShellcheck,
  presetSvglint,
  presetTsc,
} from "@jayyuen66/dsh-plugin-shared/tool/gates";

const repoRoot = path.resolve(import.meta.dirname, "..");
const isWindows = process.platform === "win32";

process.exitCode = await gatesCli({
  repoRoot,
  parseAst,
  entries: ["host.ts", "settings-host.ts", "src/client-entry.ts", "build-client.mjs"],
  assemblyFiles: ["host.ts", "cordis.patch.yml"],
  orphanRoots: ["lib", "src"],
  docsInclude: ["README.md", "README.zh-CN.md", "docs"],
  testHelpers: ["test/client-freshness.ts", "test/schema-coverage.ts"],
  definitionFiles: ["lib/lessons/db-schema.ts"],
  // 这份用例故意建一张缺列的同名表，验证缺列判据；DDL 字样是夹具，不是运行期建表入口。
  runtimeDdlFixtures: ["test/lessons/db-schema.test.ts"],
  colorFixtures: ["test"],
  notApplicable: [],
  typecheckChecks: [
    presetTsc("tsconfig.json"),
    presetTsc("tsconfig.client.json"),
    presetTsc("tsconfig.build-scripts.json"),
  ],
  lintChecks: [
    presetOxlint(),
    presetMarkdownlint(markdownlintConfigPath()),
    presetSvglint(),
    ...(isWindows ? [] : [presetShellcheck()]),
  ],
  formatChecks: [presetOxfmt()],
  unchecked: [
    {
      pattern: ".gitattributes",
      checkedBy: "本引擎的摘要锁（.gates/baseline.json 的 unchecked 表）",
      reason: "十仓同形的 eol 属性声明，没有任何活跃第三方检查器能判语法；字节一变摘要锁即红",
    },
    {
      pattern: ".gitignore",
      checkedBy: "本引擎的摘要锁（.gates/baseline.json 的 unchecked 表）",
      reason:
        "git 的忽略语法没有严格校验器（git check-ignore 对非法行静默退 0、ignore 包静默接受）；字节一变摘要锁即红",
    },
    {
      pattern: ".npmrc",
      checkedBy: "根 pnpm run sync --check（逐仓核对 .npmrc 与真源逐字节一致）",
      reason: "根模板投影的生成物，不许手改；偏离真源由 sync --check 判为失败",
    },
    {
      pattern: "LICENSE",
      checkedBy: "package.json 的 license 字段（MIT）加本引擎的摘要锁",
      reason: "许可证正文是法律文本，没有检查器能判它对不对；只锁字节，防止被无声替换",
    },
    {
      pattern: "pnpm-lock.yaml",
      checkedBy: "lockfile 门（重跑 pnpm install --lockfile-only 并比对摘要）",
      reason: "oxfmt 内置忽略它，格式由 pnpm 自己决定；内容漂移由锁文件门判为失败",
    },
    {
      pattern: ".github/scripts/normalize-token.sh",
      checkedBy:
        "ubuntu / macos CI 的 shellcheck 门 + 本引擎的摘要锁（.gates/baseline.json 的 unchecked 表）",
      reason:
        "shellcheck-wasm 在 win32 上返回空扫描（适配器自检判检查器未工作）；Windows 不执行 POSIX shell，该文件由 POSIX 平台覆盖。摘要在所有平台一致，字节一变即红",
    },
  ],
});
