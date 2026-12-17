// lib/gate/roots.ts —— 从「本回合被编辑的文件」向上找项目根，并把根上真实存在的清单读成
// `ProjectRoot`（`engine.detectGate` 的入参形状）。
//
// 这一层只**如实登记读到的事实**，不决定跑哪条检查：选哪条属于 engine。读不到、解析不出来
// 一律记成「没有信息」（字段缺失）——engine 把缺失读作「不启用该语言的检查」，把读坏读成
// false 则会额外改变 pnpm / cargo 那几条的取舍。
//
// 向上探测的停点只认**清单**（`ROOT_MARKERS`）：格式化 / 静态分析的配置文件不能当停点，
// 否则 monorepo 的子目录会截停在自己身上，拿到一个没有 package.json 的假根。

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import type { ProjectRoot } from "./engine.ts";

/** 本仓反复用到的三个清单名。 */
export const PKG_MANIFEST = "package.json";
export const TSCONFIG_MANIFEST = "tsconfig.json";
export const PYPROJECT_MANIFEST = "pyproject.toml";

/** Windows 编辑器常给 JSON 加 UTF-8 BOM；JSON.parse 不认它。 */
const UTF8_BOM = /^\uFEFF/u;

/** 出现在两处以上（清单表、停点表、读盘逻辑）的清单名：一处写死会让同一字面量散成三份。 */
const WORKSPACE_MANIFEST = "pnpm-workspace.yaml";
const RUFF_TOML = "ruff.toml";
const DOT_RUFF_TOML = ".ruff.toml";
const PYTEST_INI = "pytest.ini";
const SETUP_CFG = "setup.cfg";
const TOX_INI = "tox.ini";
const COMPOSER_MANIFEST = "composer.json";
const MYPY_INI = "mypy.ini";
const DOT_MYPY_INI = ".mypy.ini";
const PYLINTRC = "pylintrc";
const DOT_PYLINTRC = ".pylintrc";
const RUFF_TOMLS: readonly string[] = [RUFF_TOML, DOT_RUFF_TOML];
const CARGO_MANIFEST = "Cargo.toml";
const GO_MOD = "go.mod";
const REQUIREMENTS_TXT = "requirements.txt";
const GEMFILE = "Gemfile";
const RAKEFILE = "Rakefile";
const POM_XML = "pom.xml";
const BAZEL_MODULE = "MODULE.bazel";
const BAZEL_WORKSPACE = "WORKSPACE";
const BAZEL_WORKSPACE_BAZEL = "WORKSPACE.bazel";
const GRADLE_BUILD = "build.gradle";
const GRADLE_BUILD_KTS = "build.gradle.kts";
const CMAKE_LISTS = "CMakeLists.txt";
const MAKEFILE = "Makefile";
const PHPUNIT_XML = "phpunit.xml";
const PHPUNIT_XML_DIST = "phpunit.xml.dist";

