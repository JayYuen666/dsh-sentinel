// test/docs-assets.test.ts —— 详情页与本地静态图的契约门禁。
//
// 为什么要有：详情页里的图是**随包发布**的，图坏掉不会让任何功能用例失败，也不会让宿主装载失败，
// 只会在插件页上出现一张空图或一条跑题的替代文字。所以这里把两件事分开锁定：
// ① 每份详情页按顺序引用哪几张图、替代文字够不够长；② 每张 SVG 的海报壳与可访问名是否成形。
// 每项检查都配一条变异负例：只报自己那条错误，证明判据真的能拒绝对应的坏输入。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const PKG_DIR = path.resolve(import.meta.dirname, "..");

/** 详情页 → 语言资源 → 图序（期望值独立写死：从被检文件里读出来的「期望」等于没检）。 */
const DETAILS = [
  {
    file: "docs/DETAIL.md",
    locale: "locale/en.json",
    images: [
      "images/capability-map.svg",
      "images/settings-pages.svg",
      "images/guard-flow.svg",
      "images/gate-flow.svg",
      "images/rescue-flow.svg",
      "images/lessons-flow.svg",
      "images/keys-flow.svg",
      "images/namespace-flow.svg",
      "images/retire-flow.svg",
    ],
  },
  {
    file: "docs/DETAIL.zh.md",
    locale: "locale/zh.json",
    images: [
      "images/capability-map.zh.svg",
      "images/settings-pages.zh.svg",
      "images/guard-flow.zh.svg",
      "images/gate-flow.zh.svg",
      "images/rescue-flow.zh.svg",
      "images/lessons-flow.zh.svg",
      "images/keys-flow.zh.svg",
      "images/namespace-flow.zh.svg",
      "images/retire-flow.zh.svg",
    ],
  },
] as const;

/** 海报尺寸按版式各不相同，逐张写死宽高（期望值独立于被检文件）。 */
const SVG_FILES = [
  ["docs/images/capability-map.svg", 1180, 720],
  ["docs/images/capability-map.zh.svg", 1180, 720],
  ["docs/images/gate-flow.svg", 1200, 2304],
  ["docs/images/gate-flow.zh.svg", 1248, 1560],
  ["docs/images/guard-flow.svg", 1440, 1080],
  ["docs/images/guard-flow.zh.svg", 1280, 1024],
  ["docs/images/keys-flow.svg", 1200, 2400],
  ["docs/images/keys-flow.zh.svg", 1240, 2400],
  ["docs/images/lessons-flow.svg", 1280, 1280],
  ["docs/images/lessons-flow.zh.svg", 1440, 1200],
  ["docs/images/namespace-flow.svg", 1280, 1776],
  ["docs/images/namespace-flow.zh.svg", 1280, 1320],
  ["docs/images/rescue-flow.svg", 1280, 864],
  ["docs/images/rescue-flow.zh.svg", 1320, 1024],
  ["docs/images/retire-flow.svg", 1280, 1536],
  ["docs/images/retire-flow.zh.svg", 1280, 1104],
  ["docs/images/settings-pages.svg", 1180, 620],
  ["docs/images/settings-pages.zh.svg", 1180, 620],
] as const;

