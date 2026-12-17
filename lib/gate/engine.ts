// 门禁的探测引擎：项目根 → 该跑哪些检查命令。
//
// 两条原则：
//   1. 项目自己声明的检查优先：pnpm check / 用户配置的脚本 / Makefile 的 check 目标压过一切内置探测。
//      项目最懂自己，内置探测只在它没有声明时才启用。
//   2. 内置探测宁可漏一次检查，也不发明一条会假失败的命令：只有根上出现了该工具自己的配置或清单标记
//      才发命令；只是「看起来像这个语言」不够。
//
// 内置覆盖：JavaScript/TypeScript、Rust、Go、Python、Ruby、Java、C/C++、PHP、C#。
// 同一个根在项目没有声明时可以有多条门禁（例如 package.json + Cargo.toml 的混合仓），
// 按 root+command 去重后交给执行面串行跑；一条门禁失败不会吞掉其它门禁的结果。

import type { GateDiagnostic } from "./types.ts";

/** `src/x.ts(12,5): error TS2322: ...`——tsc 默认（非 pretty）输出的形状。 */
const TS_DIAGNOSTIC =
  /^(?<path>[^\s(][^()\n]*)\((?<line>\d+),\d+\): (?:error|warning) TS\d+: (?<message>[^\n]*)$/u;
/** 同一形状，但把错误码与严重级别也取出来，供门禁区分配置错误与真实类型错误。 */
const TS_DIAGNOSTIC_WITH_META =
  /^(?<path>[^\s(][^()\n]*)\((?<line>\d+),\d+\): (?<severity>error|warning) (?<code>TS\d+): (?<message>[^\n]*)$/u;
const DIAGNOSTIC_LIMIT = 20;

/** 诊断扫描的公共选项。 */
export interface DiagnosticScanOptions {
  readonly messageMax?: number;
  readonly limit?: number;
}

/**
 * 逐行扫描命名的诊断组：所有解析器共用这一段。
 *
 * 只认命名组，不猜路径与行号：一条编出来的诊断会让修复指令指向不存在的位置。
 * 带 g / y 的正则在 exec 之间会保留 lastIndex，逐行复用会从上一行剩下的位置继续找；
 * 每行前重置，结束后把调用方那一份状态原样放回。
 */
function scanDiagnosticLines<Row>(
  text: string,
  pattern: RegExp,
  options: DiagnosticScanOptions,
  map: (groups: Record<string, string>, messageMax: number) => Row | undefined,
): Row[] {
  const messageMax = options.messageMax ?? 200;
  const limit = options.limit ?? DIAGNOSTIC_LIMIT;
  const savedIndex = pattern.lastIndex;
  const out: Row[] = [];
  try {
    for (const raw of text.split("\n")) {
      if (out.length >= limit) {
        break;
      }
      pattern.lastIndex = 0;
      const groups = pattern.exec(raw.trim())?.groups;
      if (groups !== undefined) {
        const mapped = map(groups, messageMax);
        if (mapped !== undefined) {
          out.push(mapped);
        }
      }
    }
  } finally {
    pattern.lastIndex = savedIndex;
  }
  return out;
}

/** 把公共的 path/line/message 组折成诊断；缺任一字段时跳过该行。 */
function diagnosticOf(
  groups: Record<string, string>,
  messageMax: number,
): GateDiagnostic | undefined {
  const { path: file, line: at, message } = groups;
  return file === undefined || at === undefined || message === undefined
    ? undefined
    : { path: file, line: Number(at), message: message.slice(0, messageMax) };
}

/** 从一段输出里挑出 tsc 形状的诊断。 */
export function collectDiagnostics(
  text: string,
  pattern: RegExp,
  options: DiagnosticScanOptions = {},
): readonly GateDiagnostic[] {
  return scanDiagnosticLines(text, pattern, options, diagnosticOf);
}

/** 从一段输出里挑出 tsc 形状的诊断。 */
export function parseTsDiagnostics(
  text: string,
  options: DiagnosticScanOptions = {},
): readonly GateDiagnostic[] {
  return collectDiagnostics(text, TS_DIAGNOSTIC, options);
}

/** 带错误码与严重级别的 tsc 诊断；门禁区用它区分“配置没就绪”与“真实类型错误”。 */
export interface TsDiagnostic extends GateDiagnostic {
  readonly code: string;
  readonly severity: "error" | "warning";
}

/** 把带错误码的 tsc 命名组折成诊断；缺任一字段或级别不认识时跳过该行。 */
export function tsDiagnosticOf(
  groups: Record<string, string>,
  messageMax: number,
): TsDiagnostic | undefined {
  const { path: file, line: at, code, severity, message } = groups;
  return file === undefined ||
    at === undefined ||
    code === undefined ||
    (severity !== "error" && severity !== "warning") ||
    message === undefined
    ? undefined
    : {
        path: file,
        line: Number(at),
        code,
        severity,
        message: message.slice(0, messageMax),
      };
}

/**
 * 从一段输出里挑出带错误码的 tsc 诊断。
 *
 * 与 {@link parseTsDiagnostics} 分开：后者的返回值是诊断注解的公共形状，不携带错误码；
 * 把错误码塞进公共形状会让所有语言的解析器都多背一个无用字段。这里只服务门禁归因，
 * 因此保持同样的逐行、限长、限条数规则。
 */
export function parseTsDiagnosticsWithMeta(
  text: string,
  options: { readonly messageMax?: number; readonly limit?: number } = {},
): readonly TsDiagnostic[] {
  return scanDiagnosticLines(text, TS_DIAGNOSTIC_WITH_META, options, tsDiagnosticOf);
}

/** 一个项目根，以及它根目录下存在的清单文件（相对名）。 */
export interface ProjectRoot {
  root: string;
  /**
   * 根目录下确实存在的清单或标记文件名（相对名，包括 tsconfig.json）。
   *
   * 也允许调用方追加几个有界的嵌套标记（当前采集器是 roots.ts 的 NESTED_MARKERS）：
   * 构建目录标记（`build/CMakeCache.txt`、`build/CTestTestfile.cmake`、`build/compile_commands.json`）、
   * PHPUnit 的本地可执行文件、Java/Kotlin 的源目录，以及 checkstyle / detekt 的配置目录。
   * 它们只用于判断「构建目录已经配置好 / 测试入口存在」，不改变向上找根的语义。
   */
  files: readonly string[];
  /**
   * 根 package.json 里已声明的 scripts 名（**值是非空字符串**才算声明）。
   *
   * **缺失（undefined）表示「没有信息」**：文件读不到、JSON 不合法，或者没有 scripts 字段。
   * 由调用方读文件之后传进来，本函数不碰文件系统，因此可以直接拿入参测。
   */
  scripts?: readonly string[];
  /** 根 composer.json 里已声明的 scripts 名（Composer 允许字符串或非空字符串数组，两种都算）。 */
  composerScripts?: readonly string[];
  /** 根 pyproject.toml 里是否真的有 ruff 的配置段（`[tool.ruff]` 开头的那几段）。 */
  ruffConfigured?: boolean;
  /** 根上是否显式配置了 ruff 的格式化器（`[tool.ruff.format]` / ruff.toml 的 `[format]`）。 */
  ruffFormatConfigured?: boolean;
  /** 根 pyproject.toml 里是否真的有 pytest 的配置段（`[tool.pytest.ini_options]`）。 */
  pytestConfigured?: boolean;
  /** 根 pyproject.toml 里是否真的有 mypy 的配置段（`[tool.mypy]`）。 */
  mypyConfigured?: boolean;
  /** 根 pyproject.toml / setup.cfg 里是否真的有 pylint 的配置段。 */
  pylintConfigured?: boolean;
  /** 根 pyproject.toml 里是否真的有 black 的配置段（`[tool.black]`）。 */
  blackConfigured?: boolean;
  /** 根 pyproject.toml 里是否真的有 pyright 的配置段（`[tool.pyright]`）。 */
  pyrightConfigured?: boolean;
  /** 根 setup.cfg 里是否真的有 flake8 的配置段（`[flake8]`）。 */
  flake8Configured?: boolean;
  /**
   * 根 tsconfig.json 是否带非空 `references`（project references）。
   *
   * **true = 这个根不适合 `tsc --noEmit`**：TS 的 `--noEmit` 不会构建被引用的子工程，
   * 凡跨引用导入都会报 `TS6305`（输出文件尚未构建），一个本来健康的仓库会被判成红色。
   *
   * **只有 `false` 才放行 `tsc --noEmit`**：undefined 表示「没读到 / JSONC 解析失败」，
   * 与「读到了、确实没有 references」是两件事。把 undefined 当成没有引用，等于让一个坏
   * tsconfig 换来一条必然失败的 tsc 命令。采集器的取值约定见 roots.ts 的 `tsconfigReferencesOf`。
   */
  tsconfigReferences?: boolean;
  /** 根 Makefile 里声明了哪些目标名（调用方读取文件后传入；缺失 = 没读到）。 */
  makeTargets?: readonly string[];
  /** 根 Rakefile 里有哪些 check/test 任务（调用方读取文件后传入；缺失 = 没读到）。 */
  rakeTargets?: readonly string[];
  /** 根 pom.xml 是否声明了 checkstyle / spotbugs / pmd 插件（true 时 Maven 跑 verify 而不是 test）。 */
  mavenVerifyConfigured?: boolean;
}

/**
 * 门禁命令的白名单：写成字面量元组的联合类型而不是 `string[]`。
 *
 * 本包把 command 直接 join 之后交给平台 shell 执行，用联合类型保证「能进入执行的只有声明过的固定命令」，
 * 这是可以在类型层验证的约束：自己拼一个数组，在类型检查这一步就会被拒。
 *
 * 两项动态取值：用户配置的 `pnpm run <script>`（脚本名必须已声明在根 package.json 且形状安全）
 * 与 `make check/test`（目标名由调用方从 Makefile 的实际目标表读出）。
 *
 * 工具解析走宿主的 PATH，本包不去各仓 `node_modules/.bin` 里挑版本：命令找不到时执行器判
 * `not-run`（见 gates.ts 的 `gateToolUnavailable`），不制造假失败；`pnpm run` / `pnpm check`
 * 由 pnpm 自己解析本地依赖，缺 node_modules 时预检也会先拦下。
 */
export type GateCommand =
  | readonly ["pnpm", "check"]
  | readonly ["pnpm", "run", PnpmScriptName]
  | readonly ["cargo", "check"]
  | readonly ["cargo", "test", "--no-run"]
  | readonly ["cargo", "fmt", "--all", "--", "--check"]
  | readonly ["cargo", "clippy", "--all-targets", "--", "-D", "warnings"]
  | readonly ["run-clang-tidy", "-p", "build"]
  | readonly ["cppcheck", "--project=build/compile_commands.json", "--error-exitcode=1"]
  | readonly ["go", "vet", "./..."]
  | readonly ["go", "test", "./..."]
  | readonly ["golangci-lint", "run"]
  | readonly ["staticcheck", "./..."]
  | readonly ["ruff", "check", "."]
  | readonly ["ruff", "format", "--check", "."]
  | readonly ["black", "--check", "."]
  | readonly ["flake8"]
  | readonly ["pyright"]
  | readonly ["pylint", "."]
  | readonly ["pytest", "-q"]
  | readonly ["mypy", "."]
  | readonly ["rubocop"]
  | readonly ["rspec"]
  | readonly ["standardrb"]
  | readonly ["mvn", "-q", "test" | "verify"]
  | readonly ["./mvnw", "-q", "test" | "verify"]
  | readonly ["cmd.exe", "/c", "mvnw.cmd", "-q", "test" | "verify"]
  | readonly ["gradle", "check"]
  | readonly ["./gradlew", "check"]
  | readonly ["cmd.exe", "/c", "gradlew.bat", "check"]
  | readonly ["dotnet", "build", "--nologo"]
  | readonly ["dotnet", "test", "--nologo"]
  | readonly ["dotnet", "format", "--verify-no-changes", "--nologo"]
  | readonly ["cmake", "--build", "build"]
  | readonly ["ctest", "--test-dir", "build", "--output-on-failure"]
  | readonly ["make", "check"]
  | readonly ["make", "test"]
  | readonly ["make", "format-check"]
  | readonly ["make", "check-format"]
  | readonly ["make", "clang-format-check"]
  | readonly ["bazel", "test", "//..."]
  | readonly ["rake", "check"]
  | readonly ["rake", "test"]
  | readonly ["composer", "validate", "--no-check-publish"]
  | readonly ["composer", "run-script", "test"]
  | readonly ["composer", "audit"]
  | readonly ["detekt", "--config", "detekt.yml"]
  | readonly ["detekt", "--config", "detekt.yaml"]
  | readonly ["detekt", "--config", "config/detekt/detekt.yml"]
  | readonly ["detekt", "--config", "config/detekt/detekt.yaml"]
  | readonly ["ktlint"]
  | readonly ["checkstyle", "-c", "checkstyle.xml", "src/main/java"]
  | readonly ["checkstyle", "-c", "config/checkstyle/checkstyle.xml", "src/main/java"]
  | readonly ["npm", "audit", "--audit-level=high", "--omit=dev"]
  | readonly ["pnpm", "audit", "--audit-level=high", "--prod"]
  | readonly ["cargo", "audit"]
  | readonly ["govulncheck", "./..."]
  | readonly ["pip-audit", "-r", "requirements.txt"]
  | readonly ["bundler-audit", "check", "--update"]
  | readonly ["phpunit"]
  | readonly ["vendor/bin/phpunit"]
  | readonly ["phpstan", "analyse"]
  | readonly ["psalm"]
  | readonly ["php-cs-fixer", "fix", "--dry-run", "--diff"]
  | readonly ["oxlint", "."]
  | readonly ["eslint", "."]
  | readonly ["vitest", "run"]
  | readonly ["jest", "--ci"]
  | readonly ["tsc", "--noEmit"]
  | readonly ["prettier", "--check", "."]
  | readonly ["oxfmt", "--check", "."]
  | readonly ["biome", "check", "."];

/**
 * 允许进入 `pnpm run` 的脚本名形状（含 `check:all` 这类带冒号的名字）。
 *
 * 首字符不许是 `-` / `.`：`pnpm run -x` 会被 pnpm 当成自己的选项（`--filter` 之类），
 * `pnpm run .x` 会被当成当前目录，两者都不会跑到脚本，只会以一次看不懂的非零退出收场。
 */
const SCRIPT_NAME_PATTERN = /^(?![-.])[\w:.-]+$/u;

declare const pnpmScriptBrand: unique symbol;

/** 已过形状校验且确实声明在根 `package.json` 里的脚本名；只有 `declaredProjectGate` 能产出一个。 */
export type PnpmScriptName = string & { readonly [pnpmScriptBrand]: "pnpm-script" };

function isPnpmScriptName(raw: string): raw is PnpmScriptName {
  return SCRIPT_NAME_PATTERN.test(raw);
}

/** 一个根探测出的门禁：要在该根下用平台 shell 执行的命令参数数组。 */
export interface Gate {
  root: string;
  command: GateCommand;
}

const PKG = "package.json";
const REQUIREMENTS = "requirements.txt";
const WORKSPACE = "pnpm-workspace.yaml";
const CARGO = "Cargo.toml";
const GO = "go.mod";
const PYPROJECT = "pyproject.toml";
const RUBOCOP = ".rubocop.yml";
const RSPEC = ".rspec";
const POM = "pom.xml";
const MVN_WRAPPER = "mvnw";
const DETEKT_CONFIGS = [
  "detekt.yml",
  "detekt.yaml",
  "config/detekt/detekt.yml",
  "config/detekt/detekt.yaml",
] as const;
const KOTLIN_MAIN = "src/main/kotlin";
const JAVA_MAIN = "src/main/java";
const CHECKSTYLE_CONFIGS = ["checkstyle.xml", "config/checkstyle/checkstyle.xml"] as const;
type CheckstyleConfig = (typeof CHECKSTYLE_CONFIGS)[number];
const GRADLE_BUILD = ["build.gradle", "build.gradle.kts"] as const;
const GRADLE_WRAPPER = ["gradlew", "gradlew.bat"] as const;
const CMAKE = "CMakeLists.txt";
const MAKE = "Makefile";
const CLANG_FORMAT = ".clang-format";
const CLANG_FORMAT_TARGETS = ["format-check", "check-format", "clang-format-check"] as const;
const BAZEL_FILES = ["MODULE.bazel", "WORKSPACE", "WORKSPACE.bazel"] as const;
const COMPOSER = "composer.json";
const PHPUNIT = ["phpunit.xml", "phpunit.xml.dist"] as const;
const TSCONFIG = "tsconfig.json";
/** C# 测试工程的文件名形状：`App.Test.csproj` / `Tests.csproj`，不把 `Contest.csproj` 当成测试。 */
const DOTNET_TEST_PROJECT = /^(?:.*[._-])?(?:test|tests|spec|specs)\.(?:csproj|fsproj|vbproj)$/iu;
/** MSBuild 隐式选择时把所有 .NET 工程都算成候选（roots.ts 也按同一形状登记）。 */
const DOTNET_PROJECT_FILE = /\.(?:csproj|fsproj|vbproj)$/iu;
const DOTNET_SOLUTION_FILE = /\.sln$/iu;
/**
 * 只认 flat config（`eslint.config.*`）。
 *
 * ESLint 9 起默认不再读 `.eslintrc.*`，v10 起连回退开关都取消；给 legacy 配置发命令，
 * 在现代版本上只会退成一条「找不到配置文件」的假失败。宁可漏掉旧版项目的那一趟。
 */
const ESLINT_FLAT_CONFIGS = [
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
] as const;
const VITEST_CONFIGS = [
  "vitest.config.ts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vitest.config.mts",
  "vitest.config.cts",
] as const;
const JEST_CONFIGS = [
  "jest.config.js",
  "jest.config.ts",
  "jest.config.mjs",
  "jest.config.cjs",
  "jest.config.json",
] as const;
const OXLINT_CONFIGS = [
  ".oxlintrc",
  ".oxlintrc.json",
  ".oxlintrc.jsonc",
  "oxlintrc.json",
  "oxlintrc.jsonc",
] as const;
const OXFMT_CONFIGS = [
  ".oxfmtrc",
  ".oxfmtrc.json",
  ".oxfmtrc.jsonc",
  "oxfmtrc.json",
  "oxfmtrc.jsonc",
] as const;
const PRETTIER_CONFIGS = [
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.json5",
  ".prettierrc.yml",
  ".prettierrc.yaml",
  ".prettierrc.js",
  ".prettierrc.cjs",
  ".prettierrc.mjs",
  "prettier.config.js",
  "prettier.config.cjs",
  "prettier.config.mjs",
  "prettier.config.ts",
] as const;
const BIOME_CONFIGS = ["biome.json", "biome.jsonc"] as const;
const CLIPPY_CONFIGS = ["clippy.toml", ".clippy.toml"] as const;
const GOLANGCI_CONFIGS = [
  ".golangci.yml",
  ".golangci.yaml",
  ".golangci.json",
  ".golangci.toml",
] as const;
const STATICCHECK_CONFIGS = ["staticcheck.conf"] as const;
const PYRIGHT_CONFIGS = ["pyrightconfig.json"] as const;
const FLAKE8_CONFIGS = [".flake8"] as const;
const STANDARD_CONFIGS = [".standard.yml", ".standard.yaml"] as const;
const PHPSTAN_CONFIGS = ["phpstan.neon", "phpstan.neon.dist"] as const;
const PSALM_CONFIGS = ["psalm.xml", "psalm.xml.dist"] as const;
const PHP_CS_FIXER_CONFIGS = [
  ".php-cs-fixer.php",
  ".php-cs-fixer.dist.php",
  ".php-cs-fixer.cjs",
] as const;
const RUSTFMT_CONFIGS = ["rustfmt.toml", ".rustfmt.toml"] as const;
const PYTEST_CONFIGS = ["pytest.ini", "tox.ini"] as const;
const MYPY_CONFIGS = ["mypy.ini", ".mypy.ini"] as const;
const PYLINT_CONFIGS = [".pylintrc", "pylintrc"] as const;

const has = (files: readonly string[], name: string): boolean => files.includes(name);
const hasAny = (files: readonly string[], names: readonly string[]): boolean =>
  names.some((name) => has(files, name));

/**
 * `pnpm check` 能不能用：必须存在已声明的 check 脚本，**信息缺失时一律判定为不能用**。
 *
 * 为什么取保守的一边：没声明 `check` 的 pnpm 工程是大多数，`pnpm check` 会以
 * 「Command "check" not found」非零退出；而本插件把门禁失败当真实的质量缺陷处理。
 * 另一侧的代价只是「这一轮没有自动核验」，使用者可以自己跑。两边比下来，假失败更贵。
 */
function pnpmCheckReady(scripts: readonly string[] | undefined): boolean {
  return scripts?.includes("check") === true;
}

/**
 * `ruff check .` 能不能用：必须有 ruff 自己的配置文件，**信息缺失时一律判定为不能用**。
 *
 * 只看 ruff.toml / .ruff.toml / pyproject 的 `[tool.ruff]` 段；bare pyproject 不算声明。
 */
function ruffGateReady(files: readonly string[], ruffConfigured: boolean | undefined): boolean {
  return has(files, "ruff.toml") || has(files, ".ruff.toml") || ruffConfigured === true;
}

/** Python 根：出现 Python 的清单或配置。 */
function pythonRoot(files: readonly string[]): boolean {
  return (
    has(files, PYPROJECT) ||
    has(files, "ruff.toml") ||
    has(files, ".ruff.toml") ||
    hasAny(files, PYTEST_CONFIGS) ||
    has(files, "setup.cfg") ||
    has(files, REQUIREMENTS) ||
    hasAny(files, MYPY_CONFIGS) ||
    hasAny(files, PYRIGHT_CONFIGS) ||
    hasAny(files, FLAKE8_CONFIGS) ||
    hasAny(files, PYLINT_CONFIGS)
  );
}

/** 明确的「没有项目门禁」返回值；与 `return;` 区分，保证函数的所有出口都带值。 */
const NO_DECLARED_GATE: Gate | undefined = undefined;

/** 项目自己声明的门禁；有它时不再叠加内置语言探测。 */
function declaredProjectGate(
  entry: ProjectRoot,
  extraScripts: readonly string[],
): Gate | undefined {
  const { root, files, scripts, makeTargets, rakeTargets } = entry;
  if (has(files, PKG) && pnpmCheckReady(scripts)) {
    return { root, command: ["pnpm", "check"] as const };
  }
  let declaredExtra: PnpmScriptName | undefined;
  for (const name of extraScripts) {
    if (isPnpmScriptName(name) && scripts?.includes(name) === true) {
      declaredExtra = name;
      break;
    }
  }
  if (declaredExtra !== undefined) {
    return { root, command: ["pnpm", "run", declaredExtra] as const };
  }
  if (has(files, MAKE) && makeTargets?.includes("check") === true) {
    return { root, command: ["make", "check"] as const };
  }
  if (has(files, "Rakefile") && rakeTargets?.includes("check") === true) {
    return { root, command: ["rake", "check"] as const };
  }
  return NO_DECLARED_GATE;
}

/**
 * Makefile 的 `test` 目标：与 Ruby 的 `rake test` 同分工——只追加测试入口，不压掉内置的 lint/格式门禁。
 * （`check` 才承诺「完整检查」，才配当唯一的项目声明。）
 */
function makeTestCommands(entry: ProjectRoot): readonly GateCommand[] {
  return has(entry.files, MAKE) && entry.makeTargets?.includes("test") === true
    ? [["make", "test"] as const]
    : [];
}

/** JavaScript/TypeScript：有 package.json 才谈 JS 生态；eslint/vitest/jest 只认自己的配置。 */
function jsGateCommands(entry: ProjectRoot): readonly GateCommand[] {
  const { files } = entry;
  if (!has(files, PKG)) {
    return [];
  }
  const commands: GateCommand[] = [];
  if (hasAny(files, OXLINT_CONFIGS)) {
    commands.push(["oxlint", "."] as const);
  } else if (hasAny(files, ESLINT_FLAT_CONFIGS)) {
    // 不传 --format：unix 格式化器已从 ESLint 9 移除，默认 stylish 的输出只进证据文本。
    commands.push(["eslint", "."] as const);
  }
  if (hasAny(files, BIOME_CONFIGS)) {
    commands.push(["biome", "check", "."] as const);
  } else if (hasAny(files, OXFMT_CONFIGS)) {
    commands.push(["oxfmt", "--check", "."] as const);
  } else if (hasAny(files, PRETTIER_CONFIGS)) {
    commands.push(["prettier", "--check", "."] as const);
  }
  if (hasAny(files, VITEST_CONFIGS)) {
    commands.push(["vitest", "run"] as const);
  }
  if (hasAny(files, JEST_CONFIGS)) {
    commands.push(["jest", "--ci"] as const);
  }
  if (!has(files, WORKSPACE) && has(files, TSCONFIG) && entry.tsconfigReferences === false) {
    commands.push(["tsc", "--noEmit"] as const);
  }
  return commands;
}

/** Rust：cargo check 是编译门禁；test --no-run 额外编译测试目标；fmt 只在有配置时。 */
function rustGateCommands(files: readonly string[]): readonly GateCommand[] {
  if (!has(files, CARGO)) {
    return [];
  }
  const commands: GateCommand[] = [["cargo", "check"] as const];
  if (hasAny(files, CLIPPY_CONFIGS)) {
    commands.push(["cargo", "clippy", "--all-targets", "--", "-D", "warnings"] as const);
  }
  if (hasAny(files, RUSTFMT_CONFIGS)) {
    commands.push(["cargo", "fmt", "--all", "--", "--check"] as const);
  }
  commands.push(["cargo", "test", "--no-run"] as const);
  return commands;
}

/** Go：vet 做静态检查，test 编译并运行测试。 */
function goGateCommands(files: readonly string[]): readonly GateCommand[] {
  if (!has(files, GO)) {
    return [];
  }
  const commands: GateCommand[] = [["go", "vet", "./..."] as const];
  if (hasAny(files, GOLANGCI_CONFIGS)) {
    commands.push(["golangci-lint", "run"] as const);
  }
  if (hasAny(files, STATICCHECK_CONFIGS)) {
    commands.push(["staticcheck", "./..."] as const);
  }
  commands.push(["go", "test", "./..."] as const);
  return commands;
}

/** Python：ruff / pytest / mypy 各自只在有配置或测试入口时启用。 */
function pythonGateCommands(entry: ProjectRoot): readonly GateCommand[] {
  const {
    files,
    ruffConfigured,
    ruffFormatConfigured,
    pytestConfigured,
    mypyConfigured,
    blackConfigured,
    pyrightConfigured,
    flake8Configured,
    pylintConfigured,
  } = entry;
  if (!pythonRoot(files)) {
    return [];
  }
  const commands: GateCommand[] = [];
  if (ruffGateReady(files, ruffConfigured)) {
    commands.push(["ruff", "check", "."] as const);
    if (ruffFormatConfigured === true && blackConfigured !== true) {
      commands.push(["ruff", "format", "--check", "."] as const);
    }
  }
  if (blackConfigured === true) {
    commands.push(["black", "--check", "."] as const);
  }
  if (flake8Configured === true || hasAny(files, FLAKE8_CONFIGS)) {
    commands.push(["flake8"] as const);
  }
  if (pyrightConfigured === true || hasAny(files, PYRIGHT_CONFIGS)) {
    commands.push(["pyright"] as const);
  }
  if (pylintConfigured === true || hasAny(files, PYLINT_CONFIGS)) {
    commands.push(["pylint", "."] as const);
  }
  if (pytestConfigured === true || hasAny(files, PYTEST_CONFIGS)) {
    commands.push(["pytest", "-q"] as const);
  }
  if (mypyConfigured === true || hasAny(files, MYPY_CONFIGS)) {
    commands.push(["mypy", "."] as const);
  }
  return commands;
}

/** Ruby：rubocop 只认自己的配置；rspec 只认 .rspec。 */
function rubyGateCommands(
  files: readonly string[],
  rakeTargets: readonly string[] | undefined,
): readonly GateCommand[] {
  const commands: GateCommand[] = [];
  const standard = hasAny(files, STANDARD_CONFIGS);
  if (has(files, RUBOCOP) && !standard) {
    commands.push(["rubocop"] as const);
  }
  if (has(files, RSPEC)) {
    commands.push(["rspec"] as const);
  }
  if (standard) {
    commands.push(["standardrb"] as const);
  }
  if (rakeTargets?.includes("test") === true) {
    commands.push(["rake", "test"] as const);
  }
  return commands;
}

/** 没有 Maven/Gradle 的项目才走独立 Checkstyle：有构建工具时它的插件/任务才是项目自己的声明，
 * 再叠一条 CLI 会造成同一套规则跑两遍、报告两份。 */
function standaloneCheckstyleConfig(files: readonly string[]): CheckstyleConfig | null {
  if (has(files, POM) || hasAny(files, GRADLE_BUILD) || !has(files, JAVA_MAIN)) {
    return null;
  }
  return CHECKSTYLE_CONFIGS.find((candidate) => has(files, candidate)) ?? null;
}

/** Maven 的命令：wrapper 只在它自己的平台上算数；Windows 的 .cmd 必须经 cmd.exe /c，
 *  shell 不会把当前目录加进 PATH（裸 `mvnw.cmd` 会被当成 PATH 上的命令而找不到）。
 *  宿主的 Windows 执行面是 PowerShell，不重写 `/c` 这类开关。 */
function mavenCommandOf(
  files: readonly string[],
  windows: boolean,
  phase: "test" | "verify",
): GateCommand {
  if (windows) {
    return has(files, "mvnw.cmd")
      ? (["cmd.exe", "/c", "mvnw.cmd", "-q", phase] as const)
      : (["mvn", "-q", phase] as const);
  }
  return has(files, MVN_WRAPPER)
    ? (["./mvnw", "-q", phase] as const)
    : (["mvn", "-q", phase] as const);
}

/** Gradle 的命令：同上，wrapper 按平台选；两个 wrapper 并存时不永远选 POSIX 那个。 */
function gradleCommandOf(files: readonly string[], windows: boolean): GateCommand {
  if (windows) {
    return has(files, GRADLE_WRAPPER[1])
      ? (["cmd.exe", "/c", "gradlew.bat", "check"] as const)
      : (["gradle", "check"] as const);
  }
  return has(files, GRADLE_WRAPPER[0])
    ? (["./gradlew", "check"] as const)
    : (["gradle", "check"] as const);
}

/** Java/Kotlin：Maven/Gradle 的 test/check 都是「编译 + 测试」；wrapper 按实际执行平台选。 */
function javaGateCommands(entry: ProjectRoot, platform: NodeJS.Platform): readonly GateCommand[] {
  const { files, mavenVerifyConfigured } = entry;
  const windows = platform === "win32";
  const commands: GateCommand[] = [];
  if (has(files, POM)) {
    const phase = mavenVerifyConfigured === true ? "verify" : "test";
    commands.push(mavenCommandOf(files, windows, phase));
  }
  if (hasAny(files, GRADLE_BUILD)) {
    commands.push(gradleCommandOf(files, windows));
  }
  const detektConfig = DETEKT_CONFIGS.find((config) => has(files, config));
  if (detektConfig !== undefined) {
    commands.push(["detekt", "--config", detektConfig] as const);
  }
  if (has(files, ".editorconfig") && has(files, KOTLIN_MAIN)) {
    commands.push(["ktlint"] as const);
  }
  const checkstyleConfig = standaloneCheckstyleConfig(files);
  if (checkstyleConfig !== null) {
    commands.push(["checkstyle", "-c", checkstyleConfig, JAVA_MAIN] as const);
  }
  return commands;
}

/** clang-format 的 CLI 要显式文件列表（不接受目录），所以不替项目拼 glob；
 * 只认 Makefile 里显式声明的检查目标，且必须同时有 `.clang-format`。 */
function clangFormatTargetCommand(
  files: readonly string[],
  makeTargets: readonly string[] | undefined,
): readonly GateCommand[] {
  if (!has(files, CLANG_FORMAT)) {
    return [];
  }
  const target = CLANG_FORMAT_TARGETS.find((name) => makeTargets?.includes(name) === true);
  return target === undefined ? [] : [["make", target] as const];
}

/** C/C++：只跑已经配置好的构建树；Makefile 的 check/test 目标已在项目门禁里优先处理。 */
function cppGateCommands(
  files: readonly string[],
  makeTargets: readonly string[] | undefined,
): readonly GateCommand[] {
  const commands: GateCommand[] = [];
  if (!has(files, CMAKE)) {
    return clangFormatTargetCommand(files, makeTargets);
  }
  if (has(files, "build/CMakeCache.txt")) {
    commands.push(["cmake", "--build", "build"] as const);
  }
  if (has(files, "build/CTestTestfile.cmake")) {
    commands.push(["ctest", "--test-dir", "build", "--output-on-failure"] as const);
  }
  if (has(files, "build/compile_commands.json")) {
    if (has(files, ".clang-tidy")) {
      commands.push(["run-clang-tidy", "-p", "build"] as const);
    }
    if (has(files, ".cppcheck")) {
      commands.push([
        "cppcheck",
        "--project=build/compile_commands.json",
        "--error-exitcode=1",
      ] as const);
    }
  }
  commands.push(...clangFormatTargetCommand(files, makeTargets));
  return commands;
}

/** Bazel：根上有 MODULE.bazel / WORKSPACE 才发命令；这是项目显式声明的构建入口。 */
function bazelGateCommands(files: readonly string[]): readonly GateCommand[] {
  return hasAny(files, BAZEL_FILES) ? [["bazel", "test", "//..."] as const] : [];
}

/** 文件名的基名（去掉最后一个扩展名）；MSBuild 判「同名工程与解决方案」时按它比，Windows 不分大小写。 */
const LAST_EXTENSION = /\.[^.]+$/u;
function dotnetBaseName(name: string): string {
  return name.replace(LAST_EXTENSION, "").toLowerCase();
}

/**
 * MSBuild 会不会在根目录里唯一选中一个工程/解决方案（MSB1011 的反面）。
 *
 * 规则（MSB1011 文档）：没有 solution 时必须恰好一个工程；多个 solution 必歧义；
 * 恰好一个 solution 时，工程为零或多个都由 solution 胜出，只有「恰好一个、且与 solution
 * 不同名」才是歧义。判成歧义就整条跳过：宁可漏检，也不发一条必然 MSB1011 的假失败命令。
 */
function dotnetTargetSelectable(
  solutions: readonly string[],
  projects: readonly string[],
): boolean {
  if (solutions.length === 0) {
    return projects.length === 1;
  }
  if (solutions.length > 1) {
    return false;
  }
  if (projects.length !== 1) {
    return true;
  }
  const [solution] = solutions;
  const [project] = projects;
  return (
    solution !== undefined &&
    project !== undefined &&
    dotnetBaseName(project) === dotnetBaseName(solution)
  );
}

/** C#：目标唯一时才发 dotnet test（顺带构建）或 build；歧义（多工程/多 solution）整条跳过。 */
function csharpGateCommands(files: readonly string[]): readonly GateCommand[] {
  const solutions = files.filter((name) => DOTNET_SOLUTION_FILE.test(name));
  const projects = files.filter((name) => DOTNET_PROJECT_FILE.test(name));
  const selectable = dotnetTargetSelectable(solutions, projects);
  const commands: GateCommand[] = [];
  if (has(files, ".editorconfig") && selectable) {
    commands.push(["dotnet", "format", "--verify-no-changes", "--nologo"] as const);
  }
  if (selectable && projects.some((name) => DOTNET_TEST_PROJECT.test(name))) {
    commands.push(["dotnet", "test", "--nologo"] as const);
  } else if (selectable) {
    commands.push(["dotnet", "build", "--nologo"] as const);
  }
  return commands;
}

/** PHP：有 composer 的 test 脚本时优先跑脚本；否则 composer validate 保底；phpunit 只认配置。 */
function phpGateCommands(entry: ProjectRoot, platform: NodeJS.Platform): readonly GateCommand[] {
  const { files, composerScripts } = entry;
  const commands: GateCommand[] = [];
  if (has(files, COMPOSER)) {
    if (composerScripts?.includes("test") === true) {
      commands.push(["composer", "run-script", "test"] as const);
    } else {
      commands.push(["composer", "validate", "--no-check-publish"] as const);
    }
  }
  if (hasAny(files, PHP_CS_FIXER_CONFIGS)) {
    commands.push(["php-cs-fixer", "fix", "--dry-run", "--diff"] as const);
  }
  if (hasAny(files, PHPSTAN_CONFIGS)) {
    commands.push(["phpstan", "analyse"] as const);
  }
  if (hasAny(files, PSALM_CONFIGS)) {
    commands.push(["psalm"] as const);
  }
  if (hasAny(files, PHPUNIT)) {
    const local = platform !== "win32" && has(files, "vendor/bin/phpunit");
    commands.push(local ? (["vendor/bin/phpunit"] as const) : (["phpunit"] as const));
  }
  return commands;
}

/** 可选的供应链扫描：只在配置打开 securityAudit 时追加。关掉只表示不追加这些命令，
 * 项目自己的脚本与测试仍可能联网，不能把本开关当作网络隔离。 */
function securityGateCommands(files: readonly string[]): readonly GateCommand[] {
  const commands: GateCommand[] = [];
  if (has(files, PKG)) {
    if (has(files, "package-lock.json") || has(files, "npm-shrinkwrap.json")) {
      commands.push(["npm", "audit", "--audit-level=high", "--omit=dev"] as const);
    } else if (has(files, "pnpm-lock.yaml")) {
      commands.push(["pnpm", "audit", "--audit-level=high", "--prod"] as const);
    }
  }
  if (has(files, CARGO) && has(files, "Cargo.lock")) {
    commands.push(["cargo", "audit"] as const);
  }
  if (has(files, GO) && has(files, "go.sum")) {
    commands.push(["govulncheck", "./..."] as const);
  }
  if (has(files, REQUIREMENTS)) {
    commands.push(["pip-audit", "-r", REQUIREMENTS] as const);
  }
  if (has(files, "Gemfile.lock")) {
    commands.push(["bundler-audit", "check", "--update"] as const);
  }
  if (has(files, "composer.lock")) {
    commands.push(["composer", "audit"] as const);
  }
  return commands;
}

/** 内置语言门禁；只在项目没有声明门禁时调用。供应链扫描不在这里，见 gatesForRoot。 */
function builtinGates(entry: ProjectRoot, platform: NodeJS.Platform): readonly Gate[] {
  const { root, files } = entry;
  const commands = [
    ...jsGateCommands(entry),
    ...rustGateCommands(files),
    ...goGateCommands(files),
    ...pythonGateCommands(entry),
    ...rubyGateCommands(files, entry.rakeTargets),
    ...javaGateCommands(entry, platform),
    ...cppGateCommands(files, entry.makeTargets),
    ...bazelGateCommands(files),
    ...csharpGateCommands(files),
    ...phpGateCommands(entry, platform),
    ...makeTestCommands(entry),
  ];
  return commands.map((command) => ({ root, command }));
}

/** 根据 ProjectRoot 判断该根要跑的门禁（项目声明最多一条；否则内置可多条）。 */
function gatesForRoot(
  entry: ProjectRoot,
  extraScripts: readonly string[],
  options: DetectOptions,
): readonly Gate[] {
  const declared = declaredProjectGate(entry, extraScripts);
  const base =
    declared === undefined ? builtinGates(entry, options.platform ?? process.platform) : [declared];
  const audits =
    options.securityAudit === true
      ? securityGateCommands(entry.files).map((command) => ({ root: entry.root, command }))
      : [];
  return [...base, ...audits];
}

/** `detectGate` 的选配。 */
export interface DetectOptions {
  /** 打开后追加供应链扫描（npm/pnpm audit、cargo audit、govulncheck、pip-audit 等），默认关闭。 */
  readonly securityAudit?: boolean;
  /**
   * 目标执行平台（默认当前进程）。影响 Maven/Gradle wrapper 与 PHPUnit 入口的选法：
   * POSIX 用 `./mvnw` / `./gradlew` / `vendor/bin/phpunit`，Windows 经 `cmd.exe /c` 调
   * `mvnw.cmd` / `gradlew.bat`，PHPUnit 退回 PATH 上的 `phpunit`。
   * 测试注入它，CI 在三个平台上才能对同一份判据得出同一结果。
   */
  readonly platform?: NodeJS.Platform;
}

/**
 * 多个根一起探测：每个根独立判断，没有清单文件的根跳过。
 *
 * 项目自己声明了 check 的根只产出一条项目门禁；没有声明时，同一个根可以产出多条语言门禁
 * （例如 package.json + Cargo.toml 的混合仓），按 root+command 去重。
 *
 * 每个根只应出现一次：调用方（`projectRootsOf`）按根去重。本函数不合并重复快照——
 * 同一个根传两遍，两份快照各自判一次「声明优先」，两边的命令都会保留。
 *
 * @param roots - 候选项目根
 * @param extraScripts - 用户配置的额外脚本名（只会匹配到本根 package.json 真声明过的那些）
 * @param options - 内置探测的选配（供应链扫描开关与目标平台）
 */
export function detectGate(
  roots: readonly ProjectRoot[],
  extraScripts: readonly string[] = [],
  options: DetectOptions = {},
): Gate[] {
  const out: Gate[] = [];
  const seen = new Set<string>();
  for (const entry of roots) {
    for (const gate of gatesForRoot(entry, extraScripts, options)) {
      const key = `${gate.root}\u0000${gate.command.join("\u0000")}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(gate);
      }
    }
  }
  return out;
}
