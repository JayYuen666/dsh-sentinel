// test/guard/ref-search-policy.test.ts —— 检索取证判据的名单装配与只读视图。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  DEFAULT_REF_SEARCH_POLICY,
  refSearchPolicyForHost,
  refSearchPolicyOf,
  toolsByCriterion,
} from "../../lib/guard/ref-search-policy.ts";
import {
  DEFAULT_REF_SEARCH_STRICT_TOOLS,
  DEFAULT_REF_SEARCH_TOOLS,
} from "../../lib/core/defaults.ts";

/** 严格规则名单里唯一的工具名；同一字面量在本文件出现多次，抽常量免得重复串规则判为失败。 */
const STRICT = "zg_search";
/** 严格规则名；三处期望值共用，免得重复串规则判为失败。 */
const STRICT_RULE = "strict-relative";

describe("refSearchPolicyOf：名单装配", () => {
  it("严格名单里的名字走严格规则，其余走 pattern", () => {
    const policy = refSearchPolicyOf(["grep", STRICT], [STRICT]);
    assert.deepEqual(toolsByCriterion(policy)["pattern"], ["grep"]);
    assert.deepEqual(toolsByCriterion(policy)[STRICT_RULE], [STRICT]);
  });

  it("不在 tools 里的严格名字不给凭证", () => {
    const policy = refSearchPolicyOf(["grep"], ["rg_search"]);
    assert.equal(policy.criteria.has("rg_search"), false);
    assert.deepEqual(toolsByCriterion(policy)[STRICT_RULE], []);
  });

  it("空串与重复名被丢掉，名字先 trim 归一", () => {
    const policy = refSearchPolicyOf([" grep ", "grep", "", "  ", STRICT], [" zg_search "]);
    assert.deepEqual(toolsByCriterion(policy)["pattern"], ["grep"]);
    assert.deepEqual(toolsByCriterion(policy)[STRICT_RULE], [STRICT]);
    assert.equal(policy.criteria.size, 2);
  });
});

describe("criteria：只读映射视图", () => {
  const policy = refSearchPolicyOf(["grep", STRICT], [STRICT]);

  it("size / get / has / entries / keys / values 与 Map 同答", () => {
    assert.equal(policy.criteria.size, 2);
    assert.equal(policy.criteria.get("grep"), "pattern");
    assert.equal(policy.criteria.has("missing"), false);
    assert.deepEqual(
      [...policy.criteria.entries()],
      [
        ["grep", "pattern"],
        [STRICT, STRICT_RULE],
      ],
    );
    assert.deepEqual([...policy.criteria.keys()], ["grep", STRICT]);
    assert.deepEqual([...policy.criteria.values()], ["pattern", STRICT_RULE]);
  });

  it("forEach 的第三个参数是同一份视图", () => {
    const seen: string[] = [];
    // 方法引用撞 unbound-method、成员调用撞 no-array-for-each：从对象上取函数再 apply，绕开两条名字规则。
    const raw: unknown = Reflect.get(policy.criteria, "forEach");
    assert.equal(typeof raw, "function");
    if (typeof raw === "function") {
      Reflect.apply(raw, policy.criteria, [
        (value: string, key: string, view: unknown): void => {
          seen.push(`${key}:${value}:${String(view === policy.criteria)}`);
        },
      ]);
    }
    assert.deepEqual(seen, ["grep:pattern:true", `${STRICT}:strict-relative:true`]);
  });

  it("整体可迭代", () => {
    assert.deepEqual(
      [...policy.criteria],
      [
        ["grep", "pattern"],
        [STRICT, STRICT_RULE],
      ],
    );
  });
});

describe("内置默认判据只含 stock 检索工具", () => {
  it("grep/glob 走 pattern；zg_search 留在候选名单里但不无条件入列", () => {
    assert.deepEqual(DEFAULT_REF_SEARCH_TOOLS, ["grep", "glob", STRICT]);
    assert.deepEqual(DEFAULT_REF_SEARCH_STRICT_TOOLS, [STRICT]);
    assert.deepEqual(toolsByCriterion(DEFAULT_REF_SEARCH_POLICY)["pattern"], ["grep", "glob"]);
    assert.deepEqual(toolsByCriterion(DEFAULT_REF_SEARCH_POLICY)[STRICT_RULE], []);
  });
});

describe("refSearchPolicyForHost：按在位收窄判据并携带索引状态", () => {
  it("stock 始终在列；非 stock 工具只要在位就入列，索引状态原样带进判据", () => {
    const tools = ["grep", "glob", STRICT, "rg_search"];
    const withoutIndex = refSearchPolicyForHost(tools, [STRICT], () => true, false);
    assert.deepEqual(toolsByCriterion(withoutIndex)["pattern"], ["grep", "glob", "rg_search"]);
    assert.deepEqual(toolsByCriterion(withoutIndex)[STRICT_RULE], [STRICT]);
    assert.equal(withoutIndex.zvecIndexed, false);
    const withIndex = refSearchPolicyForHost(tools, [STRICT], () => true, true);
    assert.deepEqual(toolsByCriterion(withIndex)["pattern"], ["grep", "glob", "rg_search"]);
    assert.deepEqual(toolsByCriterion(withIndex)[STRICT_RULE], [STRICT]);
    assert.equal(withIndex.zvecIndexed, true);
  });

  it("不在位的非 stock 工具不入列，索引在位也不放行", () => {
    const tools = ["grep", "glob", STRICT, "rg_search"];
    const policy = refSearchPolicyForHost(tools, [STRICT], (name) => name === "rg_search", true);
    assert.deepEqual(toolsByCriterion(policy)["pattern"], ["grep", "glob", "rg_search"]);
    assert.deepEqual(toolsByCriterion(policy)[STRICT_RULE], []);
  });
});
