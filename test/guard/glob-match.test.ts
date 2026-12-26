// test/guard/glob-match.test.ts —— glob 编译成整串正则的判据。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { GLOB_METACHAR_RE, absoluteGlobCouldHit, globRegExp } from "../../lib/guard/glob-match.ts";

function matches(pattern: string, value: string): boolean {
  return globRegExp(pattern).test(value);
}

describe("globRegExp", () => {
  it("`*` 与 `?` 不跨目录分隔符，`**` 跨", () => {
    assert.equal(matches("a/*/b", "a/x/b"), true);
    assert.equal(matches("a/*/b", "a/x/y/b"), false);
    assert.equal(matches("a/?/b", "a/x/b"), true);
    assert.equal(matches("a/?/b", "a/xy/b"), false);
    assert.equal(matches("a/**/b", "a/x/y/b"), true);
    assert.equal(matches("**", "x/y"), true);
  });

  it("`**/` 连同分隔符一起可省", () => {
    assert.equal(matches("**/*.env", ".env"), true);
    assert.equal(matches("**/*.env", "a/b/.env"), true);
    assert.equal(matches("a/**/b", "a/b"), true);
  });

  it("字符类保留内容并支持取反", () => {
    assert.equal(matches("[ab]", "a"), true);
    assert.equal(matches("[ab]", "c"), false);
    assert.equal(matches("[!a]", "b"), true);
    assert.equal(matches("[!a]", "a"), false);
    assert.equal(matches("[^a]", "b"), true);
    assert.equal(matches("[a-c]", "b"), true);
    assert.equal(matches("[a[b]", "["), true);
  });

  it("未闭合的 `[` 按字面处理，正则元字符被转义", () => {
    assert.equal(matches("a[b", "a[b"), true);
    assert.equal(matches("a+b", "a+b"), true);
    assert.equal(matches("a+b", "aab"), false);
    assert.equal(matches("a.b", "axb"), false);
  });

  it("非法字符类不抛错，按整串字面量匹配", () => {
    assert.doesNotThrow(() => globRegExp("/etc/[z-a]"));
    assert.equal(matches("[z-a]", "[z-a]"), true);
    assert.equal(matches("[z-a]", "z"), false);
    assert.equal(absoluteGlobCouldHit("/etc/[z-a]", ["/etc"]), false);
  });

  it("元字符检测与整串匹配一致", () => {
    assert.equal(GLOB_METACHAR_RE.test("a*"), true);
    assert.equal(GLOB_METACHAR_RE.test("a?"), true);
    assert.equal(GLOB_METACHAR_RE.test("a[b"), true);
    assert.equal(GLOB_METACHAR_RE.test("plain"), false);
  });
});

describe("absoluteGlobCouldHit", () => {
  it("相对 glob 一律不命中", () => {
    assert.equal(absoluteGlobCouldHit("*", ["/home/u"]), false);
    assert.equal(absoluteGlobCouldHit("etc/*", ["/etc/passwd"]), false);
  });

  it("绝对 glob 同时按探针本身与其下一层判", () => {
    assert.equal(absoluteGlobCouldHit("/etc/*", ["/etc"]), true);
    assert.equal(absoluteGlobCouldHit("/etc/*", ["/var"]), false);
    assert.equal(absoluteGlobCouldHit("/etc/", ["/etc"]), true);
  });

  it("根目录模式可能命中任何绝对探针", () => {
    assert.equal(absoluteGlobCouldHit("/", ["/etc/passwd"]), true);
    assert.equal(absoluteGlobCouldHit("/", []), true, "没有探针时也按可能命中保守处理");
  });
});
