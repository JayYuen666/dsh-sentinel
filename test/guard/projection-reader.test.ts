// test/guard/projection-reader.test.ts —— 会话投影的双协议挂载：一次注册、形状分流、
// 发布读取接口、卸载释放。两条协议与三条故障（注册抛错、形状不符、清理注册失败）都在这里。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { mountLedgerReader } from "../../lib/guard/projection-reader.ts";
import type { LedgerReadFace, ProjectionsRegistry } from "../../lib/guard/projection-reader.ts";
import { LEDGER_KEY } from "../../lib/guard/tool-ledger.ts";
import type { ToolLedger } from "../../lib/guard/tool-ledger.ts";
import { loggedText } from "../setup-logs.ts";

const SESSION = { id: "s1" };
const ABSENT_READ: unknown = undefined;
const RELEASE_THROWN: unknown = "release boom";
const PUBLISH_THROWN: unknown = "publish boom";

/** 发布出去的读取接口：用例按需调用，撤下时回到 undefined。 */
interface Published {
  current: ((session: unknown) => unknown) | undefined;
  readonly history: (((session: unknown) => unknown) | undefined)[];
}

function publishedOf(): Published {
  const published: Published = {
    current: undefined,
    history: [],
  };
  return published;
}

/** 发布面与清理面各记一份：清理面把工厂结果也存下来，供用例手动触发卸载。 */
interface FaceRig {
  readonly face: LedgerReadFace;
  readonly published: Published;
  readonly effects: (() => () => void)[];
  effectThrows: boolean;
}

function faceRigOf(): FaceRig {
  const rig: FaceRig = {
    face: {
      publish: (reader) => {
        rig.published.current = reader;
        rig.published.history.push(reader);
      },
      effect: (factory) => {
        if (rig.effectThrows) {
          throw new Error("effect boom");
        }
        rig.effects.push(factory);
      },
    },
    published: publishedOf(),
    effects: [],
    effectThrows: false,
  };
  return rig;
}

/** 合法的记录形状：`asLedger` 认这一个就说明读取接口真接通了。 */
function ledgerOf(): ToolLedger {
  return { calls: [], results: [], length: 0, dropped: false };
}

function registryOf(
  register: ProjectionsRegistry["register"],
  stateOf?: ProjectionsRegistry["stateOf"],
): ProjectionsRegistry {
  return {
    register,
    stateOf: stateOf ?? (() => ABSENT_READ),
  };
}

/** 等异步释放链落定：handle 的 release 把 dispose 包在一层立即执行的 async 里。 */
async function settle(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await Promise.resolve(); // oxlint-disable-line eslint/no-await-in-loop -- 串行清微任务，不能并发
  }
}

describe("投影读取接口：注册失败", () => {
  it("注册同步抛错时记一条降级告警，读取接口不发布", async () => {
    const rig = faceRigOf();
    const registry = registryOf(() => {
      throw new Error("register boom");
    });
    await mountLedgerReader(registry, rig.face);
    assert.equal(rig.published.history.length, 0);
    assert.match(
      loggedText(),
      /sessionProjections register failed, falling back to log scan: Error: register boom/u,
    );
  });

  it("注册异步拒绝时也走降级，不发布读取接口", async () => {
    const rig = faceRigOf();
    const registry = registryOf(() => Promise.reject(new Error("async boom")));
    await mountLedgerReader(registry, rig.face);
    assert.equal(rig.published.history.length, 0);
    assert.match(loggedText(), /falling back to log scan: Error: async boom/u);
  });
});

