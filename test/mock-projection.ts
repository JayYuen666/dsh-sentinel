// 测试替身：把夹具会话的 `events` 读法折成投影 handle 交回，模拟官方 sessionProjections 的
// handle 协议（`stateOf(session)` + `dispose()`）。生产代码只走注册表契约。
import type { SessionEvent } from "@jayyuen66/dsh-plugin-shared/tool";
import { EMPTY_HEADER, foldLedger } from "./guard/ledger-fold.ts";
import type { SessionLogFace } from "../lib/guard/evidence.ts";
import type { ToolLedger } from "../lib/guard/tool-ledger.ts";

export type FixtureSession = SessionLogFace & { readonly events?: unknown };

export function fixtureEventsOf(session: unknown): readonly SessionEvent[] | undefined {
  const reader =
    typeof session === "object" && session !== null && "events" in session
      ? (session as { events?: unknown }).events
      : undefined;
  const value: unknown =
    typeof reader === "function" ? Reflect.apply(reader, session, []) : undefined;
  return Array.isArray(value) ? (value as SessionEvent[]) : undefined;
}

export function mockLedgerOfSession(session: SessionLogFace): ToolLedger | undefined {
  const events = fixtureEventsOf(session);
  const header = session.header ?? EMPTY_HEADER;
  return events === undefined ? undefined : foldLedger(events, header);
}

export function mockProjectionsRegistry(): {
  register: () => {
    stateOf: (session: unknown) => unknown;
    dispose: () => Promise<void>;
  };
} {
  return {
    register: () => ({
      stateOf: (session: unknown): unknown =>
        typeof session === "object" && session !== null ? mockLedgerOfSession(session) : undefined,
      dispose: () => Promise.resolve(),
    }),
  };
}
