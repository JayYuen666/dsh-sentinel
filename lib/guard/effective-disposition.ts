// lib/guard/effective-disposition.ts —— 把**档位事实**与**逐命中事实**折成扫描层要的实际处置。

import path from "node:path";
import { homedir } from "node:os";
import { SANDBOX_COVERED } from "./danger-rules.ts";
import type { BashDenialKey, BashVerdict, Fix } from "./danger-rules.ts";
import { decideRule } from "./mode-policy.ts";
import type { PolicyFacts, RuleVerdict } from "./mode-policy.ts";
import { sandboxCoveredFacts, sandboxScopeWithParent } from "./sandbox-scope.ts";
import type { Canonicalize, SandboxScope, SandboxTempRoot } from "./sandbox-scope.ts";
import { asOsPath } from "./path-format.ts";
import type { OsPath } from "./path-format.ts";

const HOME_ENV_RE = /^(?:\$HOME|\$\{HOME\})(?=$|[\\/])/u;

/** 宿主读好的原始值；两个 `*Raw` 是**惰性读法**，只有真要算沙箱覆盖时才调用。 */
export interface EffectiveDispositionInput {
  readonly facts: PolicyFacts;
  readonly session: unknown;
  /** 嵌套工具调用的父执行令牌；用于读取父执行获准的临时沙箱升权。 */
  readonly parent?: symbol;
  readonly cwd: OsPath | undefined;
  /** 这次调用是否真的在宿主文件沙箱之下（MCP、更宽的显式升权、更弱/完全权限下的等值重复
   *  为 false；判据本体见 lib/guard/shell-face.ts）。
   *  缺席按 true：既有调用点与既有测试的语义不变。 */
  readonly sandbox?: boolean;
  readonly shellRaw: () => unknown;
  readonly policyRaw: () => unknown;
  readonly canonicalize: Canonicalize;
  readonly tempDir: SandboxTempRoot;
}

/** 统一处理侧一次要的两样：最终处置 + 覆盖后的事实（上报里要记的是哪一个处置档、沙箱有没有让出）。 */
export interface EffectiveOutcome {
  readonly verdict: RuleVerdict;
  readonly facts: PolicyFacts;
}

/** 扫描层排序与统一处理共用的两个函数。 */
export interface EffectiveDisposition {
  readonly dispositionOf: (verdict: BashVerdict) => RuleVerdict;
  readonly coveredFactsOf: (key: BashDenialKey, fix: Fix | undefined) => PolicyFacts;
  /** 统一处理侧专用：按 (key, fix) 一次求出处置与覆盖后的事实。"排序与统一处理必须同一处置"
   *  这条不变量由**结构**保证——统一处理处手写 `decideRule(facts, key)`（漏掉覆盖）的写法
   *  没有这个成员可调，也就写不出来。 */
  readonly verdictOf: (key: BashDenialKey, fix: Fix | undefined) => EffectiveOutcome;
}

/** 宿主持有的稳定值；`shellRaw` / `policyRaw` 每趟实时读取（服务可能换代）。 */
export interface EffectiveDispositionHost {
  readonly shellRaw: () => unknown;
  readonly policyRaw: () => unknown;
  readonly canonicalize: Canonicalize;
  readonly tempDir: SandboxTempRoot;
}

/** 一次调用要变的三个输入（会话、cwd、档位事实）。 */
export type DispositionFactory = (
  session: unknown,
  cwd: string | undefined,
  facts: PolicyFacts,
  sandbox?: boolean,
  parent?: symbol,
) => EffectiveDisposition;

/**
 * 造一个逐命中处置器。沙箱那一边**惰性读一次**：只有命令里真的出现 `SANDBOX_COVERED` 的命中
 * 才付这份解析；普通 bash 调用与不含 rmrf 的串不额外读盘。
 *
 * @param input 档位事实、cwd 与宿主服务的原始读法。
 * @returns 排序共用的 `dispositionOf` 与统一处理用的 `verdictOf`；`coveredFactsOf` 是两者共用的
 *   中间步，生产统一处理不直接调它。
 */
export function effectiveDispositionOf(input: EffectiveDispositionInput): EffectiveDisposition {
  const home = homedir();
  const expandedOf = (word: string): string => {
    if (word === "~") {
      return home;
    }
    if (word.startsWith("~/")) {
      return path.join(home, word.slice(2));
    }
    return path.normalize(word.replace(HOME_ENV_RE, home));
  };
  let scope: SandboxScope | undefined;
  let scopeComputed = false;
  const scopeOf = (): SandboxScope | undefined => {
    if (!scopeComputed) {
      scopeComputed = true;
      try {
        scope = sandboxScopeWithParent(input.shellRaw(), input.policyRaw(), input.session, {
          canonicalize: input.canonicalize,
          tempRoot: input.tempDir,
          ...(input.parent === undefined ? {} : { parent: input.parent }),
        });
      } catch {
        return undefined as SandboxScope | undefined;
      }
    }
    return scope;
  };
  const canonicalFixOf = (fix: Fix | undefined): Fix | undefined => {
    if (fix?.role !== "disasterTarget") {
      return fix;
    }
    return {
      ...fix,
      offending: fix.offending.map((word) => {
        const expanded = expandedOf(word);
        return path.isAbsolute(expanded) ? (input.canonicalize(expanded) ?? word) : word;
      }),
    };
  };
  const coveredFactsOf = (key: BashDenialKey, fix: Fix | undefined): PolicyFacts => {
    if (
      input.sandbox === false &&
      key === "nestedShellUnconfirmed" &&
      input.facts.mode !== "danger-full-access"
    ) {
      return { ...input.facts, mode: "unknown" };
    }
    if (input.sandbox === false || !SANDBOX_COVERED.has(key)) {
      return input.facts;
    }
    return sandboxCoveredFacts(input.facts, key, () => canonicalFixOf(fix), scopeOf(), input.cwd);
  };
  const verdictOf = (key: BashDenialKey, fix: Fix | undefined): EffectiveOutcome => {
    const covered = coveredFactsOf(key, fix);
    return { verdict: decideRule(covered, key), facts: covered };
  };
  return {
    dispositionOf: (verdict) => verdictOf(verdict.key, verdict.fix).verdict,
    coveredFactsOf,
    verdictOf,
  };
}

/**
 * 造一个**按调用**求值的工厂：宿主在装配期建一次，guard 与审批通道各自拿它算同一份
 * 实际处置，于是"排序用一份、统一处理用另一份"在结构上不成立。
 *
 * @param host 稳定的宿主接口（服务读法、路径规范化、临时目录）。
 * @returns 由 `(session, cwd, facts)` 得到处置器的工厂。
 */
export function effectiveDispositionFactory(host: EffectiveDispositionHost): DispositionFactory {
  return (session, cwd, facts, sandbox, parent) =>
    effectiveDispositionOf({
      facts,
      session,
      ...(parent === undefined ? {} : { parent }),
      ...(sandbox === undefined ? {} : { sandbox }),
      cwd:
        cwd === undefined || cwd.length === 0 || !path.isAbsolute(cwd)
          ? undefined
          : asOsPath(host.canonicalize(cwd) ?? cwd),
      shellRaw: host.shellRaw,
      policyRaw: host.policyRaw,
      canonicalize: host.canonicalize,
      tempDir: host.tempDir,
    });
}
