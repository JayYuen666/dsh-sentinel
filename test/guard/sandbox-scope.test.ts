// test/sandbox-scope.test.ts —— 宿主沙箱管辖范围的判据：哪些灾难目标该让给宿主去拦。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import path from "node:path";

import { asOsPath } from "../../lib/guard/path-format.ts";
import {
  sandboxCoveredFacts,
  sandboxDropsOf,
  sandboxModeOf,
  sandboxScopeOf,
  sandboxScopeWithParent,
} from "../../lib/guard/sandbox-scope.ts";
import type { Canonicalize, SandboxScope } from "../../lib/guard/sandbox-scope.ts";
import type { PolicyFacts } from "../../lib/guard/mode-policy.ts";
import { disasterTargetPathOf } from "../../lib/guard/danger-rules.ts";

/** 「工作区内修改」档的沙箱模式名（多处复用）。 */
const WS_MODE = "workspace-write" as const;

/** 以给定目录为唯一可写根的沙箱管辖范围（多处复用）。 */
const scopeWith = (root: string): SandboxScope => ({ mode: WS_MODE, roots: [asOsPath(root)] });

/** 一台"规范化即原样"的折法（多数用例不需要软链语义，给恒等函数让断言看得清）。 */
const identity = (absolute: string): string => absolute;

/** 宿主实现抛错的替身（`resolve` 与 `canonicalize` 两处注入共用）。 */
const hostFailure = (): never => {
  throw new Error("host implementation failed");
};

/** 临时改 process.platform 跑一段（sandboxScopeOf 内部读它）；finally 复原，免泄漏到别的用例。 */
function withPlatform<Result>(platform: NodeJS.Platform, run: () => Result): Result {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
  }
}

/** 判据的主角 mode（收常量：它在本文件里出现十几次，sonarjs 的 no-duplicate-string 盯着）。 */
const WS_ROOT = "/ws";
const FULL_ACCESS_MODE = "danger-full-access";
const UNKNOWN_MODE = "something-new";
const WRITABLE_MODE = `workspace-write`;
/** 常驻夹具：工作区根与临时区（这两个字面量在本文件里各出现多次）。 */
const WORKSPACE = path.resolve(path.parse(process.cwd()).root, "w", "proj");
const TEMP_ROOT = "/tmp";
/** 含根与工作区的 brace 目标（多处复用的 opaque 夹具）。 */
const BRACE_ROOT_TARGET = "{/workspace,/etc}";
/** POSIX 绝对路径的原生与上跳写法（同一组断言在默认宿主与显式 POSIX 宿主下各跑一遍）。 */
const ETC_DIR = "/etc";
const ETC_VIA_PARENT = "/etc/../usr";

/** 折成 `/private` 前缀的折法：模拟 darwin 上 `/tmp` → `/private/tmp`。 */
const privatePrefixed = (absolute: string): string =>
  absolute.startsWith("/private") ? absolute : `/private${absolute}`;

/** 一个"执行器自报在拦 + 策略解析出给定 mode/工作区根"的宿主接口。 */
function scopeOf(
  mode: string,
  workspaceRoot: unknown = WORKSPACE,
  canonicalize = identity,
): SandboxScope | undefined {
  return sandboxScopeOf(
    { sandboxMode: WRITABLE_MODE },
    { resolve: () => ({ mode, workspaceRoot }) },
    undefined,
    canonicalize,
    TEMP_ROOT,
  );
}

