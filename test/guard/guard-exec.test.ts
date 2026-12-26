// test/guard/guard-exec.test.ts —— 从**一次工具调用**进、从**一段拒绝文案**出：整条单参同步谓词
// 在真装配形状下的行为（`createGuard` 的 deps 全部手搓，不装宿主）。
//
// 这里只钉两类事，两类都不是"某条规则命中"（那是 command-rules.test.ts 的面）：
//  ① **不误伤**：正常命令/备份名/中文建目录名一律 `undefined`；
//  ② **单参同步的契约**：返回值只有 `undefined` 或带 `info.name`+`info.code` 的拒绝；同一个
//     执行对象连调两次结论一致（判定不攒状态）。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import { brandString } from "@deepseek-ai/dsh-brand";
import type { ToolExecutionToken, ToolHostId } from "@deepseek-ai/dsh-tools";

import {
  createGuard,
  DENIAL_INFO_NAME,
  effectiveCwdOf,
  TOOLS_UNKNOWN as toolsUnknownOf,
} from "../../lib/guard/guard.ts";
import type { GuardDeps, GuardExecution } from "../../lib/guard/guard.ts";
import { BUILTIN_BASE } from "../../lib/settings-schema.ts";
import type { SentinelSettings } from "../../lib/settings-schema.ts";
import { MESSAGES } from "../../lib/guard/messages.ts";
import type { DangerGuardMessages } from "../../lib/guard/messages.ts";

const FS_ROOT = path.parse(process.cwd()).root;
const TEMP_DIR = path.resolve(FS_ROOT, "tmp");
const WORKSPACE = path.resolve(FS_ROOT, "w");

/** 一份与宿主无关的 deps：没有可选服务、路径规范化按"原样"、临时区钉在宿主平台根下。 */
function depsOf(overrides: Partial<GuardDeps> = {}): GuardDeps {
  return {
    config: (): SentinelSettings => BUILTIN_BASE,
    messages: (): DangerGuardMessages => MESSAGES.zh,
    canonicalize: (absolutePath: string): string => absolutePath,
    tempDir: TEMP_DIR,
    realpath: (target: string): string => target,
    ...overrides,
  };
}

/** 官方 `ToolHostTarget.id` 是品牌串：替身执行对象也得带上它，否则这条用例
 *  测的是"没有执行宿主的调用"，`cwd` 那一支就被静默跳过了。 */
const ENVIRONMENT: ToolHostId = brandString<ToolHostId>("sentinel-test");

/** 把一次调用折成官方 `ToolExecution` 的读取投影。 */
const exec = (name: string, args: Record<string, unknown>, cwd?: string): GuardExecution => ({
  name,
  arguments: args,
  ...(cwd === undefined ? {} : { host: { id: ENVIRONMENT, cwd } }),
});

/** 一处**中文 + 空格**的临时工作目录。这类路径是本仓最容易被"按 ASCII 分词"的写法误伤的形态。 */
const CN_ROOT = path.join(os.tmpdir(), "构建 输出");

describe("不误伤：正常动作一律 undefined", () => {
  const guard = createGuard(depsOf());

  it("日常 git 子命令", () => {
    assert.equal(guard(exec("bash", { command: "git status" })), undefined);
  });

  it("备份目录的名字里带旧后缀、目标在项目内", () => {
    assert.equal(
      guard(
        exec("bash", { command: "mkdir -p ./backup-old && cp -r ./src ./backup-old" }, CN_ROOT),
      ),
      undefined,
    );
  });

  it("中文目录名 + 空格的 mkdir 不触发灾难删除", () => {
    assert.equal(
      guard(exec("bash", { command: "mkdir -p './构建 输出/中间 产物'" }, CN_ROOT)),
      undefined,
    );
  });

  it("相对路径的删除只落在项目内时不拦", () => {
    assert.equal(guard(exec("bash", { command: "rm -rf ./构建 输出" }, CN_ROOT)), undefined);
  });

  it("str_replace_editor view 是只读检视，不被写闸误拦", () => {
    assert.equal(
      guard(exec("str_replace_editor", { command: "view", path: "./notes.txt" }, CN_ROOT)),
      undefined,
    );
  });

  it("只读类工具哪怕目标是 .env 也不拦（读取面另有闸）", () => {
    const dotEnv = path.join(os.homedir(), ".env");
    assert.equal(guard(exec("read", { file_path: dotEnv })), undefined);
  });
});

describe("单参同步：返回值只有两种形状", () => {
  const guard = createGuard(depsOf());

  it("命中时带 DENIAL_INFO_NAME 与规则键作为 code", () => {
    const out = guard(exec("bash", { command: "git commit --no-verify -m x" }));
    assert.notEqual(out, undefined);
    if (out === undefined) {
      return;
    }
    assert.deepEqual(out.info, { name: DENIAL_INFO_NAME, code: "noVerify" });
    assert.ok(out.reason.length > 20, "拒绝理由必须是一段能读的话，不是键名");
  });

  it("同一个执行对象连调两次结论一致（判定不攒状态）", () => {
    const call = exec("bash", { command: "rm -rf /etc" });
    const first = guard(call);
    const second = guard(call);
    assert.deepEqual(second, first);
  });

  it("参数不是对象时按空参数判，不抛", () => {
    assert.equal(guard({ name: "bash", arguments: "not-an-object" }), undefined);
  });
});

