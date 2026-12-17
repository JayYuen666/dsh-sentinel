// test/guard/danger-regexes.test.ts —— 正则字面量的密钥模式判据（`/…/flags` 形态）。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { isSlashPatternLiteral } from "../../lib/guard/danger-regexes.ts";

describe("isSlashPatternLiteral", () => {
  it("不以斜杠开头、或不足两个字符时为假", () => {
    assert.equal(isSlashPatternLiteral(""), false);
    assert.equal(isSlashPatternLiteral("/"), false);
    assert.equal(isSlashPatternLiteral("abc"), false);
  });

  it("标准字面量为真，并认合法 flags", () => {
    assert.equal(isSlashPatternLiteral("/secret/u"), true);
    assert.equal(isSlashPatternLiteral("/secret/"), true);
    assert.equal(isSlashPatternLiteral("/a[^/]+b/giu"), true);
  });

  it("字符类里的斜杠不算结束（扫描判据而不是正则）", () => {
    assert.equal(isSlashPatternLiteral("/[/]/u"), true);
  });

  it("转义斜杠不算结束", () => {
    assert.equal(isSlashPatternLiteral(String.raw`/a\/b/u`), true);
  });

  it("没有结尾斜杠、或 flags 非法时为假", () => {
    assert.equal(isSlashPatternLiteral("/unclosed"), false);
    assert.equal(isSlashPatternLiteral("/a/zz"), false);
  });

  it("重复 flag 与互斥的 u+v 都按非法读", () => {
    assert.equal(isSlashPatternLiteral("/a/gg"), false);
    assert.equal(isSlashPatternLiteral("/a/uv"), false);
    assert.equal(isSlashPatternLiteral("/a/vu"), false);
  });

  it("允许的 flag 全集都认", () => {
    assert.equal(isSlashPatternLiteral("/a/dgimsy"), true);
    assert.equal(isSlashPatternLiteral("/a/v"), true);
  });
});