describe("sandboxScopeOf：读宿主的两个能力清单", () => {
  it("执行器自报不沙箱（`sandboxMode` 缺席）⇒ 不留 scope ⇒ 由我们拦截", () => {
    assert.equal(
      sandboxScopeOf(
        {},
        { resolve: () => ({ mode: WRITABLE_MODE }) },
        undefined,
        identity,
        TEMP_ROOT,
      ),
      undefined,
    );
    assert.equal(
      sandboxScopeOf(
        { sandboxMode: undefined },
        { resolve: () => ({ mode: WRITABLE_MODE }) },
        undefined,
        identity,
        TEMP_ROOT,
      ),
      undefined,
    );
  });

  it("执行器缺席时不留 scope（confining 判据连形状都读不到）", () => {
    assert.equal(
      sandboxScopeOf(
        undefined,
        { resolve: () => ({ mode: WRITABLE_MODE }) },
        undefined,
        identity,
        TEMP_ROOT,
      ),
      undefined,
    );
  });

  it("`ctx.sandboxPolicy` 缺席或形状不符 ⇒ 不留 scope", () => {
    assert.equal(
      sandboxScopeOf({ sandboxMode: WRITABLE_MODE }, undefined, undefined, identity, TEMP_ROOT),
      undefined,
    );
    assert.equal(
      sandboxScopeOf({ sandboxMode: WRITABLE_MODE }, {}, undefined, identity, TEMP_ROOT),
      undefined,
    );
    assert.equal(
      sandboxScopeOf(
        { sandboxMode: WRITABLE_MODE },
        { resolve: 1 },
        undefined,
        identity,
        TEMP_ROOT,
      ),
      undefined,
    );
  });

  it("`danger-full-access` 绕开限制 ⇒ 不留 scope（与我们已定的『保持硬拒』一致）", () => {
    assert.equal(scopeOf(FULL_ACCESS_MODE), undefined);
  });

  it("mode 是没见过的字符串 ⇒ 不留 scope（保守：宁可不放行）", () => {
    assert.equal(scopeOf(UNKNOWN_MODE), undefined);
  });

  it("`resolve` 交回的形状不对 ⇒ 不留 scope", () => {
    assert.equal(
      sandboxScopeOf(
        { sandboxMode: WRITABLE_MODE },
        { resolve: () => 42 },
        undefined,
        identity,
        TEMP_ROOT,
      ),
      undefined,
    );
  });

  it("`read-only` 与 `workspace-write` 都留 scope，且可写根含工作区根与临时区", () => {
    const writable = scopeOf(WRITABLE_MODE);
    assert.equal(writable?.mode, WS_MODE);
    assert.deepEqual(writable.roots, [WORKSPACE, TEMP_ROOT]);
    const readOnly = scopeOf("read-only");
    assert.equal(readOnly?.mode, "read-only");
    assert.deepEqual(readOnly.roots, [WORKSPACE, TEMP_ROOT]);
  });

  it("逐会话说：`session` 在场时原样交给 `resolve`（逐会话的 mode 覆盖归它解析）", () => {
    const seen: unknown[] = [];
    const session = { id: "s-1" };
    sandboxScopeOf(
      { sandboxMode: WRITABLE_MODE },
      {
        resolve: (request?: { session?: unknown }) => {
          seen.push(request);
          return { mode: "read-only", workspaceRoot: "/w" };
        },
      },
      session,
      identity,
      TEMP_ROOT,
    );
    assert.deepEqual(seen, [{ session }]);
  });

  it("会话缺席时按 `{}` 问（与官方 `tool-bash` 自己的读法同形）", () => {
    const seen: unknown[] = [];
    sandboxScopeOf(
      { sandboxMode: WRITABLE_MODE },
      {
        resolve: (request?: { session?: unknown }) => {
          seen.push(request);
          return { mode: "read-only" };
        },
      },
      undefined,
      identity,
      TEMP_ROOT,
    );
    assert.deepEqual(seen, [{}]);
  });

  it("会话是 null 时两条读取路径都按 `{}` 问（不把 null 交给官方服务）", () => {
    const seen: unknown[] = [];
    const policy = {
      resolve: (request?: { session?: unknown }) => {
        seen.push(request);
        return { mode: "read-only", workspaceRoot: "/w" };
      },
    };
    sandboxScopeOf({ sandboxMode: WRITABLE_MODE }, policy, null, identity, TEMP_ROOT);
    assert.equal(sandboxModeOf({ sandboxMode: WRITABLE_MODE }, policy, null), "read-only");
    assert.deepEqual(seen, [{}, {}]);
  });

  it("父执行令牌与 session 一并交给 `resolve`，单独的父令牌也原样传递", () => {
    const seen: unknown[] = [];
    const session = { id: "s-parent" };
    const parent = Symbol("parent-token");
    const policy = {
      resolve: (request?: { session?: unknown; parent?: symbol }) => {
        seen.push(request);
        return { mode: "read-only", workspaceRoot: "/w" };
      },
    };
    sandboxScopeWithParent({ sandboxMode: WRITABLE_MODE }, policy, session, {
      canonicalize: identity,
      tempRoot: TEMP_ROOT,
      parent,
    });
    assert.equal(
      sandboxModeOf({ sandboxMode: WRITABLE_MODE }, policy, undefined, parent),
      "read-only",
    );
    assert.deepEqual(seen, [{ session, parent }, { parent }]);
  });
});

