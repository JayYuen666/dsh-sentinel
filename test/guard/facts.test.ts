// test/guard/facts.test.ts —— 取证门的**结构面**：缺项枚举、退化路径、免取证后缀，以及
// 「每一条指令都真的能照着做」这件事实。
//
// 本文件只问三件仍然成立的事，不测任何状态机：拒绝计数、配额放行、收敛键比对这一类
// 决策态在本包里根本不存在——文件级「未读先改」的拦截由官方 `fs-observation-policy` 行
// 承担，本包没有 `FactGate` 实例、没有 `maxDenies`、也没有 `quota`。

import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { NO_DELIVERY, SKIP_EXT_RE, undeterminable } from "../../lib/guard/facts.ts";
import type { FactNeed, NeedWhy } from "../../lib/guard/facts.ts";
import { gapLine, renderDenyMessage } from "../../lib/guard/gaps.ts";
import { MESSAGES } from "../../lib/guard/messages.ts";
import { refSearchPolicyOf } from "../../lib/guard/ref-search-policy.ts";
import type { RefSearchPolicy } from "../../lib/guard/ref-search-policy.ts";

/** 中文文案表：host 在调用点做同样的事（renderDenyMessage 把消息表当参数收）。 */
const MESSAGES_ZH = MESSAGES.zh;

/** `NeedWhy` 的穷尽表：新增字面量而不补这一格时，`Record` 让这里当场编译错误。
 *  渲染全组合用例从这里派生，不会只剩一侧漏测。 */
const NEED_WHY_SET: Record<NeedWhy, true> = {
  never: true,
  failed: true,
  narrow: true,
};
const ALL_NEED_WHY = Object.keys(NEED_WHY_SET) as NeedWhy[];
const ZG_SEARCH = "zg_search";

/** 每个 need 应当产出的操作词——缺了说明文案退化成空串或纯标签。 */
const OPERABLE: Record<FactNeed, RegExp> = {
  refs: /grep|glob|zg_search|probe|search|探查|引用/iu,
  test: /probe|search|搜|探查|触达/iu,
  e2e: /probe|search|搜|探查|触达/iu,
  docs: /probe|search|搜|探查|触达/iu,
};

/** `FactNeed` 的字面量清单：渲染全组合用例按它遍历，不从实现派生。 */
const LITERAL_NEEDS: readonly FactNeed[] = ["refs", "test", "e2e", "docs"];

