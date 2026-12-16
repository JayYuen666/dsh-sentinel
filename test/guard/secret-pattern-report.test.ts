// test/guard/secret-pattern-report.test.ts —— 非法密钥模式点名上报的三条不变式：
// 前缀是本包的日志身份、同一条只报一次、合法或空清单一条都不报。

import { afterEach, beforeEach, describe, it, vi } from "vitest";
import assert from "node:assert/strict";

import { reportRejectedSecretPatterns } from "../../lib/guard/secret-pattern-report.ts";

describe("reportRejectedSecretPatterns：前缀是本包的日志身份", () => {
  /** 收集 `console.warn` 的实参（每个用例自备，`afterEach` 里还原——别让本用例的窃听漏出去）。 */
  let warned: string[];
  let restoreWarn: (() => void) | undefined;

  beforeEach(() => {
    warned = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    });
    restoreWarn = () => {
      spy.mockRestore();
    };
  });

  afterEach(() => {
    restoreWarn?.();
    restoreWarn = undefined;
  });

  it("非法模式被点名，前缀是 [sentinel]", () => {
    reportRejectedSecretPatterns(["((unclosed"]);
    assert.equal(warned.length, 1, "一条非法模式只该产生一行日志");
    assert.match(warned[0] ?? "", /^\[sentinel\] /u, "前缀必须是本包的日志身份");
    assert.match(warned[0] ?? "", /\(\(unclosed/u, "日志里要能看见是哪一条没生效");
  });

  it("同一条非法模式只报一次（去重表跨调用共享）", () => {
    for (let i = 0; i < 3; i += 1) {
      reportRejectedSecretPatterns(["*repeat-me"]);
    }
    assert.equal(warned.length, 1, "重复上报会让判定链每次工具调用都刷屏");
  });

  it("超长或带控制字符的模式只显示一截，且转义成单行", () => {
    const bad = `[unclosed\n${"x".repeat(600)}`;
    reportRejectedSecretPatterns([bad]);
    assert.equal(warned.length, 1);
    const line = warned[0] ?? "";
    assert.equal(line.includes("\n"), false, "模式正文里的换行不能伪造日志行");
    assert.ok(line.endsWith('…"') || line.includes("…"), "超长正文必须截断");
    assert.ok(line.length < 220, "一行日志不能把整段粘贴原样落盘");
  });

  it("一次配置里坏模式过多时，逐条点名有上限并汇总剩余条数", () => {
    const many = Array.from({ length: 25 }, (_value, index) => `[bad-${index}`);
    reportRejectedSecretPatterns(many);
    assert.equal(warned.length, 21, "20 条逐条点名 + 1 条汇总");
    assert.match(warned.at(-1) ?? "", /还有 5 条无效模式未逐条列出/u);
  });

  it("修好之后再去掉记录：同一条再写错会重新点名", () => {
    const bad = "[again-unclosed";
    reportRejectedSecretPatterns([bad]);
    reportRejectedSecretPatterns([bad]);
    assert.equal(warned.length, 1);
    reportRejectedSecretPatterns([]);
    reportRejectedSecretPatterns([bad]);
    assert.equal(warned.length, 2, "已离开无效集合的模式必须从去重表里忘掉");
  });

  it("合法模式一条都不报（安静的路径同样是契约）", () => {
    reportRejectedSecretPatterns([String.raw`secrets/prod\.env$`, "^/etc/shadow$"]);
    assert.deepEqual(warned, [], "合法模式不许产生任何日志");
  });

  it("空清单不报（设置里没配扩展模式是常态，不是异常）", () => {
    reportRejectedSecretPatterns([]);
    assert.deepEqual(warned, []);
  });
});