describe("sandboxDropsOf：『包不住可写根』才让出（核心安全判据）", () => {
  it("`read-only`：一切写都被禁 ⇒ 任何目标都被完全覆盖（不存在部分成功）", () => {
    const scope = scopeOf("read-only");
    assert.ok(scope !== undefined);
    assert.equal(
      sandboxDropsOf(scope, [asOsPath(WORKSPACE), asOsPath("/"), asOsPath("/Users/x")]),
      true,
    );
    // 只读档也不能替调用方吞掉“归一不出来”：那一个必须由调用方先剔掉。
    assert.equal(sandboxDropsOf(scope, [undefined]), false);
    assert.equal(sandboxDropsOf(scope, [asOsPath("/etc/foo"), undefined]), false);
  });

  it("`workspace-write`：不包住任何可写根 ⇒ 让出", () => {
    const scope = scopeOf(WRITABLE_MODE);
    assert.ok(scope !== undefined);
    assert.equal(
      sandboxDropsOf(scope, [asOsPath("/etc/nginx"), asOsPath("/Users/x/Downloads")]),
      true,
    );
  });

  it("`workspace-write`：**包住可写根** ⇒ 不让出（沙箱拦不住工作区那部分）", () => {
    const scope = scopeOf(WRITABLE_MODE);
    assert.ok(scope !== undefined);
    for (const target of ["/", "/w", WORKSPACE, TEMP_ROOT]) {
      assert.equal(
        sandboxDropsOf(scope, [asOsPath(target)]),
        false,
        `${target} 包着可写根，必须不让出`,
      );
    }
    assert.equal(sandboxDropsOf(scope, [asOsPath("/Users")]), true);
  });

  it("同一路径的不同拼写也算「包住」：尾分隔符与 Windows 大小写都不许让出", () => {
    const scope = scopeOf(WRITABLE_MODE);
    assert.ok(scope !== undefined);
    assert.equal(sandboxDropsOf(scope, [asOsPath(`${WORKSPACE}${path.sep}`)]), false);
    const winScope: SandboxScope = { mode: WS_MODE, roots: [asOsPath(String.raw`C:\w\proj`)] };
    assert.equal(
      sandboxDropsOf(winScope, [asOsPath(String.raw`c:\w\proj`)], path.win32),
      false,
      "仅大小写不同仍是同一个目录",
    );
  });

  it("根目录那一支单独锁定：`/` 必须被判成『包住一切』", () => {
    const scope = scopeOf(WRITABLE_MODE);
    assert.ok(scope !== undefined);
    assert.equal(sandboxDropsOf(scope, [asOsPath("/")]), false);
  });

  it("多目标里**只要有一个**包住可写根 ⇒ 整条不让出", () => {
    const scope = scopeOf(WRITABLE_MODE);
    assert.ok(scope !== undefined);
    assert.equal(sandboxDropsOf(scope, [asOsPath("/etc/foo"), asOsPath(WORKSPACE)]), false);
  });

  it("归一不出来的目标（`undefined`）⇒ 整条不让出", () => {
    const scope = scopeOf(WRITABLE_MODE);
    assert.ok(scope !== undefined);
    assert.equal(sandboxDropsOf(scope, [undefined]), false);
    assert.equal(sandboxDropsOf(scope, [asOsPath("/etc/foo"), undefined]), false);
  });

  it("规范化把 `/tmp/x` 折成 `/private/tmp/x` 时，`rm -rf /private` 的判定跟着规范形走", () => {
    const scope = scopeOf(WRITABLE_MODE, "/tmp/x", privatePrefixed);
    assert.ok(scope !== undefined);
    assert.deepEqual(scope.roots, ["/private/tmp/x", "/private/tmp"]);
    assert.equal(
      sandboxDropsOf(scope, [asOsPath("/private")]),
      false,
      "包住规范形下的临时区 ⇒ 不让出",
    );
    assert.equal(sandboxDropsOf(scope, [asOsPath("/etc")]), true);
  });
});

