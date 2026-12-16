// test/check-chain.test.ts —— `check` 链的形状锁。
//
// 为什么要有这条测试：链上每一段的**位置**都是判据。`check:pre` 段只读源码，摆到 build 之后
// 等于让一棵有类型错误的树先被打成产物；`check:post` 段的覆盖率门读的是 test 刚写出的
// `coverage/coverage-summary.json`，摆到 test 之前只会读到上一轮的残留或什么都没有。删一段、
// 挪错一格、把某条腿换成别的脚本，都不会让任何别的用例失败，所以这里逐段写死期望值。
// 期望值刻意不从 package.json 现量派生：从实现推出来的期望会跟着实现一起错。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const RUN_PREFIX = "npm run --loglevel=warn ";
const PRE = "check:pre";
const POST = "check:post";
const TEST = "test";

/** check 链的期望分段，逐段写死：改链就要改这里，改这里就得说清为什么。 */
const EXPECTED_CHECK: readonly string[] = [
  "check:pre",
  "build:client",
  "build",
  "test",
  "check:post",
];

/** 读一条脚本正文；缺这条脚本即红（链要么少了一段，要么被改名了）。 */
function scriptOf(name: string): string {
  const raw = readFileSync(path.join(PKG_DIR, "package.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  assert.ok(typeof parsed === "object" && parsed !== null, "package.json 必须是对象");
  const scripts: unknown = Reflect.get(parsed, "scripts");
  assert.ok(
    typeof scripts === "object" && scripts !== null,
    "package.json 的 scripts 段必须是对象",
  );
  const value: unknown = Reflect.get(scripts, name);
  assert.equal(typeof value, "string", `package.json 里没有 ${name} 脚本`);
  return String(value);
}

/** 按 `&&` 切段并去掉空白。 */
function segments(script: string): string[] {
  return script
    .split("&&")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** 把一段 `npm run --loglevel=warn <名>` 折回脚本身份，裸命令原样返回。 */
function legName(segment: string): string {
  return segment.startsWith(RUN_PREFIX) ? segment.slice(RUN_PREFIX.length) : segment;
}

describe("check 链的形状", () => {
  it("check 的分段与顺序与设计一致", () => {
    assert.deepEqual(
      segments(scriptOf("check")).map((segment) => legName(segment)),
      [...EXPECTED_CHECK],
    );
  });

  it("check:pre 与 check:post 落到门禁的两段，且顺序是 pre → … → post", () => {
    assert.equal(scriptOf(PRE), "node scripts/gates.mjs run --pre");
    assert.equal(scriptOf(POST), "node scripts/gates.mjs run --post");
    const chain = segments(scriptOf("check")).map((segment) => legName(segment));
    assert.equal(chain.indexOf(PRE), 0, "check:pre 必须是第一段：坏树不该先被打成产物");
    assert.ok(
      chain.indexOf(POST) > chain.indexOf(TEST),
      "check:post 必须排在 test 之后：覆盖率摘要由 test 写出",
    );
  });

  // CI 不跑 check:post（装配冒烟要一次真实启动的记录），所以两条链的差异必须有地方锁定：
  // 若哪天有人把 post 塞回 CI 侧，或者让 check:ci 少跑 test，这里会先红。
  it("check:ci 是 check 去掉最后一段 check:post", () => {
    assert.equal(EXPECTED_CHECK.at(-1), POST, "check 的最后一段必须是 check:post");
    assert.deepEqual(
      segments(scriptOf("check:ci")).map((segment) => legName(segment)),
      EXPECTED_CHECK.filter((leg) => leg !== POST),
      "check:ci 与 check 的差别只许是少了 check:post 这一段",
    );
  });

  it("三个单跑入口还在，且都指向同一份门禁脚本", () => {
    assert.equal(scriptOf("check:gates"), "node scripts/gates.mjs run --all");
    assert.equal(scriptOf("check:close"), "node scripts/gates.mjs run --close");
    assert.equal(scriptOf("check:report"), "node scripts/gates.mjs run --report");
  });
});
