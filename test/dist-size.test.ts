// test/dist-size.test.ts —— 产物体积闸门。
//
// 为什么要有：`check` 链里 build 排在 test 之前，所以这道门读到的是**当轮刚产出**的产物，
// 不是上一轮遗留的。它挡的是「某个切面塞进大查表或整段字面量」这类回退——体积不是行为，
// 没有任何行为用例会因为产物变大而失败，所以必须有一道单独的尺子。
//
// 预算怎么定：以当期实测值为基线，按当轮增量的性质加余量——只加判据与文案留百分之几。
// 真需要突破时改这些常量并写明理由；先怀疑是不是某个切面塞进了大查表。
// 预算常量刻意写死在这里而不是从构建报告实时计算：从实现推出来的期望会跟着实现一起漂。

import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const PKG_DIR = path.resolve(import.meta.dirname, "..");

/** 拦截条目产物体积预算：实测 332,363 B，取 342,000 B（约 3% 余量）。
 *  余量按当轮增量的性质定：判据本体与文案的改动只留百分之几，翻倍一定会顶穿。
 *  本轮提到 342,000：增量来自 sentinel_status / sentinel_preview 两个只读工具、dsh-sentinel
 *  运行时技能及其注册接线，属判据本体与文案。 */
const HOST_BUDGET_BYTES = 342_000;
/** 设置条目产物体积预算：实测约 11.1 KB，取 11,600 B（约 2% 余量）。与拦截条目分属两个 bulkhead 条目。
 *  本轮提到 11,600：增量是宿主热重载时部署字段越界告警并回落内置默认的校验包装，属判据本体。 */
const SETTINGS_BUDGET_BYTES = 11_600;
/** 客户端部分产物体积预算：实测约 62.7 KB，取 64,000 B（约 2% 余量）。shared 的 card-ui 与
 *  react 运行时都不计入本产物（前者由宿主一次装载，后者在宿主模块表里）。 */
const CLIENT_BUDGET_BYTES = 64_000;

/** 产物文件名与预算的对照。新增一个运行期入口时这里要同时加一行：闸门只量它列出的文件。 */
const BUDGETS: readonly (readonly [string, number])[] = [
  ["host.js", HOST_BUDGET_BYTES],
  ["settings.js", SETTINGS_BUDGET_BYTES],
  ["client.js", CLIENT_BUDGET_BYTES],
];

describe("产物体积", () => {
  // 用 it.each 而不是手写循环：三条断言形状相同，新增一条预算时不会漏进某个分支。
  it.each(BUDGETS)("%s 不超过 %s 字节预算", (file, budget) => {
    const artifactPath = path.join(PKG_DIR, file);
    // 产物不在与体积超预算是两件事：前者是「没构建/改名/没 prepack」，处置是去构建；
    // 后者才是体积回退。让它在这里分岔，读日志的人不必先猜 ENOENT 是哪一种。
    assert.ok(
      existsSync(artifactPath),
      `${file} 不在盘上：先跑 npm run build（产物由构建生成，不在版本库里）`,
    );
    const bytes = readFileSync(artifactPath).byteLength;
    assert.ok(
      bytes <= budget,
      `${file} 实测 ${bytes.toLocaleString("en-US")} B，超出预算 ${budget.toLocaleString("en-US")} B：` +
        "多半是某个切面塞进了大查表或字面量。确属正常演进就改 test/dist-size.test.ts 里对应的预算常量，并写明理由。",
    );
  });
});