describe("注入 pathApi：同一份判据按 Windows 规则验证（不伪装运行环境）", () => {
  const bs = String.fromCodePoint(92);
  const winRoot = `C:${bs}w${bs}proj`;

  it("windows 规则：盘根与父目录「包住可写根」⇒ 不让出", () => {
    const scope = { mode: WS_MODE, roots: [asOsPath(winRoot)] };
    for (const target of [`C:${bs}`, `C:${bs}w`, winRoot]) {
      assert.equal(
        sandboxDropsOf(scope, [asOsPath(target)], path.win32),
        false,
        `${target} 包着可写根，必须不让出`,
      );
    }
  });

  it("windows 规则：可写根内的子路径 ⇒ 不让出；够不着的地方 ⇒ 让出", () => {
    const scope = { mode: WS_MODE, roots: [asOsPath(winRoot)] };
    assert.equal(
      sandboxDropsOf(scope, [asOsPath(`${winRoot}${bs}build`)], path.win32),
      false,
      "可写根内的子路径必须不让出",
    );
    assert.equal(
      sandboxDropsOf(scope, [asOsPath(`C:${bs}elsewhere`)], path.win32),
      true,
      "够不着可写根 ⇒ 让出",
    );
  });

  it("windows 规则：额外可写根与工作区根同时在场 ⇒ 两者之下都不让出", () => {
    const extraRoot = `D:${bs}granted`;
    const scope = { mode: WS_MODE, roots: [asOsPath(winRoot), asOsPath(extraRoot)] };
    assert.equal(
      sandboxDropsOf(scope, [asOsPath(`${extraRoot}${bs}deep`)], path.win32),
      false,
      "额外根之下的删除会真实执行完",
    );
    assert.equal(sandboxDropsOf(scope, [asOsPath(`D:${bs}`)], path.win32), false, "盘根包住额外根");
    assert.equal(
      sandboxDropsOf(scope, [asOsPath(`${winRoot}${bs}build`)], path.win32),
      false,
      "工作区根一侧照旧",
    );
    assert.equal(sandboxDropsOf(scope, [asOsPath(`E:${bs}elsewhere`)], path.win32), true, "让出");
  });

  it("两种规则对同一棵树给出一致的结论（避免「只在 Windows 上错」）", () => {
    const posixRoot = path.posix.join("/w", "proj");
    const posixScope = { mode: WS_MODE, roots: [asOsPath(posixRoot)] };
    const parentDir = asOsPath(path.posix.dirname(posixRoot));
    const insideDir = asOsPath(path.posix.join(posixRoot, "build"));
    assert.equal(sandboxDropsOf(posixScope, [parentDir], path.posix), false, "祖先包住可写根");
    assert.equal(sandboxDropsOf(posixScope, [insideDir], path.posix), false, "子路径落在可写根里");
    const windowsRoot = path.win32.join(String.raw`C:\w`, "proj");
    const winScope = { mode: WS_MODE, roots: [asOsPath(windowsRoot)] };
    const windowsParent = asOsPath(path.win32.dirname(windowsRoot));
    const windowsInside = asOsPath(path.win32.join(windowsRoot, "build"));
    assert.equal(
      sandboxDropsOf(winScope, [windowsParent], path.win32),
      false,
      "Windows 方言：祖先包住可写根",
    );
    assert.equal(
      sandboxDropsOf(winScope, [windowsInside], path.win32),
      false,
      "Windows 方言：子路径落在可写根里",
    );
  });
});

describe("包含性判据的组件边界：`..` 只是名字前缀时不算上跳", () => {
  it("根内名为 `..cache` 的目录 ⇒ 在根内（不让出：它可写）", () => {
    const root = path.posix.join("/w", "proj");
    const tricky = asOsPath(path.posix.join(root, "..cache"));
    assert.equal(sandboxDropsOf(scopeWith(root), [tricky], path.posix), false);
    const deeper = asOsPath(path.posix.join(root, "..cache", "x"));
    assert.equal(sandboxDropsOf(scopeWith(root), [deeper], path.posix), false);
  });

  it("真正的上跳（`..` 单独一段）⇒ 在根外（不让出）", () => {
    const root = path.posix.join("/w", "proj");
    const parent = asOsPath(path.posix.dirname(root));
    assert.equal(sandboxDropsOf(scopeWith(root), [parent], path.posix), false);
  });

  it("windows 规则下同样成立（`..cache` 在根内）", () => {
    const bs = String.fromCodePoint(92);
    const winRoot = `C:${bs}w${bs}proj`;
    const tricky = asOsPath(`${winRoot}${bs}..cache`);
    assert.equal(sandboxDropsOf(scopeWith(winRoot), [tricky], path.win32), false);
    assert.equal(sandboxDropsOf(scopeWith(winRoot), [asOsPath(`C:${bs}w`)], path.win32), false);
  });
});

