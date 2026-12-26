// test/gate/engine.test.ts —— 项目根 → 该跑哪些检查命令：诊断收集器与探测引擎的判据。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  collectDiagnostics,
  detectGate,
  parseTsDiagnostics,
  parseTsDiagnosticsWithMeta,
  tsDiagnosticOf,
  type DetectOptions,
  type Gate,
  type ProjectRoot,
} from "../../lib/gate/engine.ts";

const ROOT = "/repo";
const ROOT_B = "/repo-b";
const PKG = "package.json";
const TSCONFIG = "tsconfig.json";
const WORKSPACE = "pnpm-workspace.yaml";
const PNPM_CHECK = "pnpm check";
const PRETTIER_RC = ".prettierrc";
const PYPROJECT = "pyproject.toml";
const RUFF_CHECK = "ruff check .";
const GO_VET = "go vet ./...";
const GO_TEST = "go test ./...";
const CARGO = "Cargo.toml";
const EDITORCONFIG = ".editorconfig";
const COMPOSER = "composer.json";
const PHPUNIT_CONFIG = "phpunit.xml";
const PHPUNIT_BIN = "vendor/bin/phpunit";
const CMAKE = "CMakeLists.txt";
const GRADLE = "build.gradle";
const APP_PROJECT = "App.csproj";
const APP_TEST_PROJECT = "App.Tests.csproj";
const DOTNET_BUILD = "dotnet build --nologo";
const DOTNET_TEST = "dotnet test --nologo";

/** 命令清单拍平成可读文本，比较时整条一起比（顺序也是判据）。 */
function textsOf(gates: readonly Gate[]): string[] {
  return gates.map((gate) => gate.command.join(" "));
}

function rootOf(files: readonly string[], extra: Partial<ProjectRoot> = {}): ProjectRoot {
  return { root: ROOT, files, ...extra };
}

/** 单个根跑出来的命令文本：把「造根 → 探测 → 拍平」这三层收成一处（平台可注入）。 */
function gateTextsOf(
  files: readonly string[],
  extra: Partial<ProjectRoot> = {},
  options: DetectOptions = {},
): string[] {
  return textsOf(detectGate([rootOf(files, extra)], [], options));
}

describe("collectDiagnostics", () => {
  it("只收 path/line/message 三组齐全的行", () => {
    const pattern = /^(?<path>[^()]+)\((?<line>\d+)\): (?<message>.+)$/u;
    const out = collectDiagnostics("a.ts(3): boom\nb.ts: 缺行号\n  瞎写一行", pattern);
    assert.deepEqual(out, [{ path: "a.ts", line: 3, message: "boom" }]);
  });

  it("消息按 messageMax 截断", () => {
    const pattern = /^(?<path>[^()]+)\((?<line>\d+)\): (?<message>.+)$/u;
    const out = collectDiagnostics("a.ts(1): 0123456789", pattern, { messageMax: 4 });
    assert.equal(out[0]?.message, "0123");
  });

  it("命中数受 limit 限制", () => {
    const pattern = /^(?<path>[^()]+)\((?<line>\d+)\): (?<message>.+)$/u;
    const text = "a(1): x\nb(2): y\nc(3): z";
    assert.equal(collectDiagnostics(text, pattern, { limit: 2 }).length, 2);
    assert.equal(collectDiagnostics(text, pattern).length, 3);
  });

  it("每行先 trim 再匹配，行号转成数字", () => {
    const pattern = /^(?<path>[^()]+)\((?<line>\d+)\): (?<message>.+)$/u;
    const out = collectDiagnostics("   a.ts(42): 命中  ", pattern);
    const [row] = out;
    assert.equal(row?.line, 42);
    assert.equal(out.length, 1);
    assert.equal(JSON.stringify(row), JSON.stringify({ path: "a.ts", line: 42, message: "命中" }));
  });

  it("带 g / y 标志的正则不跨行丢诊断，也不改调用方的 lastIndex", () => {
    // 同一个 /g 正则连用两次 exec 时 lastIndex 会前进；逐行复用会从第二行中间开始匹配。
    const global = /^(?<path>[^()]+)\((?<line>\d+)\): (?<message>.+)$/gu;
    global.lastIndex = 3;
    const out = collectDiagnostics("a.ts(1): x\nb.ts(2): y", global);
    assert.deepEqual(
      out.map((row) => row.path),
      ["a.ts", "b.ts"],
    );
    assert.equal(global.lastIndex, 3);

    const sticky = /^(?<path>[^()]+)\((?<line>\d+)\): (?<message>.+)$/uy;
    assert.equal(collectDiagnostics("a.ts(1): x\nb.ts(2): y", sticky).length, 2);
  });

  it("共享映射器缺哪一列就跳过哪一行", () => {
    const pattern = /^(?<path>p)?-(?<line>\d+)?-(?<message>m)?$/u;
    const out = collectDiagnostics("---\np--\np-1-\np-1-m", pattern);
    assert.deepEqual(out, [{ path: "p", line: 1, message: "m" }]);
  });
});

