// test/setup-home.ts —— 把 $DSH_HOME 指向本进程独占的临时目录（vitest setupFile）。

import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll } from "vitest";

/** 用例会经 `lessonPaths()` 解析真实落点（`$DSH_HOME/data|cache/sentinel`）：不隔离就会把账本
 *  写进开发机自己的知识库，测试之间也会互相看见对方的历史。目录按测试进程独占，退出即删。 */
const scratch = mkdtempSync(path.join(os.tmpdir(), "sentinel-home-"));
const previous = process.env["DSH_HOME"];
process.env["DSH_HOME"] = scratch;

afterAll(() => {
  if (previous === undefined) {
    delete process.env["DSH_HOME"];
  } else {
    process.env["DSH_HOME"] = previous;
  }
  rmSync(scratch, { recursive: true, force: true });
});