describe("disasterTargetPathOf：灾难目标用词 → 绝对路径", () => {
  it("家目录三形（`~` / `~/…` / `$HOME`）各自落在同一棵树里", () => {
    const home = disasterTargetPathOf("~", undefined);
    assert.ok(home !== undefined, "家目录形必须归一得出来");
    assert.ok(path.isAbsolute(home), `家目录归一形必须是绝对路径：${home}`);
    const docs = path.join(home, "Documents");
    assert.equal(disasterTargetPathOf("~/Documents", undefined), docs);
    assert.equal(disasterTargetPathOf("$HOME", undefined), home);
    assert.equal(disasterTargetPathOf("$HOME/Documents", undefined), docs);
  });

  it("绝对路径在原坐标系里做词法归一；宿主不用 / 时交回 undefined", () => {
    const posixHost = path.sep === "/";
    assert.equal(disasterTargetPathOf(ETC_DIR, undefined), posixHost ? ETC_DIR : undefined);
    assert.equal(disasterTargetPathOf(ETC_VIA_PARENT, undefined), posixHost ? "/usr" : undefined);
    assert.equal(disasterTargetPathOf(ETC_DIR, undefined, "/"), ETC_DIR);
    assert.equal(disasterTargetPathOf(ETC_VIA_PARENT, undefined, "/"), "/usr");
    assert.equal(disasterTargetPathOf(ETC_DIR, undefined, "\\"), undefined);
    assert.equal(disasterTargetPathOf(ETC_VIA_PARENT, undefined, "\\"), undefined);
  });

  it("带盘符的 Windows 字形不归一（目标位置要过盘符表，本包明令不猜）", () => {
    assert.equal(disasterTargetPathOf("C:/etc", undefined), undefined);
    assert.equal(disasterTargetPathOf("C:/etc", asOsPath("/w")), undefined);
    assert.equal(disasterTargetPathOf("//server/share", asOsPath("/w")), undefined);
  });

  it("相对形按会话 cwd 归一；cwd 缺席则**交回 undefined**（保守）", () => {
    assert.equal(disasterTargetPathOf(".", asOsPath(WORKSPACE)), WORKSPACE);
    assert.equal(
      disasterTargetPathOf("..", asOsPath(WORKSPACE)),
      path.dirname(WORKSPACE),
      "上跳一级按平台语义",
    );
    assert.equal(disasterTargetPathOf(".", undefined), undefined);
  });

  it("判不出来的一律 undefined：glob / 反斜杠 / `~user` / 变量默认值形", () => {
    for (const word of [
      "/*",
      "/usr/**",
      BRACE_ROOT_TARGET,
      "/e?c",
      "/et[c]",
      "/tmp/$VAR",
      String.raw`C:\Windows`,
      String.raw`~\notes`,
      "~root/.ssh",
      `\${HOME:-/}`,
    ]) {
      assert.equal(disasterTargetPathOf(word, asOsPath("/w")), undefined, word);
    }
  });

  const BRACE_VAR = ["$", "{X}"].join("");
  const CMD_SUBST = ["~", "/$", "(id)"].join("");

  it("家目录**子段**单独判不透明：`~/x` 可判，`~/$W` 判不出来", () => {
    const home = disasterTargetPathOf("~", undefined);
    assert.ok(home !== undefined);
    assert.equal(disasterTargetPathOf("~/Documents", undefined), path.join(home, "Documents"));
    assert.equal(disasterTargetPathOf("$HOME/Documents", undefined), path.join(home, "Documents"));
    for (const word of ["~/$W", `$HOME/${BRACE_VAR}`, "~/$HOME", "~/`id`", CMD_SUBST]) {
      assert.equal(disasterTargetPathOf(word, asOsPath(WORKSPACE)), undefined, word);
    }
  });

  it("变量在**工作区内**展开时不许让出：`rm -rf ~/$W` 真删的是整个工作区", () => {
    const target = disasterTargetPathOf("~/$W", asOsPath(WORKSPACE));
    assert.equal(target, undefined);
    assert.equal(sandboxDropsOf(scopeWith(WORKSPACE), [target]), false);
  });

  it("反引号与引号也判不出来：命令替换要先执行才知位置", () => {
    for (const word of ["`cmd`", "/tmp/`id -u`", '/tmp/x"', "/tmp/a\nb"]) {
      assert.equal(disasterTargetPathOf(word, asOsPath(WORKSPACE)), undefined, word);
    }
  });

  it("含根的 brace 展开式不让出：不会把 /workspace/{...} 当成 workspace 内路径", () => {
    const target = disasterTargetPathOf(BRACE_ROOT_TARGET, asOsPath(WORKSPACE));
    assert.equal(target, undefined);
    assert.equal(sandboxDropsOf(scopeWith(WORKSPACE), [target]), false);
  });
});

describe("sandboxScopeOf 的两道前提：执行器自报在拦 + 策略也说在拦", () => {
  it("执行器自报 danger-full-access ⇒ 不留 scope（哪怕策略说自己 read-only）", () => {
    assert.equal(
      sandboxScopeOf(
        { sandboxMode: FULL_ACCESS_MODE },
        { resolve: () => ({ mode: "read-only", workspaceRoot: WS_ROOT }) },
        undefined,
        identity,
        TEMP_ROOT,
      ),
      undefined,
    );
  });

  it("执行器自报的默认模式不认识 ⇒ 也不留 scope", () => {
    assert.equal(
      sandboxScopeOf(
        { sandboxMode: "future-mode" },
        { resolve: () => ({ mode: "read-only", workspaceRoot: WS_ROOT }) },
        undefined,
        identity,
        TEMP_ROOT,
      ),
      undefined,
    );
  });

  it("宿主实现抛错 ⇒ 按读不到处理，不留 scope（异常不穿进判定链）", () => {
    assert.equal(
      sandboxScopeOf(
        { sandboxMode: WRITABLE_MODE },
        { resolve: hostFailure },
        undefined,
        identity,
        TEMP_ROOT,
      ),
      undefined,
    );
    assert.equal(
      sandboxScopeOf(
        { sandboxMode: WRITABLE_MODE },
        { resolve: () => ({ mode: WS_MODE, workspaceRoot: WS_ROOT }) },
        undefined,
        hostFailure,
        TEMP_ROOT,
      ),
      undefined,
    );
  });
});