describe("parseTsDiagnostics", () => {
  it("认 tsc 默认（非 pretty）形状", () => {
    const out = parseTsDiagnostics("src/a.ts(12,5): error TS2322: 类型不匹配");
    assert.deepEqual(out, [{ path: "src/a.ts", line: 12, message: "类型不匹配" }]);
  });

  it("warning 与 error 同等收，TS 之后到第一个冒号才是消息", () => {
    const out = parseTsDiagnostics("src/a.ts(1,1): warning TS9999: 再看看: 这里有冒号");
    assert.equal(out[0]?.message, "再看看: 这里有冒号");
  });

  it("pretty 输出（缩进树）一行都不认", () => {
    const out = parseTsDiagnostics("  src/a.ts:12:5 - error TS2322: 类型不匹配");
    assert.deepEqual(out, []);
  });
});

describe("parseTsDiagnosticsWithMeta", () => {
  it("保留 path / line / severity / code 与截断后的消息", () => {
    const out = parseTsDiagnosticsWithMeta(
      "src/a.ts(12,5): error TS2322: 类型不匹配\nsrc/b.ts(3,1): warning TS9999: 再看看",
      { messageMax: 4 },
    );
    assert.deepEqual(out, [
      { path: "src/a.ts", line: 12, severity: "error", code: "TS2322", message: "类型不匹" },
      { path: "src/b.ts", line: 3, severity: "warning", code: "TS9999", message: "再看看" },
    ]);
  });

  it("limit 到了就停，不继续扫后面的行", () => {
    const out = parseTsDiagnosticsWithMeta(
      "src/a.ts(1,1): error TS1: a\nsrc/b.ts(2,2): error TS2: b",
      { limit: 1 },
    );
    assert.equal(out.length, 1);
    assert.equal(out[0]?.path, "src/a.ts");
  });

  it("不能定位的行不产出诊断", () => {
    assert.deepEqual(parseTsDiagnosticsWithMeta("error TS2688: 没有文件"), []);
  });

  it("缺字段或级别不认识时整行作废", () => {
    assert.equal(tsDiagnosticOf({}, 10), undefined);
    assert.equal(tsDiagnosticOf({ path: "a.ts" }, 10), undefined);
    assert.equal(tsDiagnosticOf({ path: "a.ts", line: "1" }, 10), undefined);
    assert.equal(tsDiagnosticOf({ path: "a.ts", line: "1", code: "TS1" }, 10), undefined);
    assert.equal(
      tsDiagnosticOf({ path: "a.ts", line: "1", code: "TS1", severity: "note" }, 10),
      undefined,
    );
    assert.equal(
      tsDiagnosticOf({ path: "a.ts", line: "1", code: "TS1", severity: "error" }, 10),
      undefined,
    );
  });
});

