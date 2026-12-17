// test/guard/read-targets.test.ts —— pattern-first 读取命令的文件目标提取。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { bashDanger } from "../../lib/guard/danger-rules.ts";
import { lexTokens } from "../../lib/guard/command-segments.ts";
import { readTargetTokens } from "../../lib/guard/read-targets.ts";

const targetsOf = (bin: string, args: string): string[] =>
  readTargetTokens(bin, lexTokens(args)).map((token) => token.value);

describe("readTargetTokens 与 GNU getopt 的 permutation", () => {
  it("模式来源出现在操作数之后时，此前的非选项词仍是文件", () => {
    assert.deepEqual(targetsOf("grep", ".env -e '.*'"), [".env"]);
    assert.deepEqual(targetsOf("rg", ".env -e '.*'"), [".env"]);
    assert.deepEqual(targetsOf("sed", ".env -e 's/./&/'"), [".env"]);
  });

  it("没有模式来源旗标时，第一个操作数仍是模式而不是文件", () => {
    assert.deepEqual(targetsOf("grep", ".env README.md"), ["README.md"]);
    assert.deepEqual(targetsOf("sed", ".env"), []);
  });

  it("模式来源之后再无位置词时不把模式当文件", () => {
    assert.deepEqual(targetsOf("grep", "-e '.*'"), []);
    assert.deepEqual(targetsOf("grep", "-f patterns.txt"), ["patterns.txt"]);
  });

  it("选项终止符之后仍按 pattern-first 语义剥掉未消费的模式", () => {
    assert.deepEqual(targetsOf("grep", "-- .env"), []);
    assert.deepEqual(targetsOf("grep", "-- -e .env"), [".env"]);
  });
});

describe("secretRead 的 getopt 顺序", () => {
  it("模式旗标排在密钥操作数之后仍拦", () => {
    for (const command of ["grep .env -e '.*'", "rg .env -e '.*'", "sed .env -e 's/./&/'"]) {
      assert.equal(bashDanger(command), "secretRead", `漏拦：${command}`);
    }
  });

  it("普通模式参数与模板文件不误拦", () => {
    assert.equal(bashDanger("grep .env README.md"), undefined);
    assert.equal(bashDanger("cat .env.example"), undefined);
  });
});