/** `/ws` 折成 `/real/ws`、其余原样成功。 */
function wsCanonicalizesToReal(absolute: string): string | undefined {
  return absolute === WS_ROOT ? "/real/ws" : absolute;
}

/** `/tmp` 折不出来，其余原样成功。 */
function tempFails(absolute: string): string | undefined {
  return absolute === TEMP_ROOT ? undefined : absolute;
}

describe("writableRootsOf：任何一个可写根规范化失败 ⇒ 整份不留 scope", () => {
  it("规范化成功的用规范形，失败的那一个退回 resolve 形（两侧同世界）", () => {
    const scope = sandboxScopeOf(
      { sandboxMode: WRITABLE_MODE },
      { resolve: () => ({ mode: WRITABLE_MODE, workspaceRoot: WS_ROOT }) },
      undefined,
      wsCanonicalizesToReal,
      TEMP_ROOT,
    );
    assert.deepEqual(scope?.roots, ["/real/ws", TEMP_ROOT]);
  });

  it("临时区折不出来 ⇒ 整份不留 scope（不拿未解析形顶上）", () => {
    const scope = sandboxScopeOf(
      { sandboxMode: WRITABLE_MODE },
      { resolve: () => ({ mode: WRITABLE_MODE, workspaceRoot: WS_ROOT }) },
      undefined,
      tempFails,
      TEMP_ROOT,
    );
    assert.equal(scope, undefined);
  });

  it("workspaceRoot 读不出（非字符串）⇒ 整份不留 scope，不拿临时区顶替工作区根", () => {
    const scope = sandboxScopeOf(
      { sandboxMode: WRITABLE_MODE },
      { resolve: () => ({ mode: WRITABLE_MODE, workspaceRoot: 42 }) },
      undefined,
      identity,
      TEMP_ROOT,
    );
    assert.equal(scope, undefined);
  });
});

/** 额外可写根那一族的宿主接口：工作区根 `/ws`，额外根由用例给。
 *  平台缺省 POSIX：这一族钉的是「额外根本身进表」的语义；win32 的收窄由下面单独一条
 *  显式注入验证，否则同一份用例会在 Windows CI 上按宿主平台换结论。 */
function scopeWithAdditional(
  additionalWritableRoots: unknown,
  canonicalize: Canonicalize = identity,
  platform: NodeJS.Platform = "linux",
): SandboxScope | undefined {
  return sandboxScopeOf(
    { sandboxMode: WRITABLE_MODE },
    {
      resolve: () => ({
        mode: WRITABLE_MODE,
        workspaceRoot: WS_ROOT,
        additionalWritableRoots,
      }),
    },
    undefined,
    canonicalize,
    { tempDir: TEMP_ROOT, platform },
  );
}

/** 额外可写根那一族的字面量（每个在本节里出现多次，收常量）。 */
const EXTRA_ROOT = "/extra/granted";
const EXTRA_FIRST = "/extra/a";
const EXTRA_SECOND = "/extra/b";
const EXTRA_UNRESOLVED = "/extra/gone";
const READ_ONLY_MODE = "read-only";