describe("gapLine：need × why 每一格都产出具操作性的文案", () => {
  it("全部组合都非空、含操作词、并落到目标名", () => {
    for (const need of LITERAL_NEEDS) {
      for (const why of ALL_NEED_WHY) {
        const line = gapLine(
          { need, why },
          { targetName: "a.ts", searchPath: "/w/proj" },
          MESSAGES_ZH,
        );
        assert.ok(typeof line === "string" && line.length > 4, `gapLine(${need},${why}) 为空/过短`);
        assert.match(line, OPERABLE[need], `gapLine(${need},${why}) 缺操作词`);
        assert.match(line, /a\.ts/u, `gapLine(${need},${why}) 未落到目标名`);
      }
    }
  });

  it("hint 会被拼进文案（host 注入具体路径/文件名时提示可达）", () => {
    const line = gapLine(
      { need: "refs", why: "narrow", hint: "你上次 grep 的 path 是 lib/" },
      { targetName: "x.ts", searchPath: "/w" },
      MESSAGES_ZH,
    );
    assert.match(line, /lib\//u, "hint 应拼进指令");
    assert.match(line, /grep|glob|zg_search/u, "narrow 的 refs 应指出作用域问题");
  });

  it("未带 ctx 时回落占位名，而不是渲染出空串", () => {
    const line = gapLine({ need: "test", why: "never" }, undefined, MESSAGES_ZH);
    assert.ok(line.includes(MESSAGES_ZH.defaultTargetName), "缺省目标名应来自文案表");
  });
});

/** 只换检索判据的 refs 指令文案（refs 是唯一点名检索工具名的 need）。 */
const refsLine = (policy: RefSearchPolicy | undefined, why: NeedWhy = "never"): string => {
  const searchPolicy = policy === undefined ? {} : { searchPolicy: policy };
  return gapLine(
    { need: "refs", why },
    { targetName: "policy.ts", searchPath: "/w/proj", ...searchPolicy },
    MESSAGES_ZH,
  );
};

describe("引用探查指令从生效策略派生（指令与实际认的工具一致）", () => {
  it("未带策略 → 回落内置默认名单（只含 stock 检索工具）", () => {
    const line = refsLine(undefined);
    assert.match(line, /grep/u);
    assert.match(line, /glob/u);
    assert.doesNotMatch(line, /zg_search|root 指向/u, "zg_search 须宿主按在位与索引现装配");
    assert.match(line, /path 指向/u, "走 pattern 规则时的起点参数");
    assert.match(line, /policy\.ts/u, "指令仍落到目标文件名");
  });

  it("第三方工具入列、内置名移除后：指令只点名生效名单", () => {
    const line = refsLine(refSearchPolicyOf(["grep", "rg_search"], []));
    assert.match(line, /rg_search/u);
    assert.doesNotMatch(line, /glob|zg_search/u, "被移除的名字不得再要求模型去做");
    assert.match(line, /pattern/u);
  });

  it("严格名单里的工具按 root/query 指令，不再要它传 pattern", () => {
    const line = refsLine(refSearchPolicyOf(["rg_search"], ["rg_search"]));
    assert.match(line, /rg_search`? 的 root 指向/u, "严格规则 → 起点写 root");
    assert.match(line, /query/u);
    assert.doesNotMatch(line, /pattern|include/u, "严格规则不读 pattern/include");
  });

  it("zg_search 入列且判据带索引状态时，按索引已建/未建追加对应引导", () => {
    const indexed = refsLine(refSearchPolicyOf(["grep", "glob", ZG_SEARCH], [ZG_SEARCH], true));
    assert.match(indexed, /zg_search/u, "有 zvec-grep 就提示使用");
    assert.match(indexed, /已有 zg 索引/u);
    const noIndex = refsLine(refSearchPolicyOf(["grep", "glob", ZG_SEARCH], [ZG_SEARCH], false));
    assert.match(noIndex, /zg_search/u, "未建索引仍提示使用 zg_search");
    assert.match(noIndex, /尚无 zg 索引/u);
    assert.match(noIndex, /zg_index/u);
  });

  it("判据未带索引状态时不给 zg_search 追加索引引导", () => {
    const line = refsLine(refSearchPolicyOf([ZG_SEARCH], [ZG_SEARCH]));
    assert.match(line, /zg_search/u);
    assert.doesNotMatch(line, /zg 索引|zg_index/u);
  });

  it("非 zg_search 的严格工具不追加 zg 索引引导", () => {
    const line = refsLine(refSearchPolicyOf(["rg_search"], ["rg_search"], false));
    assert.match(line, /rg_search/u);
    assert.doesNotMatch(line, /zg 索引|zg_index/u);
  });

  it("空名单：说明「没有可用的检索工具」两种可能，而不是静默渲染空项", () => {
    const line = refsLine(refSearchPolicyOf([], []));
    assert.match(line, /检索插件/u, "空名单要点名出路：装并启用检索插件");
    assert.match(line, /不可用/u);
    assert.doesNotMatch(line, /grep|glob|zg_search/u);
  });

  it("narrow 成因同样点名计入的工具名", () => {
    const line = refsLine(refSearchPolicyOf(["rg_search"], []), "narrow");
    assert.match(line, /rg_search/u);
    assert.match(line, /作用域不对/u);
    assert.doesNotMatch(line, /grep|glob|zg_search/u);
  });

  it("narrow + 空名单：点名「当前没有可用的检索工具」", () => {
    const line = refsLine(refSearchPolicyOf([], []), "narrow");
    assert.match(line, /当前可用的检索工具/u);
    assert.doesNotMatch(line, /grep|glob|zg_search/u);
  });
});

describe("undeterminable：历史不可得时不再要求 read（那条判决归官方先读后改策略）", () => {
  it("只剩引用面一项可要求", () => {
    const input = undeterminable(NO_DELIVERY);
    assert.deepEqual(
      input.gaps.map((gap) => gap.need),
      ["refs"],
    );
    assert.deepEqual(input.done, []);
    assert.equal(input.determinate, false);
  });

  it("引用面已发送过 → 无项可要求，调用方据此放行而不是造一条空拒", () => {
    const input = undeterminable({ refsSeq: 1 });
    assert.deepEqual(input.gaps, [], "refs 已发送，read 不归本包 → 无可补项");
    assert.deepEqual(input.done, ["refs"], "已满足项仍要写进消息");
  });
});

describe("免取证后缀：只有文档格式豁免，通用文本容器不豁免", () => {
  it("md/markdown/rst/adoc 命中（大小写不敏感）", () => {
    for (const name of ["README.md", "a.markdown", "b.rst", "c.adoc", "D.MD"]) {
      assert.match(name, SKIP_EXT_RE, `${name} 应免取证`);
    }
  });

  it(".txt 不命中：CMakeLists.txt / requirements.txt 是构建与依赖逻辑", () => {
    for (const name of ["CMakeLists.txt", "requirements.txt", "notes.txt"]) {
      assert.doesNotMatch(name, SKIP_EXT_RE, `${name} 不该按文档豁免`);
    }
  });

  it("test/ 目录不再豁免：测试文件编辑同样过门", () => {
    assert.doesNotMatch("test/guard/facts.test.ts", SKIP_EXT_RE);
  });
});

/** 一次只缺 refs 的拒绝（渲染断言统一入口；提到模块级，避免每轮重建）。 */
const denialOf = (): Parameters<typeof renderDenyMessage>[0] => ({
  gaps: [{ need: "refs", why: "never" }],
  done: ["test"],
  newFile: false,
  ctx: { targetName: "a.ts", searchPath: "/w/proj" },
});

describe("渲染拒绝文案：没有「第 N 次」的头部，只有当前缺什么", () => {
  it("头部与缺项清单都在，且列出已确认项", () => {
    const text = renderDenyMessage(denialOf(), MESSAGES_ZH);
    assert.ok(text.startsWith(MESSAGES_ZH.headFirst), "首发头部");
    assert.match(text, /a\.ts/u);
    assert.ok(text.includes(MESSAGES_ZH.declareTail), "尾巴要模型同步声明");
  });

  it("同一份缺项渲染两次逐字相同——文案描述缺什么，不描述试了几回", () => {
    assert.equal(
      renderDenyMessage(denialOf(), MESSAGES_ZH),
      renderDenyMessage(denialOf(), MESSAGES_ZH),
    );
  });

  it("没有已确认项时不渲染确认行", () => {
    const text = renderDenyMessage({ ...denialOf(), done: [] }, MESSAGES_ZH);
    assert.equal(text.includes("已确认"), false);
    assert.equal(renderDenyMessage(denialOf(), MESSAGES_ZH).includes("已确认"), true);
  });

  it("新建文件走另一支头部（没有既有内容可读，但引用面仍要探）", () => {
    const newFile = { ...denialOf(), newFile: true };
    const text = renderDenyMessage(newFile, MESSAGES_ZH);
    assert.ok(text.startsWith(MESSAGES_ZH.headNewFile));
    assert.notEqual(MESSAGES_ZH.headNewFile, MESSAGES_ZH.headFirst);
  });
});