describe("开关：guardEnabled 关掉后一律放行", () => {
  it("关掉总开关时连灾难删除也不拦", () => {
    const guard = createGuard(
      depsOf({ config: (): SentinelSettings => ({ ...BUILTIN_BASE, guardEnabled: false }) }),
    );
    assert.equal(guard(exec("bash", { command: "rm -rf /etc" })), undefined);
  });
});

const CMD_RESET_HARD = "git reset --hard";
const CMD_NO_VERIFY = "git commit --no-verify -m x";
const CMD_RM_OUTSIDE = "rm -rf ../outside";
const FULL_ACCESS_MODE = "danger-full-access";
const WORKSPACE_WRITE_MODE = "workspace-write";
const WORKSPACE_SERVICES = {
  shell: { sandboxMode: WORKSPACE_WRITE_MODE },
  sandboxPolicy: { resolve: () => ({ mode: WORKSPACE_WRITE_MODE, workspaceRoot: WORKSPACE }) },
};

/** 一张按名字给服务的读法（`GuardDeps.get` 的投影）。 */
const servicesOf =
  (table: Readonly<Record<string, unknown>>): ((name: string) => unknown) =>
  (name: string): unknown =>
    table[name];

/** 活目录服务替身：`get` 给一支固定串。 */
const LIVE_DIR_SERVICES = servicesOf({ workingDirectory: { get: () => "/live" } });
const EMPTY_DIR_SERVICES = servicesOf({ workingDirectory: { get: () => "" } });
const THROWING_DIR_SERVICES = servicesOf({
  workingDirectory: {
    get: (): string => {
      throw new Error("no session");
    },
  },
});
const SHAPELESS_DIR_SERVICES = servicesOf({ workingDirectory: 7 });

/** 密钥路径夹具：规则只看路径形状，与机器上是否真有这份私钥无关。 */
const SECRET_PATH = "/home/u/.ssh/id_rsa";
/** 「解析不出本机形」的 realpath 替身。 */
const ABSENT_PATH: string | undefined = undefined;
const ABSENT_REALPATH = (): string | undefined => ABSENT_PATH;

/** 坏设置夹具：非数组的追加密钥模式由 `strArray` 在运行期降级。 */
function settingsWithBadPatterns(): SentinelSettings {
  return {
    ...BUILTIN_BASE,
    // type-escape: 这一例要造出设置接口不可能通过 schema 的非数组值，验证运行期降级。
    guardExtraSecretPatterns: 7 as unknown as string[],
  };
}

describe("档位处置：allow、ask 与沙箱覆盖", () => {
  it("工作区档询问通道已接线时把 ask 交给审批", () => {
    const guard = createGuard(
      depsOf({ get: servicesOf(WORKSPACE_SERVICES), confirmChannel: true }),
    );
    assert.equal(guard(exec("bash", { command: CMD_RESET_HARD }, WORKSPACE)), undefined);
  });

  it("完全权限且问不了时放行非硬拦规则", () => {
    const guard = createGuard(
      depsOf({
        get: servicesOf({
          shell: { sandboxMode: FULL_ACCESS_MODE },
          approval: { config: { policy: "never" } },
        }),
      }),
    );
    assert.equal(guard(exec("bash", { command: CMD_RESET_HARD }, WORKSPACE)), undefined);
  });

  it("沙箱完全包住灾难目标时把 rmrf 让给沙箱", () => {
    const guard = createGuard(depsOf({ get: servicesOf(WORKSPACE_SERVICES) }));
    const out = guard({
      name: "bash",
      arguments: { command: CMD_RM_OUTSIDE },
      agent: { session: { header: { cwd: WORKSPACE } } },
    });
    assert.equal(out, undefined);
  });

  it("父执行令牌随 session 交给沙箱策略解析", () => {
    let seen: unknown;
    // type-escape: 宿主以 branded symbol 标识执行令牌；测试只验证原样透传。
    const parent = Symbol("parent-token") as ToolExecutionToken;
    const session = { header: { cwd: WORKSPACE } };
    const guard = createGuard(
      depsOf({
        get: servicesOf({
          shell: { sandboxMode: WORKSPACE_WRITE_MODE },
          sandboxPolicy: {
            resolve: (request: unknown): unknown => {
              seen = request;
              return { mode: WORKSPACE_WRITE_MODE, workspaceRoot: WORKSPACE };
            },
          },
        }),
      }),
    );
    guard({
      name: "bash",
      arguments: { command: CMD_RM_OUTSIDE },
      agent: { session },
      parent: { token: parent, host: undefined },
    });
    assert.deepEqual(seen, { session, parent });
  });

  it("会话 id 不是字符串时上报成无会话", () => {
    const guard = createGuard(depsOf());
    const out = guard({
      name: "bash",
      arguments: { command: CMD_NO_VERIFY },
      agent: { session: { id: 7, header: { cwd: WORKSPACE } } },
    });
    assert.notEqual(out, undefined);
  });
});