describe("additionalWritableRoots：显式授予的目录也是可写根", () => {
  it("宿主不给这一位 ⇒ 根表与只读工作区根时逐字相同", () => {
    assert.deepEqual(scopeWithAdditional(undefined)?.roots, [WS_ROOT, TEMP_ROOT]);
  });

  it("额外根本身进表，排在工作区根之后、临时区之前", () => {
    assert.deepEqual(scopeWithAdditional([EXTRA_ROOT])?.roots, [WS_ROOT, EXTRA_ROOT, TEMP_ROOT]);
  });

  it("多个与重复个：重复只留一个", () => {
    assert.deepEqual(
      scopeWithAdditional([EXTRA_FIRST, EXTRA_SECOND, EXTRA_FIRST, WS_ROOT])?.roots,
      [WS_ROOT, EXTRA_FIRST, EXTRA_SECOND, TEMP_ROOT],
    );
  });

  it("非字符串条目与数组之外的形状 ⇒ 整份不留 scope", () => {
    // 丢掉读不出的那一个等于用不完整的根表推出"沙箱盖得住"，方向是放行。
    assert.equal(scopeWithAdditional([EXTRA_FIRST, 42, "", null]), undefined);
    assert.equal(scopeWithAdditional(EXTRA_FIRST), undefined);
    assert.equal(scopeWithAdditional(null), undefined);
  });

  it("空数组与缺席同义：没有额外 grant", () => {
    assert.deepEqual(scopeWithAdditional([])?.roots, [WS_ROOT, TEMP_ROOT]);
  });

  it("额外根规范化失败 ⇒ 整份不留 scope（不跳过它去用其余根）", () => {
    const scope = scopeWithAdditional([EXTRA_UNRESOLVED], (absolute) =>
      absolute === EXTRA_UNRESOLVED ? undefined : absolute,
    );
    assert.equal(scope, undefined);
  });

  it("工作区根规范化失败时同样整份不留 scope", () => {
    const scope = scopeWithAdditional(undefined, (absolute) =>
      absolute === WS_ROOT ? undefined : absolute,
    );
    assert.equal(scope, undefined);
  });

  it("win32：额外根不计入终端覆盖根（rc.2 的授权只给文件工具）", () => {
    const scope = scopeWithAdditional([EXTRA_ROOT], identity, "win32");
    assert.ok(scope !== undefined);
    assert.deepEqual(scope.roots, [WS_ROOT, TEMP_ROOT]);
    assert.equal(sandboxDropsOf(scope, [asOsPath(EXTRA_ROOT)]), true);
    assert.equal(sandboxDropsOf(scope, [asOsPath(`${EXTRA_ROOT}/deep`)]), true);
  });

  it("额外根之下与其祖先的目标都不算被沙箱完全覆盖", () => {
    const scope = scopeWithAdditional([EXTRA_ROOT]);
    assert.ok(scope !== undefined);
    assert.equal(sandboxDropsOf(scope, [asOsPath(EXTRA_ROOT)]), false);
    assert.equal(sandboxDropsOf(scope, [asOsPath(`${EXTRA_ROOT}/deep`)]), false);
    assert.equal(sandboxDropsOf(scope, [asOsPath("/extra")]), false);
    assert.equal(sandboxDropsOf(scope, [asOsPath("/etc/foo")]), true);
  });

  it("read-only 档不受额外根影响：一切写都被禁，仍判完全覆盖", () => {
    const scope = sandboxScopeOf(
      { sandboxMode: WRITABLE_MODE },
      {
        resolve: () => ({
          mode: READ_ONLY_MODE,
          workspaceRoot: WS_ROOT,
          additionalWritableRoots: [EXTRA_ROOT],
        }),
      },
      undefined,
      identity,
      TEMP_ROOT,
    );
    assert.ok(scope !== undefined);
    assert.equal(scope.mode, READ_ONLY_MODE);
    assert.equal(sandboxDropsOf(scope, [asOsPath(EXTRA_ROOT)]), true);
  });
});

describe("sandboxModeOf：原始模式读法（按档位分叉用的那一份）", () => {
  it("三种模式都原样读出（`danger-full-access` 也在内，这是它与让出判据的分工差别）", () => {
    for (const mode of ["read-only", WS_MODE, FULL_ACCESS_MODE]) {
      assert.equal(
        sandboxModeOf({ sandboxMode: mode }, { resolve: () => ({ mode }) }, undefined),
        mode,
      );
    }
  });

  it("执行器不沙箱 / 形状不符 ⇒ undefined（调用方按 unknown 处理）", () => {
    assert.equal(
      sandboxModeOf({}, { resolve: () => ({ mode: "read-only" }) }, undefined),
      undefined,
    );
    assert.equal(
      sandboxModeOf(undefined, { resolve: () => ({ mode: "read-only" }) }, undefined),
      undefined,
    );
    assert.equal(sandboxModeOf({ sandboxMode: "read-only" }, undefined, undefined), undefined);
    assert.equal(sandboxModeOf({ sandboxMode: "read-only" }, {}, undefined), undefined);
  });

  it("策略解析出来的不是对象 / 模式名不认识 ⇒ undefined", () => {
    assert.equal(
      sandboxModeOf({ sandboxMode: "read-only" }, { resolve: () => 1 }, undefined),
      undefined,
    );
    assert.equal(
      sandboxModeOf({ sandboxMode: "read-only" }, { resolve: () => null }, undefined),
      undefined,
    );
    assert.equal(
      sandboxModeOf(
        { sandboxMode: "read-only" },
        { resolve: () => ({ mode: "future-mode" }) },
        undefined,
      ),
      undefined,
    );
  });

  it("执行器自报 danger-full-access 时以自报为准，不返回策略侧的受限档位", () => {
    assert.equal(
      sandboxModeOf(
        { sandboxMode: FULL_ACCESS_MODE },
        { resolve: () => ({ mode: "read-only" }) },
        undefined,
      ),
      FULL_ACCESS_MODE,
    );
  });

  it("策略 resolve 抛错 ⇒ undefined（异常不穿进同步判定链）", () => {
    assert.equal(
      sandboxModeOf(
        { sandboxMode: "read-only" },
        {
          resolve: (): never => {
            throw new Error("host implementation failed");
          },
        },
        undefined,
      ),
      undefined,
    );
  });

  it("带了会话时把会话交给策略解析（逐会话覆盖按这个对象读）", () => {
    const seen: unknown[] = [];
    const session = { id: "s-1" };
    const mode = sandboxModeOf(
      { sandboxMode: "read-only" },
      {
        resolve: (request: unknown) => {
          seen.push(request);
          return { mode: "read-only" };
        },
      },
      session,
    );
    assert.equal(mode, "read-only");
    assert.deepEqual(seen, [{ session }]);
  });

  it("会话缺席时 resolve 收到空对象（官方读法：没 agent 就 resolve({})）", () => {
    const seen: unknown[] = [];
    sandboxModeOf(
      { sandboxMode: "read-only" },
      {
        resolve: (request: unknown) => {
          seen.push(request);
          return { mode: "read-only" };
        },
      },
      undefined,
    );
    assert.deepEqual(seen, [{}]);
  });
});