/** 根目录里可能出现的清单与工具配置：**只用来登记**，不参与向上探测的停点判断。 */
const MANIFESTS = [
  PKG_MANIFEST,
  PYPROJECT_MANIFEST,
  CARGO_MANIFEST,
  GO_MOD,
  "go.sum",
  WORKSPACE_MANIFEST,
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "composer.lock",
  REQUIREMENTS_TXT,
  ...RUFF_TOMLS,
  PYTEST_INI,
  TOX_INI,
  SETUP_CFG,
  MYPY_INI,
  DOT_MYPY_INI,
  PYLINTRC,
  DOT_PYLINTRC,
  GEMFILE,
  ".rubocop.yml",
  ".rspec",
  RAKEFILE,
  POM_XML,
  "checkstyle.xml",
  BAZEL_MODULE,
  BAZEL_WORKSPACE,
  BAZEL_WORKSPACE_BAZEL,
  "mvnw",
  "mvnw.cmd",
  GRADLE_BUILD,
  GRADLE_BUILD_KTS,
  "settings.gradle",
  "settings.gradle.kts",
  "gradlew",
  "gradlew.bat",
  CMAKE_LISTS,
  ".clang-tidy",
  ".clang-format",
  ".cppcheck",
  MAKEFILE,
  "meson.build",
  COMPOSER_MANIFEST,
  PHPUNIT_XML,
  PHPUNIT_XML_DIST,
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.mjs",
  ".eslintrc.json",
  ".eslintrc.yaml",
  ".eslintrc.yml",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
  ".oxlintrc",
  ".oxlintrc.json",
  ".oxlintrc.jsonc",
  "oxlintrc.json",
  "oxlintrc.jsonc",
  ".oxfmtrc",
  ".oxfmtrc.json",
  ".oxfmtrc.jsonc",
  "oxfmtrc.json",
  "oxfmtrc.jsonc",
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
  "biome.json",
  "biome.jsonc",
  "vitest.config.ts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vitest.config.mts",
  "vitest.config.cts",
  "jest.config.js",
  "jest.config.ts",
  "jest.config.mjs",
  "jest.config.cjs",
  "jest.config.json",
  "clippy.toml",
  ".clippy.toml",
  ".golangci.yml",
  ".golangci.yaml",
  ".golangci.json",
  ".golangci.toml",
  "staticcheck.conf",
  "pyrightconfig.json",
  ".flake8",
  ".standard.yml",
  ".standard.yaml",
  "phpstan.neon",
  "phpstan.neon.dist",
  "psalm.xml",
  "psalm.xml.dist",
  ".php-cs-fixer.php",
  ".php-cs-fixer.dist.php",
  ".php-cs-fixer.cjs",
  ".editorconfig",
  "detekt.yml",
  "detekt.yaml",
  "rustfmt.toml",
  ".rustfmt.toml",
] as const;

/** 向上找根时的停点：只认清单，不认格式化 / 静态分析配置（见文件头第二条理由）。 */
export const ROOT_MARKERS = [
  PKG_MANIFEST,
  PYPROJECT_MANIFEST,
  CARGO_MANIFEST,
  GO_MOD,
  WORKSPACE_MANIFEST,
  REQUIREMENTS_TXT,
  ...RUFF_TOMLS,
  PYTEST_INI,
  TOX_INI,
  SETUP_CFG,
  MYPY_INI,
  DOT_MYPY_INI,
  PYLINTRC,
  DOT_PYLINTRC,
  GEMFILE,
  RAKEFILE,
  POM_XML,
  BAZEL_MODULE,
  BAZEL_WORKSPACE,
  BAZEL_WORKSPACE_BAZEL,
  GRADLE_BUILD,
  GRADLE_BUILD_KTS,
  CMAKE_LISTS,
  MAKEFILE,
  COMPOSER_MANIFEST,
  PHPUNIT_XML,
  PHPUNIT_XML_DIST,
] as const;

const ROOT_MARKER_SET: ReadonlySet<string> = new Set(ROOT_MARKERS);
/** `.sln` / `.csproj` / `.fsproj` / `.vbproj`：.NET 的清单名是变量，只能按形状认。 */
const DOTNET_PROJECT_FILE = /^.+?\.(?:sln|csproj|fsproj|vbproj)$/iu;

/** 有界的嵌套标记：只有真在盘上才登记（engine 的 cpp / php / java 分支靠它们判断「构建目录已配置」）。 */
const NESTED_MARKERS = [
  "build/CMakeCache.txt",
  "build/CTestTestfile.cmake",
  "build/compile_commands.json",
  "vendor/bin/phpunit",
  "src/main/java",
  "src/main/kotlin",
  "config/checkstyle/checkstyle.xml",
  "config/detekt/detekt.yml",
  "config/detekt/detekt.yaml",
] as const;

/** 一遍 `readdirSync` 的名字集；读不到（不存在 / 无权限）按空集处理——只表示「没有信息」。 */
function rootFileNames(root: string): readonly string[] {
  try {
    return readdirSync(root);
  } catch {
    // gates-allow: 目录读不出（不存在 / 权限 / 已被删）只说明「这个根上没有可登记的名字」，
    // 向上探测会继续往上一层走；把读失败抛出去会让一条编辑的回合直接失败。
    return [];
  }
}

/** 读一个文件；读不到交回 null（= 没有信息，不是空内容）。 */
function readTextOrNull(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    // gates-allow: 「清单不存在 / 读不动」与「清单里没有这一段」在下游是同一种事实（字段缺失 =
    // 没有信息），所以交回 null 让调用方跳过，而不是把整趟探测判死。
    return null;
  }
}

