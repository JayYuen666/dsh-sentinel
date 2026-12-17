// test/guard/path-format.test.ts —— brand 构造器与去 brand 的交回：运行期一字不变。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { asOsPath, asPosixPath, asWin32Path, plainPath } from "../../lib/guard/path-format.ts";

describe("path-format 的 brand 构造器", () => {
  it("三个构造器都只做声明：交回与入参逐字相同", () => {
    assert.equal(asOsPath("/tmp/a"), "/tmp/a");
    assert.equal(asPosixPath("~/x"), "~/x");
    assert.equal(asWin32Path(String.raw`C:\x`), String.raw`C:\x`);
    assert.equal(asWin32Path(String.raw`\\server\share`), String.raw`\\server\share`);
  });

  it("plainPath 去 brand 后仍是同一个字符串", () => {
    assert.equal(plainPath(asOsPath("/a/b")), "/a/b");
    assert.equal(plainPath(asPosixPath("/etc")), "/etc");
    assert.equal(plainPath(asWin32Path(String.raw`D:\p`)), String.raw`D:\p`);
  });
});