describe("detectGate：空的与无清单的根", () => {
  it("没有根就没有门禁", () => {
    assert.deepEqual(detectGate([]), []);
  });

  it("根上没有任何清单时不发明命令", () => {
    assert.deepEqual(detectGate([rootOf([])]), []);
  });

  it("只有 package.json 且没声明 check 时也不凭空发 pnpm check", () => {
    assert.deepEqual(detectGate([rootOf([PKG])]), []);
  });
});

describe("detectGate：项目声明优先", () => {
  it("package.json 声明了 check 就只跑 pnpm check", () => {
    const gates = detectGate([rootOf([PKG, TSCONFIG], { scripts: ["check"] })]);
    assert.deepEqual(textsOf(gates), [PNPM_CHECK]);
  });

  it("没有 check 但声明了用户配置的脚本时跑 pnpm run 那一条", () => {
    const gates = detectGate([rootOf([PKG], { scripts: ["verify"] })], ["verify"]);
    assert.deepEqual(textsOf(gates), ["pnpm run verify"]);
  });

  it("脚本名必须是安全的形状：- / . 开头、含空白或 shell 元字符的一律不认", () => {
    const names = ["-x", ".y", "check;rm -rf /", "two words"];
    const roots = [rootOf([PKG], { scripts: names })];
    assert.deepEqual(detectGate(roots, names), []);
  });

  it("用户配置的脚本没在本根 package.json 里声明时不认", () => {
    const roots = [rootOf([PKG], { scripts: ["build"] })];
    assert.deepEqual(detectGate(roots, ["verify"]), []);
  });

  it("makefile 声明了 check 目标就跑 make check", () => {
    const gates = detectGate([rootOf(["Makefile"], { makeTargets: ["check"] })]);
    assert.deepEqual(textsOf(gates), ["make check"]);
  });

  it("rakefile 声明了 check 任务就跑 rake check", () => {
    const gates = detectGate([rootOf(["Rakefile"], { rakeTargets: ["check"] })]);
    assert.deepEqual(textsOf(gates), ["rake check"]);
  });
});

describe("detectGate：JS/TS 内置探测", () => {
  it("oxlint 与 eslint 只跑一条，oxlint 优先", () => {
    const gates = detectGate([rootOf([PKG, ".oxlintrc.json", ".eslintrc.json"])]);
    assert.deepEqual(textsOf(gates), ["oxlint ."]);
  });

  it("eslint 只认 flat config，且不传已被移除的 unix formatter", () => {
    assert.deepEqual(gateTextsOf([PKG, "eslint.config.js"]), ["eslint ."]);
    // legacy `.eslintrc.*` 在 ESLint 9/10 上会直接报「找不到配置文件」：不发命令，避免假失败。
    assert.deepEqual(gateTextsOf([PKG, ".eslintrc.json"]), []);
  });

  it("三个格式化器并存时按 biome > oxfmt > prettier 只取一条", () => {
    const biome = detectGate([rootOf([PKG, "biome.json", ".oxfmtrc.json", PRETTIER_RC])]);
    assert.deepEqual(textsOf(biome), ["biome check ."]);
    const oxfmt = detectGate([rootOf([PKG, ".oxfmtrc.json", PRETTIER_RC])]);
    assert.deepEqual(textsOf(oxfmt), ["oxfmt --check ."]);
    const prettier = detectGate([rootOf([PKG, ".prettierrc"])]);
    assert.deepEqual(textsOf(prettier), ["prettier --check ."]);
  });

  it("vitest 与 jest 各自只认自己的配置", () => {
    assert.deepEqual(gateTextsOf([PKG, "vitest.config.ts"]), ["vitest run"]);
    assert.deepEqual(gateTextsOf([PKG, "jest.config.js"]), ["jest --ci"]);
  });

  it("workspace 根的 tsconfig 不发明 tsc --noEmit", () => {
    assert.deepEqual(detectGate([rootOf([PKG, TSCONFIG, WORKSPACE])]), []);
  });

  it("带 project references 的 tsconfig 同样不发 tsc", () => {
    const roots = [rootOf([PKG, TSCONFIG], { tsconfigReferences: true })];
    assert.deepEqual(detectGate(roots), []);
  });

  it("读到了且没有 references 的 tsconfig 才发 tsc --noEmit", () => {
    const roots = [rootOf([PKG, TSCONFIG], { tsconfigReferences: false })];
    assert.deepEqual(textsOf(detectGate(roots)), ["tsc --noEmit"]);
  });

  it("tsconfig 读不到（undefined）时不发 tsc：没信息不等于没有引用", () => {
    assert.deepEqual(gateTextsOf([PKG, TSCONFIG]), []);
  });
});

