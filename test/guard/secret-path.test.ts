// test/guard/secret-path.test.ts —— 写类调用的**密钥路径**判定：中文/空格路径按 UTF-8 原样比较，
// 软链指向的凭据面也算命中（`editDanger` + `resolvedFormsOf` 的合成行为）。
//
// 为什么这三条要从"写闸"的角度钉：`command-rules.test.ts` 判的是命令串里的形态，而密钥面靠的是
// **路径目标**——它的失败形态恰好是"看起来拦了、其实按 ASCII 分词把中文路径切成了别的东西"，
// 或者"软链把凭据面藏在项目里，读书面量看不出来"。两条都不会让命令规则用例失败。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import { editDanger, isSecretPath } from "../../lib/guard/danger-rules.ts";
import { resolvedFormsOf } from "../../lib/guard/target-paths.ts";

/** 一处中文 + 空格的临时目录：这类路径最容易被"按空白切分"的写法误伤。 */
const CN_ROOT = path.join(os.tmpdir(), "项目 甲");
/** 凭据文件名（与根目录无关，只判末段）。 */
const ID_RSA = ".ssh/id_rsa";
/** "解析不出来"的那一个本机形解析（`LocalRealpath` 交回 `undefined` = 没有这一形）。 */
const NOTHING_RESOLVES = (): string | undefined => undefined;

describe("isSecretPath：末段判据不依赖路径编码", () => {
  it("中文目录下的 .ssh/id_rsa 照样命中", () => {
    assert.equal(isSecretPath(path.join(CN_ROOT, ID_RSA)), true);
  });

  it("带空格的 .env.local 照样命中", () => {
    assert.equal(isSecretPath(path.join(CN_ROOT, "配置 备份", ".env.local")), true);
  });

  it("普通源码路径不命中", () => {
    assert.equal(isSecretPath(path.join(CN_ROOT, "src", "main.ts")), false);
  });

  it("windows 反斜杠路径同样命中（判据不假设分隔符是正斜杠）", () => {
    const windowsPath = ["C:", "Users", "甲 乙", ".ssh", "id_rsa"].join("\\");
    assert.equal(isSecretPath(windowsPath), true);
    assert.equal(isSecretPath(["secret", "dir", "id_rsa"].join("\\")), true, "相对的反斜杠形");
  });
});

describe("editDanger：中文/空格路径的密钥写入被拦，且理由点名目标", () => {
  const args = { file_path: path.join(CN_ROOT, ID_RSA) };

  it("命中时交回 secretPath 键与**原样**目标（不做任何编码转换）", () => {
    const denial = editDanger(args, { cwd: CN_ROOT });
    assert.notEqual(denial, undefined);
    if (denial === undefined) {
      return;
    }
    assert.equal(denial.key, "secretPath");
    assert.equal(denial.target, path.join(CN_ROOT, ID_RSA));
  });

  it("同一目标写成相对形时按 cwd 归一后仍命中", () => {
    const denial = editDanger({ file_path: ID_RSA }, { cwd: CN_ROOT });
    assert.equal(denial?.key, "secretPath");
  });

  it("普通源码写入不拦", () => {
    assert.equal(
      editDanger({ file_path: path.join(CN_ROOT, "src", "main.ts") }, { cwd: CN_ROOT }),
      undefined,
    );
  });
});

describe("resolvedFormsOf：软链把凭据面藏在项目里时能露形", () => {
  /** 项目里那条"看起来无害"的链接名。 */
  const linkName = "link";
  /** 它真正指向的凭据面（在项目之外）。 */
  const secretPath = path.join(os.homedir(), ID_RSA);
  /** 假本机解析：只认 `link` 这一个，其余按 cwd 归一（与真 realpath 的"解析不出来就没有这一形"同形）。 */
  const fakeRealpath = (target: string, cwd: string | undefined): string =>
    target === linkName ? secretPath : path.resolve(cwd ?? process.cwd(), target);

  it("写字面量 link 时，上报形里带出真正的凭据路径", () => {
    const forms = resolvedFormsOf([linkName], CN_ROOT, fakeRealpath);
    assert.deepEqual(forms[linkName], [secretPath]);
  });

  it("解析不出任何形时这条目标不进表（缺席 = 没看到软链状态，不是放行）", () => {
    const forms = resolvedFormsOf([linkName], CN_ROOT, NOTHING_RESOLVES);
    assert.equal(Object.hasOwn(forms, linkName), false);
  });

  it("相对形按 cwd 归一后进表", () => {
    const forms = resolvedFormsOf([ID_RSA], CN_ROOT, fakeRealpath);
    assert.deepEqual(forms[ID_RSA], [path.join(CN_ROOT, ID_RSA)]);
  });
});
