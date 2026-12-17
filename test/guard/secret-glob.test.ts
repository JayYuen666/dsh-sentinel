// test/guard/secret-glob.test.ts —— 密钥面 glob 的两条纯判据：词干命中与 dotfile-only 形态。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  SECRET_GLOB_PROBES,
  SECRET_GLOB_STEM_RE,
  isDotfileOnlyGlob,
} from "../../lib/guard/secret-glob.ts";

describe("isDotfileOnlyGlob", () => {
  it("只由点与 glob 元字符组成时为真", () => {
    assert.equal(isDotfileOnlyGlob(".*"), true);
    assert.equal(isDotfileOnlyGlob(".??*"), true);
    assert.equal(isDotfileOnlyGlob(".[]*"), true);
    assert.equal(isDotfileOnlyGlob(".[!.]*"), true);
    assert.equal(isDotfileOnlyGlob(".[^.]*"), true);
  });

  it("带目录前缀时只看最后一个路径段", () => {
    assert.equal(isDotfileOnlyGlob("./.*"), true);
    assert.equal(isDotfileOnlyGlob("~/.*"), true);
    assert.equal(isDotfileOnlyGlob("**/.*"), true);
    assert.equal(isDotfileOnlyGlob("src/.[!.]*"), true);
    assert.equal(isDotfileOnlyGlob(String.raw`C:\\Users\\bob\\.*`), true);
  });

  it("不带前导点一律为假（普通 glob 不是 dotfile-only）", () => {
    assert.equal(isDotfileOnlyGlob("*"), false);
    assert.equal(isDotfileOnlyGlob("src/*.ts"), false);
  });

  it("只有一个点时为假：它没有词干也没有匹配面", () => {
    assert.equal(isDotfileOnlyGlob("."), false);
  });

  it("含普通字母时为假（`.env` 这类有词干，交给词干判据）", () => {
    assert.equal(isDotfileOnlyGlob(".env"), false);
    assert.equal(isDotfileOnlyGlob(".env*"), false);
    assert.equal(isDotfileOnlyGlob(".git*"), false);
  });
});

describe("凭据面词干判据", () => {
  it("命中凭据面词干，而 .gitignore 这类普通 dotfile 不命中", () => {
    assert.equal(SECRET_GLOB_STEM_RE.test(".env"), true);
    assert.equal(SECRET_GLOB_STEM_RE.test(".env.local"), true);
    assert.equal(SECRET_GLOB_STEM_RE.test("id_rsa"), true);
    assert.equal(SECRET_GLOB_STEM_RE.test("secrets.yaml"), true);
    assert.equal(SECRET_GLOB_STEM_RE.test(".gitignore"), false);
    assert.equal(SECRET_GLOB_STEM_RE.test("readme.md"), false);
  });

  it("密钥扩展名族与 .envrc 也进词干（`*.pem` 这类 glob 不在筛选层被丢掉）", () => {
    for (const name of [
      ".envrc",
      "server.pem",
      "client.key",
      "store.p12",
      "bundle.pfx",
      "app.keystore",
      "signer.jks",
    ]) {
      assert.equal(SECRET_GLOB_STEM_RE.test(name), true, name);
    }
  });

  it("大小写不敏感：`.ENV` 同样命中", () => {
    assert.equal(SECRET_GLOB_STEM_RE.test(".ENV"), true);
  });
});

describe("凭据面探针清单", () => {
  it("探针清单覆盖凭据面的几大族，且每一条都带词干", () => {
    for (const probe of SECRET_GLOB_PROBES) {
      assert.ok(probe.length > 0, `空探针：${JSON.stringify(probe)}`);
    }
    for (const expected of [
      ".env",
      ".ssh/id_rsa",
      ".git-credentials",
      "token.json",
      "server.pem",
    ]) {
      assert.ok(SECRET_GLOB_PROBES.includes(expected), `探针清单缺 ${expected}`);
    }
  });
});