describe("detectGate：其它语言内置探测", () => {
  it("rust 恒有 cargo check 与 test --no-run，clippy/fmt 只在有配置时", () => {
    assert.deepEqual(gateTextsOf([CARGO]), ["cargo check", "cargo test --no-run"]);
    const full = detectGate([rootOf([CARGO, "clippy.toml", "rustfmt.toml"])]);
    assert.deepEqual(textsOf(full), [
      "cargo check",
      "cargo clippy --all-targets -- -D warnings",
      "cargo fmt --all -- --check",
      "cargo test --no-run",
    ]);
  });

  it("go 恒有 vet 与 test，golangci/staticcheck 只认配置", () => {
    assert.deepEqual(gateTextsOf(["go.mod"]), [GO_VET, GO_TEST]);
    const full = detectGate([rootOf(["go.mod", ".golangci.yml", "staticcheck.conf"])]);
    assert.deepEqual(textsOf(full), [GO_VET, "golangci-lint run", "staticcheck ./...", GO_TEST]);
  });

  it("python 只有裸 pyproject 时不发任何命令：清单不等于声明", () => {
    assert.deepEqual(detectGate([rootOf([PYPROJECT])]), []);
  });

  it("python 的 ruff 必须有配置段或独立配置文件", () => {
    const roots = [rootOf([PYPROJECT], { ruffConfigured: true })];
    assert.deepEqual(textsOf(detectGate(roots)), [RUFF_CHECK]);
  });

  it("ruff format 只在显式声明格式化器且没声明 black 时叠加", () => {
    const both = [rootOf([PYPROJECT], { ruffConfigured: true, ruffFormatConfigured: true })];
    assert.deepEqual(textsOf(detectGate(both)), [RUFF_CHECK, "ruff format --check ."]);
    const withBlack = [
      rootOf([PYPROJECT], {
        ruffConfigured: true,
        ruffFormatConfigured: true,
        blackConfigured: true,
      }),
    ];
    assert.deepEqual(textsOf(detectGate(withBlack)), [RUFF_CHECK, "black --check ."]);
  });

  it("pytest 只认配置段或 pytest.ini，不拿 tests/ 目录当判据", () => {
    const roots = [rootOf([PYPROJECT, "tests"], { pytestConfigured: true })];
    assert.deepEqual(textsOf(detectGate(roots)), ["pytest -q"]);
    assert.deepEqual(gateTextsOf([PYPROJECT, "tests"]), []);
    assert.deepEqual(gateTextsOf([PYPROJECT, "tox.ini"]), [], "裸 tox.ini 不算 pytest 配置");
  });

  it("ruby 的 rubocop 与 standardrb 不叠加，rake test 只追加测试", () => {
    const gates = detectGate([
      rootOf([".rubocop.yml", ".rspec", ".standard.yml"], { rakeTargets: ["test"] }),
    ]);
    assert.deepEqual(textsOf(gates), ["rspec", "standardrb", "rake test"]);
  });

  it("maven 的 verify 只在声明了质量插件时才用，wrapper 按平台选", () => {
    const posix: DetectOptions = { platform: "linux" };
    const windows: DetectOptions = { platform: "win32" };
    assert.deepEqual(gateTextsOf(["pom.xml"], {}, posix), ["mvn -q test"]);
    assert.deepEqual(gateTextsOf(["pom.xml", "mvnw"], { mavenVerifyConfigured: true }, posix), [
      "./mvnw -q verify",
    ]);
    // Windows 的 .cmd 不能在 shell 里裸跑；有 mvnw.cmd 就经 cmd.exe /c，否则退回 mvn。
    assert.deepEqual(
      gateTextsOf(["pom.xml", "mvnw.cmd"], { mavenVerifyConfigured: true }, windows),
      ["cmd.exe /c mvnw.cmd -q verify"],
    );
    assert.deepEqual(gateTextsOf(["pom.xml", "mvnw.cmd"], {}, windows), [
      "cmd.exe /c mvnw.cmd -q test",
    ]);
    assert.deepEqual(gateTextsOf(["pom.xml", "mvnw"], {}, windows), ["mvn -q test"]);
  });

  it("gradle 的 wrapper 按平台选：POSIX 认 gradlew，Windows 经 cmd.exe /c 调 gradlew.bat", () => {
    const posix: DetectOptions = { platform: "linux" };
    const windows: DetectOptions = { platform: "win32" };
    assert.deepEqual(gateTextsOf([GRADLE], {}, posix), ["gradle check"]);
    assert.deepEqual(gateTextsOf([GRADLE, "gradlew"], {}, posix), ["./gradlew check"]);
    // 两个 wrapper 同时存在时不能永远选 POSIX 那个。
    assert.deepEqual(gateTextsOf([GRADLE, "gradlew", "gradlew.bat"], {}, posix), [
      "./gradlew check",
    ]);
    assert.deepEqual(gateTextsOf([GRADLE, "gradlew", "gradlew.bat"], {}, windows), [
      "cmd.exe /c gradlew.bat check",
    ]);
    assert.deepEqual(gateTextsOf([GRADLE, "gradlew"], {}, windows), ["gradle check"]);
  });

  it("bazel 只认三种根标记", () => {
    assert.deepEqual(gateTextsOf(["MODULE.bazel"]), ["bazel test //..."]);
  });

  it("c# 目标唯一时才发命令：单个测试工程 test，单个工程 build", () => {
    assert.deepEqual(gateTextsOf([APP_PROJECT]), [DOTNET_BUILD]);
    assert.deepEqual(gateTextsOf([APP_TEST_PROJECT]), [DOTNET_TEST]);
    // F# / VB 工程同样是 MSBuild 的候选。
    assert.deepEqual(gateTextsOf(["Lib.fsproj"]), [DOTNET_BUILD]);
    // `.editorconfig` 在场且目标唯一时，先跑格式校验再构建。
    assert.deepEqual(gateTextsOf([APP_PROJECT, EDITORCONFIG]), [
      "dotnet format --verify-no-changes --nologo",
      DOTNET_BUILD,
    ]);
  });

  it("c# 多工程无 solution 是 MSB1011 歧义：一条都不发", () => {
    assert.deepEqual(gateTextsOf([APP_PROJECT, APP_TEST_PROJECT]), []);
    assert.deepEqual(gateTextsOf([APP_PROJECT, APP_TEST_PROJECT, EDITORCONFIG]), []);
  });

  it("c# 一个 solution 时按 MSBuild 的隐式选择规则处理歧义", () => {
    // 只有一个 solution：构建。
    assert.deepEqual(gateTextsOf(["App.sln"]), [DOTNET_BUILD]);
    // 同名工程与 solution：solution 胜出，构建。
    assert.deepEqual(gateTextsOf(["App.sln", APP_PROJECT]), [DOTNET_BUILD]);
    // 一个 solution + 一个不同名工程：MSB1011，跳过。
    assert.deepEqual(gateTextsOf(["App.sln", "Lib.csproj"]), []);
    // 一个 solution + 多个工程：solution 胜出；根上有测试工程就跑 test。
    assert.deepEqual(gateTextsOf(["App.sln", "Lib.csproj", "Lib.Tests.csproj"]), [DOTNET_TEST]);
    assert.deepEqual(gateTextsOf(["One.sln", "Two.sln"]), []);
  });

  it("pHP 有 composer test 脚本就优先跑脚本，否则 validate", () => {
    const withTest = [rootOf([COMPOSER], { composerScripts: ["test"] })];
    assert.deepEqual(textsOf(detectGate(withTest)), ["composer run-script test"]);
    assert.deepEqual(gateTextsOf([COMPOSER]), ["composer validate --no-check-publish"]);
  });

  it("python 的 flake8/pyright/pylint/mypy 既认配置段也认配置文件", () => {
    assert.deepEqual(
      gateTextsOf([PYPROJECT, ".flake8", "pyrightconfig.json", ".pylintrc", "mypy.ini"]),
      ["flake8", "pyright", "pylint .", "mypy ."],
    );
    assert.deepEqual(
      gateTextsOf([PYPROJECT], {
        flake8Configured: true,
        pyrightConfigured: true,
        pylintConfigured: true,
        mypyConfigured: true,
      }),
      ["flake8", "pyright", "pylint .", "mypy ."],
    );
  });

  it("ruby 没有 standard 配置时才追加 rubocop", () => {
    assert.deepEqual(gateTextsOf([".rubocop.yml"]), ["rubocop"]);
  });

  it("jvm 的 detekt、ktlint 与独立 checkstyle 各认自己的触发条件", () => {
    assert.deepEqual(gateTextsOf(["detekt.yml", EDITORCONFIG, "src/main/kotlin"]), [
      "detekt --config detekt.yml",
      "ktlint",
    ]);
    assert.deepEqual(gateTextsOf(["src/main/java", "checkstyle.xml"]), [
      "checkstyle -c checkstyle.xml src/main/java",
    ]);
    assert.deepEqual(gateTextsOf(["src/main/java"]), []);
  });

  it("c++ 只跑已经配置好的构建树，并叠上 clang-format 的显式目标", () => {
    assert.deepEqual(
      gateTextsOf([
        CMAKE,
        "build/CMakeCache.txt",
        "build/CTestTestfile.cmake",
        "build/compile_commands.json",
        ".clang-tidy",
        ".cppcheck",
      ]),
      [
        "cmake --build build",
        "ctest --test-dir build --output-on-failure",
        "run-clang-tidy -p build",
        "cppcheck --project=build/compile_commands.json --error-exitcode=1",
      ],
    );
    assert.deepEqual(gateTextsOf([CMAKE]), []);
    assert.deepEqual(gateTextsOf([CMAKE, "build/compile_commands.json"]), []);
    assert.deepEqual(gateTextsOf([".clang-format"]), []);
    assert.deepEqual(
      gateTextsOf([".clang-format", "Makefile"], { makeTargets: ["check-format"] }),
      ["make check-format"],
    );
  });

  it("php 的格式化、静态分析与 phpunit 各认自己的配置", () => {
    const posix: DetectOptions = { platform: "linux" };
    const windows: DetectOptions = { platform: "win32" };
    assert.deepEqual(
      gateTextsOf(
        [COMPOSER, ".php-cs-fixer.php", "phpstan.neon", "psalm.xml", PHPUNIT_CONFIG],
        {},
        posix,
      ),
      [
        "composer validate --no-check-publish",
        "php-cs-fixer fix --dry-run --diff",
        "phpstan analyse",
        "psalm",
        "phpunit",
      ],
    );
    assert.deepEqual(gateTextsOf([PHPUNIT_BIN, PHPUNIT_CONFIG], {}, posix), [PHPUNIT_BIN]);
    assert.deepEqual(gateTextsOf([PHPUNIT_BIN, PHPUNIT_CONFIG], {}, windows), ["phpunit"]);
  });

  it("makefile 自己声明了 test 目标时追加 make test", () => {
    assert.deepEqual(gateTextsOf(["Makefile"], { makeTargets: ["test"] }), ["make test"]);
  });
});