describe("投影读取接口：形状分流", () => {
  it("既不是 handle 也不是函数时只记形状告警", async () => {
    const rig = faceRigOf();
    const registry = registryOf(() => ({ notAHandle: true }));
    await mountLedgerReader(registry, rig.face);
    assert.equal(rig.published.history.length, 0);
    assert.equal(rig.effects.length, 0);
    assert.match(loggedText(), /returned neither a disposer nor a handle/u);
  });

  it("handle 协议：读 handle 自己的 stateOf，卸载时先撤下接口再释放", async () => {
    const rig = faceRigOf();
    const events: string[] = [];
    const handle = {
      stateOf: (): unknown => ledgerOf(),
      dispose: (): Promise<void> => {
        events.push("dispose");
        return Promise.resolve();
      },
    };
    const registry = registryOf(() => handle);
    await mountLedgerReader(registry, rig.face);
    assert.ok(rig.published.current !== undefined, "注册成功后必须发布读取接口");
    assert.deepEqual(rig.published.current(SESSION), ledgerOf());
    const [factory] = rig.effects;
    assert.ok(factory !== undefined);
    const dispose = factory();
    dispose();
    assert.equal(rig.published.current, undefined, "卸载第一步是撤下读取接口");
    await settle();
    assert.deepEqual(events, ["dispose"]);
    dispose();
    await settle();
    assert.deepEqual(events, ["dispose"], "重复调用撤除器不能二次释放");
  });

  it("handle 的 dispose 拒绝时只记 warn，不把异常留给卸载链", async () => {
    const rig = faceRigOf();
    const registry = registryOf(() => ({
      stateOf: (): unknown => undefined,
      dispose: (): Promise<void> => Promise.reject(new Error("dispose boom")),
    }));
    await mountLedgerReader(registry, rig.face);
    const [factory] = rig.effects;
    assert.ok(factory !== undefined);
    factory()();
    await settle();
    assert.match(loggedText(), /sessionProjections dispose failed: Error: dispose boom/u);
  });

  it("disposer 协议：读注册表的 stateOf，卸载时调用那一个函数", async () => {
    const rig = faceRigOf();
    const reads: unknown[][] = [];
    let released = 0;
    const registry = registryOf(
      () => (): void => {
        released += 1;
      },
      (session, key) => {
        reads.push([session, key]);
        return ledgerOf();
      },
    );
    await mountLedgerReader(registry, rig.face);
    assert.ok(rig.published.current !== undefined);
    assert.deepEqual(rig.published.current(SESSION), ledgerOf());
    assert.deepEqual(reads, [[SESSION, LEDGER_KEY]]);
    const [factory] = rig.effects;
    assert.ok(factory !== undefined);
    factory()();
    assert.equal(released, 1);
    assert.equal(rig.published.current, undefined);
  });

  it("撤下接口抛错时不跳过释放，两条都试并各记 warn", async () => {
    const rig = faceRigOf();
    let released = 0;
    const registry = registryOf(() => (): void => {
      released += 1;
      throw new Error("release boom");
    });
    await mountLedgerReader(registry, rig.face);
    const [factory] = rig.effects;
    assert.ok(factory !== undefined);
    Reflect.set(rig.face, "publish", () => {
      throw new Error("publish boom");
    });
    factory()();
    assert.equal(released, 1, "撤下接口失败不挡释放");
    const logs = loggedText();
    assert.match(logs, /publish\(undefined\) failed: Error: publish boom/u);
    assert.match(logs, /handle release failed: Error: release boom/u);
  });

  it("抛出的不是 Error 时照样把原值写进 warn", async () => {
    const rig = faceRigOf();
    const registry = registryOf(() => (): void => {
      throw RELEASE_THROWN;
    });
    await mountLedgerReader(registry, rig.face);
    const [factory] = rig.effects;
    assert.ok(factory !== undefined);
    Reflect.set(rig.face, "publish", () => {
      throw PUBLISH_THROWN;
    });
    factory()();
    const logs = loggedText();
    assert.match(logs, /publish\(undefined\) failed: publish boom/u);
    assert.match(logs, /handle release failed: release boom/u);
  });
});

describe("投影读取接口：读取接口自身的保护", () => {
  it("宿主 stateOf 抛错时交回没有可信记录并记 warn", async () => {
    const rig = faceRigOf();
    const registry = registryOf(
      () => (): void => undefined,
      () => {
        throw new Error("state boom");
      },
    );
    await mountLedgerReader(registry, rig.face);
    assert.ok(rig.published.current !== undefined);
    assert.equal(rig.published.current(SESSION), undefined);
    assert.match(
      loggedText(),
      /sessionProjections stateOf threw, falling back to log scan: Error: state boom/u,
    );
  });
});

describe("投影读取接口：清理注册失败", () => {
  it("清理注册抛错时自己撤下接口并释放，再记 warn", async () => {
    const rig = faceRigOf();
    rig.effectThrows = true;
    let released = 0;
    const registry = registryOf(
      () => (): void => {
        released += 1;
      },
      () => ledgerOf(),
    );
    await mountLedgerReader(registry, rig.face);
    assert.equal(rig.published.current, undefined, "读取接口必须被撤下");
    assert.equal(released, 1, "注册必须被释放");
    assert.match(loggedText(), /effect registration failed, reader withdrawn: Error: effect boom/u);
  });
});