/** 读一个文件，读不到交回 undefined（对外约定：undefined = 没有信息）。 */
function readIfPresent(file: string): string | undefined {
  // 单一出口：本仓 lint 开了 consistent-return 且 treatUndefinedAsUnspecified，
  // 把「return undefined」与「return text」混写会被判为失败（同 lib/guard/tool-ledger.ts 的 callRowOf）。
  const text = readTextOrNull(file);
  return text ?? undefined;
}

/** 一次 JSON 解析的结果：`ok` 与原文一致地为 false 时，调用方按「没有信息」处理。 */
interface ParsedJson {
  readonly ok: boolean;
  readonly value: unknown;
}

/** JSON 解析；读不到或写坏了都交回 `ok: false`（不抛错，也不与「解析出 null」混淆）。 */
function parseJsonOf(text: string | undefined): ParsedJson {
  if (text === undefined) {
    return { ok: false, value: undefined };
  }
  try {
    return { ok: true, value: JSON.parse(text.replace(UTF8_BOM, "")) };
  } catch {
    // gates-allow: 非法 JSON = 读不到声明（下游按「没有信息」处理）；在这里抛错会把一次编辑回合
    // 变成崩溃，而用户看到的是「检查没跑」而非坏 JSON。
    return { ok: false, value: undefined };
  }
}

/** 根目录是否带清单标记（精确名，或 .NET 的工程文件形状）。 */
function hasRootMarker(root: string): boolean {
  return rootFileNames(root).some(
    (name) => ROOT_MARKER_SET.has(name) || DOTNET_PROJECT_FILE.test(name),
  );
}

/** `findManifestRoot` 的结果：根（找不到时 undefined）与「是不是撞到深度上限才没找到」。 */
export interface ManifestLookup {
  readonly root: string | undefined;
  readonly hitDepthLimit: boolean;
}

/**
 * 从文件所在目录起向上找最近的清单根，最多 `maxDepth` 层。
 *
 * `hitDepthLimit` 的用处是**可观测**：撞到上限时调用方要打一行 warn，否则「门禁没跑」在用户
 * 看来就是「检查静默消失」。`maxDepth <= 0` 与「探到上限那一层还没命中」都算撞上限。
 *
 * @param file - 被编辑的文件
 * @param maxDepth - 向上最多找几层
 */
export function findManifestRoot(file: string, maxDepth: number): ManifestLookup {
  let dir = path.dirname(file);
  let hitDepthLimit = maxDepth <= 0;
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (hasRootMarker(dir)) {
      return { root: dir, hitDepthLimit: false };
    }
    hitDepthLimit = depth === maxDepth - 1;
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return { root: undefined, hitDepthLimit };
}

/**
 * 伞工作区的根：子包根之外若还有 `pnpm-workspace.yaml`，门禁应当在伞根上跑（一条 `pnpm check`
 * 覆盖十个仓，比每个子包各跑一遍更接近仓库自己的口径）。
 *
 * 只在子根自己给不出可用的门禁声明时才会被调用，判断在 `rootForFileOf` 里。
 *
 * @param root - 已经找到的子包根
 * @param maxDepth - 从子根向上最多再找几层
 */