describe("detectGate：多根与去重", () => {
  it("多个根各自出命令，顺序跟着入参", () => {
    const gates = detectGate([
      { root: ROOT, files: [PKG], scripts: ["check"] },
      { root: ROOT_B, files: ["go.mod"] },
    ]);
    assert.deepEqual(textsOf(gates), [PNPM_CHECK, GO_VET, GO_TEST]);
    assert.deepEqual(
      gates.map((gate) => gate.root),
      [ROOT, ROOT_B, ROOT_B],
    );
  });

  it("同一个根重复出现时按 root+command 去重", () => {
    const entry = { root: ROOT, files: [PKG], scripts: ["check"] };
    assert.deepEqual(textsOf(detectGate([entry, { ...entry }])), [PNPM_CHECK]);
  });
});

describe("detectGate：供应链扫描", () => {
  it("默认不追加任何 audit 命令", () => {
    const gates = detectGate([rootOf([PKG, "pnpm-lock.yaml", CARGO, "Cargo.lock"])]);
    assert.equal(
      textsOf(gates).some((text) => text.includes("audit")),
      false,
    );
  });

  it("打开 securityAudit 后按锁文件形状追加，且不被项目声明压掉", () => {
    const roots = [rootOf([PKG, "pnpm-lock.yaml"], { scripts: ["check"] })];
    const gates = detectGate(roots, [], { securityAudit: true });
    assert.deepEqual(textsOf(gates), [PNPM_CHECK, "pnpm audit --audit-level=high --prod"]);
  });

  it("npm 锁文件走 npm audit，Go 与 Python 走各自的扫描器", () => {
    const roots = [rootOf([PKG, "package-lock.json", "go.mod", "go.sum", "requirements.txt"])];
    const texts = textsOf(detectGate(roots, [], { securityAudit: true }));
    assert.equal(texts.includes("npm audit --audit-level=high --omit=dev"), true);
    assert.equal(texts.includes("govulncheck ./..."), true);
    assert.equal(texts.includes("pip-audit -r requirements.txt"), true);
  });

  it("go 只有清单没有 go.sum 时不追加扫描", () => {
    const roots = [rootOf(["go.mod"])];
    const texts = textsOf(detectGate(roots, [], { securityAudit: true }));
    assert.equal(texts.includes("govulncheck ./..."), false);
  });

  it("cargo、bundler 与 composer 的锁文件各追加自己的扫描器", () => {
    const roots = [rootOf([CARGO, "Cargo.lock", "Gemfile.lock", "composer.lock"])];
    const texts = textsOf(detectGate(roots, [], { securityAudit: true }));
    assert.equal(texts.includes("cargo audit"), true);
    assert.equal(texts.includes("bundler-audit check --update"), true);
    assert.equal(texts.includes("composer audit"), true);
  });

  it("js 工程没有登记的锁文件形状时不追加 audit", () => {
    const roots = [rootOf([PKG, "yarn.lock"])];
    const texts = textsOf(detectGate(roots, [], { securityAudit: true }));
    assert.equal(
      texts.some((text) => text.includes("audit")),
      false,
    );
  });

  it("cargo 只有清单没有锁文件时不追加扫描", () => {
    const roots = [rootOf([CARGO])];
    const texts = textsOf(detectGate(roots, [], { securityAudit: true }));
    assert.equal(texts.includes("cargo audit"), false);
  });
});