describe("密钥面与写闸的结构分支", () => {
  it("追加密钥模式命中时按写闸拒绝", () => {
    const guard = createGuard(
      depsOf({
        config: (): SentinelSettings => ({
          ...BUILTIN_BASE,
          guardExtraSecretPatterns: ["vault"],
        }),
      }),
    );
    const out = guard(exec("write", { file_path: `${WORKSPACE}/vault/creds.txt` }, WORKSPACE));
    assert.notEqual(out, undefined);
    if (out === undefined) {
      return;
    }
    assert.equal(out.info?.code, "write-gate");
  });

  it("没有追加模式、没有工作目录时按默认模式判密钥路径", () => {
    const guard = createGuard(depsOf());
    const out = guard(exec("write", { file_path: SECRET_PATH }));
    assert.notEqual(out, undefined);
    if (out === undefined) {
      return;
    }
    assert.ok(out.reason.length > 0);
  });

  it("写闸把当前 Agent 作用域传给事实门", () => {
    const toolScope = { session: { id: "write-agent" } };
    let seenScope: unknown;
    const guard = createGuard(
      depsOf({
        factDeny: (input) => {
          seenScope = input.toolScope;
        },
      }),
    );
    guard({
      name: "write",
      arguments: { file_path: `${WORKSPACE}/notes.txt`, content: "x" },
      host: { id: ENVIRONMENT, cwd: WORKSPACE },
      agent: toolScope,
    });
    assert.equal(seenScope, toolScope);
  });

  it("写闸没有命中时回 undefined", () => {
    const guard = createGuard(depsOf());
    assert.equal(
      guard(exec("write", { file_path: `${WORKSPACE}/notes.txt` }, WORKSPACE)),
      undefined,
    );
  });

  it("追加密钥模式不是数组时按未配置处理", () => {
    const guard = createGuard(depsOf({ config: settingsWithBadPatterns }));
    const out = guard(exec("write", { file_path: SECRET_PATH }));
    assert.notEqual(out, undefined);
  });
});

describe("上报上下文", () => {
  it("会话 id 是字符串时带进上报上下文", () => {
    const guard = createGuard(depsOf());
    const out = guard({
      name: "bash",
      arguments: { command: CMD_NO_VERIFY },
      agent: { session: { id: "s1" } },
    });
    assert.notEqual(out, undefined);
  });
});

describe("写闸的两处空目标分支", () => {
  it("写工具没有声明目标时按不透明目标拒绝", () => {
    const guard = createGuard(depsOf());
    const out = guard(exec("write", {}));
    assert.match(out?.reason ?? "", /没有解析出任何可核对的目标/u);
  });

  it("密钥目标解析不出本机形时按无形式拒绝", () => {
    const guard = createGuard(depsOf({ realpath: ABSENT_REALPATH }));
    const out = guard(exec("write", { file_path: SECRET_PATH }));
    assert.notEqual(out, undefined);
  });
});

describe("tools 存在性默认读法", () => {
  it("未知部署按工具存在处理", () => {
    assert.equal(toolsUnknownOf("bash"), true);
  });
});

describe("effectiveCwdOf：活目录与回退", () => {
  it("远端目标独占判据，空串按不知道处理", () => {
    assert.equal(effectiveCwdOf(depsOf(), { header: { cwd: "/h" } }, { cwd: "" }), undefined);
  });

  it("会话不是对象时没有头部目录", () => {
    assert.equal(effectiveCwdOf(depsOf(), 7), undefined);
  });

  it("会话没有头部时没有目录", () => {
    assert.equal(effectiveCwdOf(depsOf(), { id: "s1" }), undefined);
  });

  it("workingDirectory 服务给出活目录时优先于头部快照", () => {
    assert.equal(
      effectiveCwdOf(depsOf({ get: LIVE_DIR_SERVICES }), { header: { cwd: "/h" } }),
      "/live",
    );
  });

  it("活目录为空时回退头部快照", () => {
    assert.equal(
      effectiveCwdOf(depsOf({ get: EMPTY_DIR_SERVICES }), { header: { cwd: "/h" } }),
      "/h",
    );
  });

  it("服务读取抛错时回退头部快照", () => {
    assert.equal(
      effectiveCwdOf(depsOf({ get: THROWING_DIR_SERVICES }), { header: { cwd: "/h" } }),
      "/h",
    );
  });

  it("服务形状不符时回退头部快照", () => {
    assert.equal(
      effectiveCwdOf(depsOf({ get: SHAPELESS_DIR_SERVICES }), { header: { cwd: "/h" } }),
      "/h",
    );
  });
});