export function workspaceRootUpgrade(root: string, maxDepth: number): string {
  let dir = path.dirname(root);
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (existsSync(path.join(dir, WORKSPACE_MANIFEST))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return root;
}

/** pyproject.toml / setup.cfg / tox.ini 的段头正则（大小写敏感，与 TOML / INI 一致）。 */
const RUFF_SECTION = /^\[\[?tool\.(?:"ruff"|ruff)[\].]/mu;
const RUFF_FORMAT_PYPROJECT = /^\[\[?tool\.(?:"ruff"|ruff)\.format[\].]/mu;
const RUFF_FORMAT_TOOL = /^\[format[\].]/mu;
const PYTEST_PYPROJECT = /^\[tool\.pytest\.ini_options\]/mu;
const PYTEST_SETUP = /^\[tool:pytest\]/mu;
const PYTEST_TOX = /^\[pytest\]/mu;
const MYPY_PYPROJECT = /^\[tool\.mypy\]/mu;
const MYPY_SETUP = /^\[mypy\]/mu;
const BLACK_PYPROJECT = /^\[tool\.black\]/mu;
const PYRIGHT_PYPROJECT = /^\[tool\.pyright\]/mu;
const FLAKE8_SETUP = /^\[flake8\]/mu;
const PYLINT_PYPROJECT = /^\[tool\.pylint\./mu;
const PYLINT_SETUP = /^\[pylint[:\].]/mu;

/** 三份 Python 配置里任一命中就算配置了该工具（同一个工具的配置可以分散在不同文件里）。 */
function anyOf(texts: readonly (string | undefined)[], pattern: RegExp): boolean {
  return texts.some((text) => text !== undefined && pattern.test(text));
}

/** Python 各工具的开关：**只在对应清单在场时才读**，读到的段头就是唯一判据。 */
interface PythonConfig {
  readonly ruff: boolean;
  readonly ruffFormat: boolean;
  readonly pytest: boolean;
  readonly mypy: boolean;
  readonly pylint: boolean;
  readonly black: boolean;
  readonly pyright: boolean;
  readonly flake8: boolean;
}

function pythonConfigOf(root: string, manifests: readonly string[]): PythonConfig {
  const read = (name: string): string | undefined =>
    manifests.includes(name) ? readIfPresent(path.join(root, name)) : undefined;
  const pyproject = read(PYPROJECT_MANIFEST);
  const setupCfg = read(SETUP_CFG);
  const toxIni = read(TOX_INI);
  const ruffToml = read(RUFF_TOML);
  const dotRuffToml = read(DOT_RUFF_TOML);
  const ruffFile = manifests.includes(RUFF_TOML) || manifests.includes(DOT_RUFF_TOML);
  return {
    ruff: ruffFile || anyOf([pyproject], RUFF_SECTION),
    // ruff.toml 的 `[format]` 与 pyproject 的 `[tool.ruff.format]` 是两处不同的写法。
    ruffFormat:
      anyOf([pyproject], RUFF_FORMAT_PYPROJECT) || anyOf([ruffToml, dotRuffToml], RUFF_FORMAT_TOOL),
    pytest:
      manifests.includes(PYTEST_INI) ||
      anyOf([pyproject], PYTEST_PYPROJECT) ||
      anyOf([setupCfg], PYTEST_SETUP) ||
      anyOf([toxIni], PYTEST_TOX),
    mypy:
      manifests.includes(MYPY_INI) ||
      manifests.includes(DOT_MYPY_INI) ||
      anyOf([pyproject], MYPY_PYPROJECT) ||
      anyOf([setupCfg], MYPY_SETUP),
    pylint: anyOf([pyproject], PYLINT_PYPROJECT) || anyOf([setupCfg], PYLINT_SETUP),
    black: anyOf([pyproject], BLACK_PYPROJECT),
    pyright: anyOf([pyproject], PYRIGHT_PYPROJECT),
    flake8: anyOf([setupCfg, toxIni], FLAKE8_SETUP),
  };
}

/**
 * scripts 段里一个值算不算「真声明」：非空串；`allowArray` 时再接受非空且全为非空串的数组。
 *
 * 空串与空数组**不算声明**：`"check": ""` 在 shell 里是空命令，报不出任何东西却是 exit 0，
 * 把它当声明会让这个根从此不再跑别的检查。
 *
 * 数组只在 Composer 里合法：`composer.json` 的 scripts 可以是一串命令；`package.json` 的
 * scripts 按 npm 规范必须是字符串，把数组当声明会换来一条 `pnpm check` 必然解释不了的命令。
 */
function usableScriptBody(body: unknown, allowArray: boolean): boolean {
  if (typeof body === "string") {
    return body.trim().length > 0;
  }
  return (
    allowArray &&
    Array.isArray(body) &&
    body.length > 0 &&
    body.every((part) => typeof part === "string" && part.trim().length > 0)
  );
}

function declaredScriptsOf(
  root: string,
  manifest: string,
  allowArray: boolean,
): readonly string[] | undefined {
  const parsed = parseJsonOf(readIfPresent(path.join(root, manifest)));
  const scripts = parsed.ok && isRecord(parsed.value) ? parsed.value["scripts"] : undefined;
  return isRecord(scripts)
    ? Object.entries(scripts)
        .filter(([, body]) => usableScriptBody(body, allowArray))
        .map(([name]) => name)
    : undefined;
}

/** Makefile 的目标名（`name:` / `name::`，排除 `:=` 赋值）。 */
const MAKE_TARGET = /^\s*(?<name>[^\s:#=]+)\s*(?:::(?!=)|:(?![=:]))/gmu;
/** Rakefile 只认 check / test 两个任务名。 */
const RAKE_TASK = /^\s*task\s+[:'"]?(?<name>check|test)\b[:'"]?/gmu;
/** pom.xml 里出现这些插件就说明工程自己挂了质量门（Maven 跑 verify 而不是 test）。 */
const MAVEN_QUALITY_PLUGIN =
  /<artifactId>(?:maven-checkstyle-plugin|spotbugs-maven-plugin|maven-pmd-plugin|pmd-maven-plugin)</u;

/** 正则全局匹配到的所有命名组 `name`（去重保序）。 */
function namesOf(text: string | undefined, pattern: RegExp): readonly string[] {
  if (text === undefined) {
    return [];
  }
  const names: string[] = [];
  for (const match of text.matchAll(pattern)) {
    // 两个 pattern 都恰好一个捕获组、且该组要求至少一个字符（名字）；slice(1).join 把这唯一一组取成 string。
    names.push(match.slice(1).join(""));
  }
  return [...new Set(names)];
}

/** JSONC 扫描器的全部可变状态：一次只前进一格，注释与字符串由各自的 helper 推进。 */
interface JsoncState {
  readonly out: string[];
  readonly text: string;
  index: number;
  inString: boolean;
  escaped: boolean;
  pendingComma: number;
}

const JSONC_WHITESPACE = /[ \t\n\r]/u;

/** 字符串内部的一格：转义状态跟着走，遇到未转义的引号就退出字符串。 */
function pushStringChar(state: JsoncState, char: string): void {
  state.out.push(char);
  if (state.escaped) {
    state.escaped = false;
  } else if (char === "\\") {
    state.escaped = true;
  } else if (char === '"') {
    state.inString = false;
  }
}

/** `//` 注释：跳到本行末尾之前那一格（外层再前进一格就落到换行符上）。 */
function skipLineComment(state: JsoncState): void {
  while (state.index + 1 < state.text.length && state.text[state.index + 1] !== "\n") {
    state.index += 1;
  }
}

/** 块注释：越过开头两格，再找到闭合的星号与斜杠。 */
function skipBlockComment(state: JsoncState): void {
  state.index += 2;
  while (
    state.index + 1 < state.text.length &&
    !(state.text[state.index] === "*" && state.text[state.index + 1] === "/")
  ) {
    state.index += 1;
  }
  state.index += 1;
}

/** 结构字符：右括号抹掉待删的尾逗号，逗号记下位置，其余非空白字符撤销这条待删。 */
function pushStructural(state: JsoncState, char: string): void {
  if (char === "]" || char === "}") {
    if (state.pendingComma >= 0) {
      state.out[state.pendingComma] = "";
      state.pendingComma = -1;
    }
  } else if (char === ",") {
    state.pendingComma = state.out.length;
  } else if (!JSONC_WHITESPACE.test(char)) {
    state.pendingComma = -1;
  }
  state.out.push(char);
}

/** 扫描一格：字符串 / 行注释 / 块注释 / 字符串开头 / 结构字符，五选一。 */
function stepJsonc(state: JsoncState): void {
  const char = state.text.charAt(state.index);
  const next = state.text.charAt(state.index + 1);
  if (state.inString) {
    pushStringChar(state, char);
  } else if (char === "/" && next === "/") {
    skipLineComment(state);
  } else if (char === "/" && next === "*") {
    skipBlockComment(state);
  } else if (char === '"') {
    // 字符串的第一个字符就是内容：它撤销前面待删的尾逗号（数组/对象里的下一项开始了）。
    state.pendingComma = -1;
    state.inString = true;
    state.out.push(char);
  } else {
    pushStructural(state, char);
  }
  state.index += 1;
}

/**
 * 剥掉 JSONC 的注释与尾逗号（tsconfig.json 允许两种注释与尾逗号，JSON.parse 不认）。
 *
 * 逐字符扫描而不是正则：注释里出现的引号会让正则误判字符串边界，剥出来的文本会比原文更像
 * 坏 JSON。扫描器只有两条不变量——别在字符串里认注释、别在字符串里删逗号。
 *
 * @param text - 原始文本
 */
export function stripJsonc(text: string): string {
  const state: JsoncState = {
    out: [],
    text,
    index: 0,
    inString: false,
    escaped: false,
    pendingComma: -1,
  };
  while (state.index < text.length) {
    stepJsonc(state);
  }
  return state.out.join("");
}

/** tsconfig.json 的 `references` 是否有非空 path（JSONC：剥注释与尾逗号后再解析）。 */
function tsconfigReferencesOf(root: string): boolean | undefined {
  const text = readIfPresent(path.join(root, TSCONFIG_MANIFEST));
  const parsed = parseJsonOf(text === undefined ? undefined : stripJsonc(text));
  const references = parsed.ok && isRecord(parsed.value) ? parsed.value["references"] : undefined;
  // 单一出口：读不到 / 写坏了 = undefined（没有信息）；读到了就给布尔——references 缺席与
  // 空数组合法地同义（= 没有工程引用），必须是 false 而不是 undefined。
  return parsed.ok
    ? Array.isArray(references) &&
        references.some(
          (entry) =>
            isRecord(entry) && typeof entry["path"] === "string" && entry["path"].length > 0,
        )
    : undefined;
}

/** 根上实际存在的清单名与有界嵌套标记（MANIFESTS 逐项 existsSync，再补 .NET 工程文件）。 */
function rootFilesOf(root: string): readonly string[] {
  const out: string[] = MANIFESTS.filter((name) => existsSync(path.join(root, name)));
  for (const name of rootFileNames(root)) {
    if (DOTNET_PROJECT_FILE.test(name)) {
      out.push(name);
    }
  }
  for (const nested of NESTED_MARKERS) {
    if (existsSync(path.join(root, nested)) && !out.includes(nested)) {
      out.push(nested);
    }
  }
  if (existsSync(path.join(root, TSCONFIG_MANIFEST)) && !out.includes(TSCONFIG_MANIFEST)) {
    out.push(TSCONFIG_MANIFEST);
  }
  return out;
}

/**
 * 把一个根读成完整的 `ProjectRoot`：先登记文件，再读该根上**真正存在**的那些清单的内容。
 *
 * 缺失的字段一律不写——`ProjectRoot` 的每个可选字段都以 undefined 表示「没有信息」。
 *
 * @param root - 已确认带清单标记的目录
 */
/** `ProjectRoot` 上那八个「在场即 true」的布尔字段。 */
type PythonFlagField =
  | "ruffConfigured"
  | "ruffFormatConfigured"
  | "pytestConfigured"
  | "mypyConfigured"
  | "pylintConfigured"
  | "blackConfigured"
  | "pyrightConfigured"
  | "flake8Configured";

/** `pythonConfigOf` 的探测结果 → `ProjectRoot` 的开关字段（两张表的名字不一样，映射写在一处）。 */
const PYTHON_FLAGS: readonly (readonly [keyof PythonConfig, PythonFlagField])[] = [
  ["ruff", "ruffConfigured"],
  ["ruffFormat", "ruffFormatConfigured"],
  ["pytest", "pytestConfigured"],
  ["mypy", "mypyConfigured"],
  ["pylint", "pylintConfigured"],
  ["black", "blackConfigured"],
  ["pyright", "pyrightConfigured"],
  ["flake8", "flake8Configured"],
];

/** `pythonConfigOf` 的结果按上面那张表折成 `ProjectRoot` 的「在场即 true」片段。 */
function pythonFlagsOf(python: PythonConfig): Partial<ProjectRoot> {
  const flags: Partial<ProjectRoot> = {};
  for (const [probe, field] of PYTHON_FLAGS) {
    if (python[probe]) {
      flags[field] = true;
    }
  }
  return flags;
}

/** 只在该根真有这份清单时才去读它——`files` 是 `rootFilesOf` 的实测结果。 */
function readDeclaredOf(root: string, files: readonly string[], name: string): string | undefined {
  return files.includes(name) ? readIfPresent(path.join(root, name)) : undefined;
}

export function probeProjectRoot(root: string): ProjectRoot {
  const files = rootFilesOf(root);
  const python = pythonConfigOf(root, files);
  const scripts = files.includes(PKG_MANIFEST)
    ? declaredScriptsOf(root, PKG_MANIFEST, false)
    : undefined;
  const composerScripts = files.includes(COMPOSER_MANIFEST)
    ? declaredScriptsOf(root, COMPOSER_MANIFEST, true)
    : undefined;
  const makeTargets = namesOf(readDeclaredOf(root, files, MAKEFILE), MAKE_TARGET);
  const rakeTargets = namesOf(readDeclaredOf(root, files, RAKEFILE), RAKE_TASK);
  const pom = readDeclaredOf(root, files, POM_XML);
  const tsconfigReferences = files.includes(TSCONFIG_MANIFEST)
    ? tsconfigReferencesOf(root)
    : undefined;
  return {
    root,
    files,
    ...(scripts === undefined ? {} : { scripts }),
    ...(composerScripts === undefined ? {} : { composerScripts }),
    ...(makeTargets.length > 0 ? { makeTargets } : {}),
    ...(rakeTargets.length > 0 ? { rakeTargets } : {}),
    ...pythonFlagsOf(python),
    ...(tsconfigReferences === undefined ? {} : { tsconfigReferences }),
    ...(pom === undefined ? {} : { mavenVerifyConfigured: MAVEN_QUALITY_PLUGIN.test(pom) }),
  };
}

/** 探测一个根会跑哪些门禁（由调用方注入 engine.detectGate，单测因此不必碰真文件系统）。 */
export type GateDetect = (root: ProjectRoot) => readonly unknown[];

/**
 * 一个文件的清单根 → 实际要跑的根：伞工作区根优先，**但只在外层真能产出门禁时**才升级。
 *
 * 只判断「上面有没有 pnpm-workspace.yaml」就升级，是漏掉门禁的一条路径：外层若是「有 workspace
 * 清单、却既没有 check 脚本也没有 tsc」的根，engine 对它返回空表，子包本来有的 `tsc --noEmit`
 * 或 `ruff check` 会被这次上移抹掉，而且没有任何输出。
 *
 * 反方向也一样：子包自己就能给出门禁时不再往上——否则「本仓自己的门禁」会被外层伞工作区的
 * 全套 `pnpm check` 挤掉，改一个仓要等着跑十个仓。
 *
 * @param root - 已找到的清单根
 * @param maxDepth - 向上探测的层数上限
 * @param detect - 探测一个根会跑哪些门禁
 */
export function rootForFileOf(root: string, maxDepth: number, detect: GateDetect): ProjectRoot {
  const inner = probeProjectRoot(root);
  if (detect(inner).length > 0) {
    return inner;
  }
  const upgraded = workspaceRootUpgrade(root, maxDepth);
  if (upgraded === root) {
    return inner;
  }
  const outer = probeProjectRoot(upgraded);
  return detect(outer).length > 0 ? outer : inner;
}

/**
 * 一批被编辑的文件 → 去重后的项目根（每个清单根只读一次盘）。
 *
 * 撞到深度上限的文件逐条交给 `onDepthLimit`：仓库太深（超出层数仍没有清单）静默跳过，
 * 等于「门禁没跑」而用户看不到任何解释。
 *
 * @param files - 本回合编辑过的文件
 * @param maxDepth - 向上探测的层数上限
 * @param detect - 探测一个根会跑哪些门禁
 * @param onDepthLimit - 撞到上限时的回调（每条文件一次）
 */
export function projectRootsOf(
  files: readonly string[],
  maxDepth: number,
  detect: GateDetect,
  onDepthLimit: (file: string) => void,
): readonly ProjectRoot[] {
  const roots = new Map<string, ProjectRoot>();
  const chosenByInner = new Map<string, ProjectRoot>();
  for (const file of files) {
    const found = findManifestRoot(file, maxDepth);
    if (found.root === undefined) {
      if (found.hitDepthLimit) {
        onDepthLimit(file);
      }
    } else {
      let chosen = chosenByInner.get(found.root);
      if (chosen === undefined) {
        chosen = rootForFileOf(found.root, maxDepth, detect);
        chosenByInner.set(found.root, chosen);
      }
      if (!roots.has(chosen.root)) {
        roots.set(chosen.root, chosen);
      }
    }
  }
  return [...roots.values()];
}
