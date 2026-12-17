// lib/guard/projection-reader.ts —— 会话投影的 handle 挂载：等待注册结果、发布读取接口、卸载释放。
//
// 官方 `sessionProjections.register` 返回可等待的 handle（`stateOf(session)` + `dispose()`）；
// 注册表级双参 `stateOf(session, key)` 已标记弃用，不再作为兼容读口。注册可能异步拒绝，
// 所以必须先等 ready 再发布读口，失败按"没有可信记录"交证据不可判定。

import { asLedger, toolLedgerProjection } from "./tool-ledger.ts";
import { isProjectionHandle } from "@jayyuen66/dsh-plugin-shared/tool";

/** 清理失败的细节单独取出来：调用方只记日志，不把卸载清理的异常再抛回宿主。 */
function failureTextOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * `ctx.sessionProjections` 的本包读取接口。`stateOf` 的第一参按 `unknown` 收（官方钉名义类
 * `Session`，替身会话永远满足不了）；`register` 的返回域按 `unknown` 收，理由见文件头。
 */
export interface ProjectionsRegistry {
  register: (definition: typeof toolLedgerProjection) => unknown;
}

/** 挂载这一段要的外部动作：发布/撤下读取接口，以及注册一条随插件卸载的结束。 */
export interface LedgerReadFace {
  /** 传 `undefined` 表示撤下读取接口（卸载时的第一步）。 */
  readonly publish: (reader: ((session: unknown) => unknown) | undefined) => void;
  /** 注册一条随插件卸载的结束；结束可以异步（新宿主的释放是异步的）。 */
  readonly effect: (factory: () => () => void) => unknown;
}

/**
 * 注册投影并把可信读取接口发布出去。
 *
 * 发布时机：**注册成功之后**。新宿主的注册可能异步失败，那时先发布出去的读者会永远读到
 * `undefined`，闸门却以为自己有记录；注册失败与注册表缺席同档——证据不可判定。
 *
 * 卸载顺序：先撤对外读取接口、再释放这次注册。新宿主的 handle 释放后**仍可读**，留着它等于让
 * 已卸载的插件继续参与判定。
 *
 * @param registry 宿主注入的投影注册表
 * @param face 发布读取接口与挂卸载清理的两个动作
 */
export async function mountLedgerReader(
  registry: ProjectionsRegistry,
  face: LedgerReadFace,
): Promise<void> {
  let ready: unknown;
  try {
    const pending = registry.register(toolLedgerProjection);
    ready = isProjectionHandle(pending) ? pending : await pending;
  } catch (error) {
    console.warn(
      `[sentinel] sessionProjections register failed, evidence unavailable: ${String(error)}`,
    );
    return;
  }
  if (!isProjectionHandle(ready)) {
    console.warn(
      "[sentinel] sessionProjections.register returned a non-handle value, evidence unavailable",
    );
    return;
  }
  const handle = ready;
  const read = (session: unknown): unknown => handle.stateOf(session);
  // handle 的释放可能异步：拒绝要接住并记录。调用本身留在当前拍上（卸载顺序要可观察），
  // 同步抛出与异步拒绝都在这里统一处理，不把异常留给外层卸载清理链路。
  const release = (): void => {
    void (async () => {
      try {
        await handle.dispose();
      } catch (error) {
        // gates-allow: 释放失败只记 warn；卸载链路不能因一次 dispose 抛错中断
        console.warn(`[sentinel] sessionProjections dispose failed: ${String(error)}`);
      }
    })();
  };
  // 读取接口本身也要做保护：宿主 `stateOf` 抛错时交回"没有可信记录" ⇒ 证据不可判定，
  // 而不是把异常冒进同步判定链。
  face.publish((session) => {
    try {
      return asLedger(read(session));
    } catch (error) {
      console.warn(
        `[sentinel] sessionProjections stateOf threw, evidence unavailable: ${String(error)}`,
      );
      return asLedger(undefined);
    }
  });
  const withdraw = (): void => {
    try {
      face.publish(undefined);
    } catch (error) {
      const detail = failureTextOf(error);
      console.warn(`[sentinel] sessionProjections publish(undefined) failed: ${detail}`);
    }
  };
  try {
    face.effect(() => {
      // 一次性闸门：宿主重复调用 disposer 时不能二次撤下接口/二次释放。
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        withdraw();
        release();
      };
    });
  } catch (error) {
    // 卸载清理没挂上：读取接口已经发布，必须自己撤下并释放，否则插件卸载后仍参与判定。
    withdraw();
    release();
    // gates-allow: 注册失败已撤下读取接口并释放，只记 warn；不能把异常抛给装载器
    console.warn(
      `[sentinel] sessionProjections effect registration failed, reader withdrawn: ${String(error)}`,
    );
  }
}
