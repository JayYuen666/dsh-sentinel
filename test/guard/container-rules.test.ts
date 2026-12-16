// test/guard/container-rules.test.ts —— docker / kubectl 子命令判定的纯函数面。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { dockerDanger, kubectlDanger } from "../../lib/guard/container-rules.ts";

describe("dockerDanger", () => {
  it("prune 族按组识别，资源名恰好叫 prune 不算", () => {
    assert.equal(dockerDanger(["docker", "prune"]), "dockerPrune");
    assert.equal(dockerDanger(["docker", "system", "prune"]), "dockerPrune");
    assert.equal(dockerDanger(["docker", "image", "prune"]), "dockerPrune");
    assert.equal(dockerDanger(["docker", "run", "--name", "prune", "x"]), undefined);
  });

  it("全局取值旗标及其独立取值被跳过，不把取值读成子命令", () => {
    assert.equal(dockerDanger(["docker", "-H", "tcp://h:2375", "volume", "prune"]), "dockerPrune");
    assert.equal(dockerDanger(["docker", "--host=tcp://h", "system", "prune"]), "dockerPrune");
  });

  it("compose down -v 判为删卷，且只在 down 之后认 volume 旗标", () => {
    assert.equal(dockerDanger(["docker", "compose", "down", "-v"]), "composeDownVolumes");
    assert.equal(
      dockerDanger(["docker", "compose", "down", "--volumes=true"]),
      "composeDownVolumes",
    );
    assert.equal(dockerDanger(["docker", "compose", "down", "--volumes=false"]), undefined);
    assert.equal(dockerDanger(["docker", "compose", "up", "-v"]), undefined);
    assert.equal(dockerDanger(["docker", "compose", "down", "--remove-orphans"]), undefined);
  });

  it("compose 自己的取值旗标不把 compose 文件名读成子命令", () => {
    assert.equal(
      dockerDanger(["docker", "compose", "-f", "a.yml", "down", "-v"]),
      "composeDownVolumes",
    );
    assert.equal(dockerDanger(["docker", "compose", "-f", "a.yml"]), undefined);
  });

  it("选项终止符之后的词按位置参数读，`--` 后面的 -v 不算删卷旗标", () => {
    assert.equal(dockerDanger(["docker", "compose", "down", "--", "-v"]), undefined);
    assert.equal(dockerDanger(["docker", "compose", "--", "down", "-v"]), "composeDownVolumes");
  });

  it("非 compose 子命令不做删卷判定", () => {
    assert.equal(dockerDanger(["docker", "system", "down", "-v"]), undefined);
  });

  it("compose 的第一个位置词才是子命令，config 里的 down 不是", () => {
    assert.equal(dockerDanger(["docker", "compose", "config", "down", "--volumes"]), undefined);
  });

  it("compose 的预演不按删卷处理，只有明确 false 才算真跑", () => {
    assert.equal(dockerDanger(["docker", "compose", "--dry-run", "down", "-v"]), undefined);
    assert.equal(dockerDanger(["docker", "compose", "down", "--dry-run", "-v"]), undefined);
    assert.equal(dockerDanger(["docker", "compose", "down", "--dry-run=client", "-v"]), undefined);
    assert.equal(
      dockerDanger(["docker", "compose", "down", "--dry-run=false", "-v"]),
      "composeDownVolumes",
    );
  });
});

describe("kubectlDanger", () => {
  it("delete 在无预演时为删除；--dry-run 取值 client/server 时不算", () => {
    assert.equal(kubectlDanger(["kubectl", "delete", "pod", "x"]), "kubectlDelete");
    assert.equal(
      kubectlDanger(["kubectl", "delete", "pod", "x", "--dry-run", "client"]),
      undefined,
    );
    assert.equal(kubectlDanger(["kubectl", "delete", "pod", "x", "--dry-run=server"]), undefined);
    assert.equal(
      kubectlDanger(["kubectl", "delete", "pod", "x", "--dry-run", "none"]),
      "kubectlDelete",
    );
  });

  it("--dry-run 在末尾没有取值时按无预演处理（真会删）", () => {
    assert.equal(kubectlDanger(["kubectl", "delete", "pod", "x", "--dry-run"]), "kubectlDelete");
  });

  it("取值旗标之后的位置词才是子命令，`-n` 的取值不算", () => {
    assert.equal(kubectlDanger(["kubectl", "-n", "delete", "delete", "pod"]), "kubectlDelete");
    assert.equal(kubectlDanger(["kubectl", "-n", "prod", "get", "pods"]), undefined);
  });

  it("日志与 impersonation 的独立取值不把数值读成子命令", () => {
    assert.equal(
      kubectlDanger(["kubectl", "--log-file-max-size", "10", "delete", "pod"]),
      "kubectlDelete",
    );
    assert.equal(
      kubectlDanger(["kubectl", "--as-user-extra", "k=v", "delete", "pod"]),
      "kubectlDelete",
    );
  });

  it("选项终止符之后一律按位置词读", () => {
    assert.equal(kubectlDanger(["kubectl", "delete", "--", "pod"]), "kubectlDelete");
  });

  it("全局取值旗标的附着写法不把子命令读错", () => {
    assert.equal(
      kubectlDanger(["kubectl", "--log-file-max-size=10", "delete", "pod"]),
      "kubectlDelete",
    );
    assert.equal(kubectlDanger(["kubectl", "--as=system:admin", "delete", "pod"]), "kubectlDelete");
    assert.equal(
      kubectlDanger(["kubectl", "--dry-run=client", "delete", "pod"]),
      undefined,
      "附着写法的预演同样有效",
    );
  });
});