const SVG_NAMESPACE_PATTERN = /\bxmlns=(?<quote>["'])http:\/\/www\.w3\.org\/2000\/svg\k<quote>/u;
const FORBIDDEN_TOKENS = ["<script", "<foreignObject", "animate", "@import"] as const;
const EVENT_ATTRIBUTES = "event attributes";
const EXTERNAL_REFERENCE = "external reference";
const MISSING_XMLNS = "missing xmlns";
const DUPLICATE_ID = "duplicate id";
const MIN_ALT_CHARS = 20;
/** 海报壳上的可访问名引用：变异负例逐条只改这一位。 */
const ARIA_LABELLEDBY = ' aria-labelledby="title desc"';

const IMAGE_PATTERN = /!\[[^\]]*\]\((?<target>[^)\s]+)/gu;
const ALT_PATTERN = /!\[(?<alt>[^\]]*)\]\([^)]*\)/gu;
const ID_REF_PATTERN = /(?:href|src)\s*=\s*["']#(?<hash>[^"']+)["']|url\(#(?<url>[^)]+)\)/gu;
const DEFINED_ID_PATTERN = /\bid=(?<quote>["'])(?<id>[^"']+)\k<quote>/gu;
const EXTERNAL_REFERENCE_PATTERN = /(?:href|src)\s*=\s*["'](?:https?:)?\/\//u;
const EVENT_ATTRIBUTE_PATTERN = /\son[a-z]+\s*=/u;
const SVG_ROOT_PATTERN = /^<svg\b[^>]*>/mu;
const TITLE_PATTERN = /<title[^>]*>[^<]+<\/title>/u;
const DESC_PATTERN = /<desc[^>]*>[^<]+<\/desc>/u;
const TITLE_ID_PATTERN = /<title\b[^>]*\sid=(?<quote>["'])(?<id>[^"']+)\k<quote>/gu;
const DESC_ID_PATTERN = /<desc\b[^>]*\sid=(?<quote>["'])(?<id>[^"']+)\k<quote>/gu;

interface Mutation {
  readonly name: string;
  readonly change: (source: string) => string;
  readonly expected: string;
}

/** 只收集不抛：变异负例要判「恰好只报这一条」，抛出去就看不见其余判据的结果了。 */
function pushIf(problems: string[], condition: boolean, message: string): void {
  if (condition) {
    problems.push(message);
  }
}

function attr(tag: string, name: string): string {
  return (
    new RegExp(`\\b${name}=(?<quote>["'])(?<value>[^"']*)\\k<quote>`, "u").exec(tag)?.groups?.[
      "value"
    ] ?? ""
  );
}

/** 取捕获组里的非空值：`matchAll` 的 `groups` 在类型面是可选的，拼成一串要在这里结束一次。 */
function groupsOf(pattern: RegExp, source: string, key: string): string[] {
  const values: string[] = [];
  for (const match of source.matchAll(pattern)) {
    const value = match.groups?.[key] ?? "";
    if (value !== "") {
      values.push(value);
    }
  }
  return values;
}

function imageTargets(text: string): string[] {
  return groupsOf(IMAGE_PATTERN, text, "target");
}

function definedIds(source: string): Set<string> {
  return new Set(groupsOf(DEFINED_ID_PATTERN, source, "id"));
}

function idRefs(source: string): string[] {
  const refs: string[] = [];
  for (const match of source.matchAll(ID_REF_PATTERN)) {
    const value = match.groups?.["hash"] ?? match.groups?.["url"] ?? "";
    if (value !== "") {
      refs.push(value);
    }
  }
  return refs;
}

/** SVG 海报壳：命名空间、按版式的尺寸、viewBox、role、可访问名与被引用的 title/desc。 */
function shellProblems(source: string, width: number, height: number): string[] {
  if (SVG_ROOT_PATTERN.exec(source)?.[0] === undefined) {
    return ["not an svg"];
  }
  const problems: string[] = [];
  const rootTag = SVG_ROOT_PATTERN.exec(source)?.[0] ?? "";
  pushIf(problems, !SVG_NAMESPACE_PATTERN.test(rootTag), MISSING_XMLNS);
  pushIf(
    problems,
    attr(rootTag, "width") !== String(width) || attr(rootTag, "height") !== String(height),
    `size must be ${String(width)}x${String(height)}`,
  );
  pushIf(
    problems,
    attr(rootTag, "viewBox") !== `0 0 ${String(width)} ${String(height)}`,
    "missing viewBox",
  );
  pushIf(problems, attr(rootTag, "role") !== "img", "missing role");

  const labelledBy = attr(rootTag, "aria-labelledby").split(/\s+/u).filter(Boolean);
  const describedBy = attr(rootTag, "aria-describedby").split(/\s+/u).filter(Boolean);
  const defined = definedIds(source);
  pushIf(problems, labelledBy.length === 0, "missing aria-labelledby");
  for (const id of [...labelledBy, ...describedBy]) {
    pushIf(problems, !defined.has(id), `unresolved aria id #${id}`);
  }

  if (labelledBy.length > 0) {
    const titleIds = new Set(groupsOf(TITLE_ID_PATTERN, source, "id"));
    const descIds = new Set(groupsOf(DESC_ID_PATTERN, source, "id"));
    const accessible = [...labelledBy, ...describedBy];
    pushIf(
      problems,
      titleIds.size === 0 || !accessible.some((id) => titleIds.has(id)),
      "title must be referenced by aria",
    );
    pushIf(
      problems,
      descIds.size === 0 || !accessible.some((id) => descIds.has(id)),
      "desc must be referenced by aria",
    );
  }
  pushIf(problems, !TITLE_PATTERN.test(source), "empty title");
  pushIf(problems, !DESC_PATTERN.test(source), "empty desc");

  const ids = groupsOf(DEFINED_ID_PATTERN, source, "id");
  pushIf(problems, ids.length !== new Set(ids).size, DUPLICATE_ID);

  const lower = source.toLowerCase();
  for (const token of FORBIDDEN_TOKENS) {
    pushIf(problems, lower.includes(token.toLowerCase()), `forbidden ${token}`);
  }
  return problems;
}

/** 海报壳之外：事件属性、内部引用可解析、无外链。 */
function svgSourceProblems(source: string, width: number, height: number): string[] {
  const problems = shellProblems(source, width, height);
  pushIf(problems, EVENT_ATTRIBUTE_PATTERN.test(source), EVENT_ATTRIBUTES);
  const defined = definedIds(source);
  for (const ref of idRefs(source)) {
    pushIf(problems, !defined.has(ref), `unresolved #${ref}`);
  }
  pushIf(problems, EXTERNAL_REFERENCE_PATTERN.test(source), EXTERNAL_REFERENCE);
  return problems;
}

async function svgProblems(rel: string, width: number, height: number): Promise<string[]> {
  return svgSourceProblems(await readFile(path.join(PKG_DIR, rel), "utf8"), width, height);
}

/** 详情页逐张比对：数量、目标、替代文字长度三件一起判（少一张会让后一张挪位，所以先判数量）。 */
async function detailProblems(entry: (typeof DETAILS)[number]): Promise<string[]> {
  const text = await readFile(path.join(PKG_DIR, entry.file), "utf8");
  const refs = imageTargets(text);
  const altTexts = groupsOf(ALT_PATTERN, text, "alt");
  const problems: string[] = [];
  if (refs.length !== entry.images.length) {
    problems.push(`detail must contain exactly ${String(entry.images.length)} images`);
    return problems;
  }
  for (const [index, image] of entry.images.entries()) {
    if (refs[index] !== image) {
      problems.push(`image ${String(index + 1)} target must be ${image}`);
    }
    if ((altTexts[index] ?? "").trim().length < MIN_ALT_CHARS) {
      problems.push(`image ${String(index + 1)} alt too short`);
    }
  }
  return problems;
}

/** 变异负例的底板：一张各判据都过得去的最小海报（尺寸取 720 那一档）。 */
const SAFE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1180" height="720" viewBox="0 0 1180 720" role="img" aria-labelledby="title desc">' +
  '<title id="title">safe poster</title><desc id="desc">a safe diagram</desc>' +
  '<defs><linearGradient id="paint"></linearGradient></defs>' +
  '<style>.a { fill: url(#paint); }</style><rect fill="url(#paint)"/><use href="#paint"/></svg>';

describe("detail pages reference the local images", () => {
  it("每份详情页按序引用那几张图，替代文字够长", async () => {
    const results = await Promise.all(DETAILS.map((entry) => detailProblems(entry)));
    for (const [index, result] of results.entries()) {
      assert.deepEqual(result, [], `详情页 ${DETAILS[index]?.file ?? ""} 的图面不合格`);
    }
  });

  it("locale meta.detail 指向那份固定的详情页", async () => {
    const raws = await Promise.all(
      DETAILS.map((entry) => readFile(path.join(PKG_DIR, entry.locale), "utf8")),
    );
    for (const [index, raw] of raws.entries()) {
      const entry = DETAILS[index];
      assert.ok(entry !== undefined, `DETAILS[${index}] 必须存在`);
      const parsed: unknown = JSON.parse(raw);
      assert.ok(typeof parsed === "object" && parsed !== null, `${entry.locale} 必须是对象`);
      const meta: unknown = Reflect.get(parsed, "meta");
      assert.ok(typeof meta === "object" && meta !== null, `${entry.locale} 缺 meta 段`);
      assert.equal(Reflect.get(meta, "detail"), entry.file);
    }
  });
});

describe("svg poster contract", () => {
  it.each(SVG_FILES)("clean poster: %s", async (file, width, height) => {
    assert.deepEqual(await svgProblems(file, width, height), [], `${file} 的海报壳不合格`);
  });

  const mutations: readonly Mutation[] = [
    {
      name: "非 SVG 文档",
      change: (source: string) => source.replace("<svg ", "<div "),
      expected: "not an svg",
    },
    {
      name: "外链图片",
      change: (source: string) =>
        source.replace('href="#paint"', 'href="https://example.com/i.svg"'),
      expected: EXTERNAL_REFERENCE,
    },
    {
      name: "内部引用指向不存在的符号",
      change: (source: string) => source.replace('href="#paint"', 'href="#missing-symbol"'),
      expected: "unresolved #missing-symbol",
    },
    {
      name: "缺可访问名",
      change: (source: string) => source.replace(ARIA_LABELLEDBY, ""),
      expected: "missing aria-labelledby",
    },
    {
      name: "可访问名指向未定义的 id",
      change: (source: string) =>
        source.replace(ARIA_LABELLEDBY, ' aria-labelledby="title desc missing-title"'),
      expected: "unresolved aria id #missing-title",
    },
    {
      name: "title 没被可访问名引用",
      change: (source: string) => source.replace(ARIA_LABELLEDBY, ' aria-labelledby="desc"'),
      expected: "title must be referenced by aria",
    },
    {
      name: "desc 没被可访问名引用",
      change: (source: string) => source.replace(ARIA_LABELLEDBY, ' aria-labelledby="title"'),
      expected: "desc must be referenced by aria",
    },
    {
      name: "空 title",
      change: (source: string) => source.replace("safe poster", ""),
      expected: "empty title",
    },
    {
      name: "空 desc",
      change: (source: string) => source.replace("a safe diagram", ""),
      expected: "empty desc",
    },
    {
      name: "脚本",
      change: (source: string) => source.replace("</svg>", "<script>void 0;</script></svg>"),
      expected: "forbidden <script",
    },
    {
      name: "事件属性",
      change: (source: string) => source.replace("<rect ", '<rect onclick="void 0" '),
      expected: EVENT_ATTRIBUTES,
    },
    {
      name: "foreignObject",
      change: (source: string) => source.replace("</svg>", "<foreignObject></foreignObject></svg>"),
      expected: "forbidden <foreignObject",
    },
    {
      name: "动画元素",
      change: (source: string) => source.replace("</svg>", "<animate/></svg>"),
      expected: "forbidden animate",
    },
    {
      name: "CSS 导入",
      change: (source: string) => source.replace("</svg>", '<style>@import "x";</style></svg>'),
      expected: "forbidden @import",
    },
    {
      name: "缺命名空间",
      change: (source: string) => source.replace(' xmlns="http://www.w3.org/2000/svg"', ""),
      expected: MISSING_XMLNS,
    },
    {
      name: "尺寸不合版式",
      change: (source: string) => source.replace('height="720"', 'height="721"'),
      expected: "size must be 1180x720",
    },
    {
      name: "缺 viewBox",
      change: (source: string) => source.replace(' viewBox="0 0 1180 720"', ""),
      expected: "missing viewBox",
    },
    {
      name: "缺 role",
      change: (source: string) => source.replace(' role="img"', ""),
      expected: "missing role",
    },
    {
      name: "id 重复",
      change: (source: string) => source.replace("</svg>", '<g id="paint"></g></svg>'),
      expected: DUPLICATE_ID,
    },
  ];

  it("每条判据都能拒掉自己那条变异", () => {
    for (const mutation of mutations) {
      const mutated = mutation.change(SAFE_SVG);
      assert.notEqual(mutated, SAFE_SVG, `${mutation.name}：变异没有落下`);
      assert.deepEqual(svgSourceProblems(mutated, 1180, 720), [mutation.expected], mutation.name);
    }
  });
});