describe("sandboxCoveredFacts：只给 rmrf 的灾难目标补覆盖位", () => {
  const facts: PolicyFacts = {
    mode: WS_MODE,
    askable: true,
    autoReview: false,
    sandboxCovers: false,
  };
  const ABSENT_FIX = undefined;
  const scope = scopeWith(WORKSPACE);

  it("无 fix / fix 不是 disasterTarget ⇒ 原样交回同一份 facts", () => {
    assert.equal(
      sandboxCoveredFacts(facts, "rmrf", () => ABSENT_FIX, scope, undefined),
      facts,
    );
    const bypass = { role: "bypassFlag", offending: ["--no-verify"] } as const;
    assert.equal(
      sandboxCoveredFacts(facts, "rmrf", () => bypass, scope, undefined),
      facts,
    );
  });

  it("非 rmrf 键 ⇒ 即使 scope 在场也不补覆盖位", () => {
    assert.equal(
      sandboxCoveredFacts(facts, "gitForcePush", () => ABSENT_FIX, scope, undefined),
      facts,
    );
  });

  it("可判的灾难目标全部落在可写根之外 ⇒ 补成 sandboxCovers: true", () => {
    const fix = { role: "disasterTarget", offending: ["../outside"] } as const;
    assert.deepEqual(
      sandboxCoveredFacts(facts, "rmrf", () => fix, scope, asOsPath(WORKSPACE)),
      {
        ...facts,
        sandboxCovers: true,
      },
    );
  });

  it("空 offending 或用词全判不出来 ⇒ 原样交回（空数组不能让 every 恒真）", () => {
    const empty = { role: "disasterTarget", offending: [] } as const;
    assert.equal(
      sandboxCoveredFacts(facts, "rmrf", () => empty, scope, undefined),
      facts,
    );
    const windows = { role: "disasterTarget", offending: [String.raw`C:\Windows`] } as const;
    assert.equal(
      sandboxCoveredFacts(facts, "rmrf", () => windows, scope, undefined),
      facts,
    );
  });
});

describe("额外目录仅供文件工具：终端覆盖根按平台收窄（Windows）", () => {
  const EXTRA_DIR = path.resolve(path.parse(process.cwd()).root, "extra", "grant");
  const scopeWithExtra = (): SandboxScope | undefined =>
    sandboxScopeOf(
      { sandboxMode: WRITABLE_MODE },
      {
        resolve: () => ({
          mode: WS_MODE,
          workspaceRoot: WORKSPACE,
          additionalWritableRoots: [EXTRA_DIR],
        }),
      },
      undefined,
      identity,
      TEMP_ROOT,
    );
  const targetInExtra = asOsPath(path.join(EXTRA_DIR, "sub"));

  it("在 POSIX 上额外目录计入终端可写根 ⇒ 指向它的删除与根相交，不让出", () => {
    const scope = withPlatform("darwin", scopeWithExtra);
    assert.ok(scope, "解析得出管辖范围");
    assert.ok(scope.roots.includes(asOsPath(EXTRA_DIR)), "POSIX 额外目录在终端覆盖根里");
    assert.equal(sandboxDropsOf(scope, [targetInExtra]), false);
  });

  it("在 win32 上额外目录排除出终端可写根 ⇒ 指向它的删除交给沙箱（沙箱进程写不进那里）", () => {
    const scope = withPlatform("win32", scopeWithExtra);
    assert.ok(scope, "解析得出管辖范围");
    assert.ok(!scope.roots.includes(asOsPath(EXTRA_DIR)), "win32 额外目录不在终端覆盖根里");
    assert.equal(sandboxDropsOf(scope, [targetInExtra]), true);
  });

  it("在 win32 上工作区根仍计入 ⇒ 工作区内的删除依旧不让出（收窄只针对额外目录）", () => {
    const scope = withPlatform("win32", scopeWithExtra);
    assert.ok(scope);
    const targetInWorkspace = asOsPath(path.join(WORKSPACE, "src"));
    assert.equal(sandboxDropsOf(scope, [targetInWorkspace]), false);
  });
});
