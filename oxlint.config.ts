import { definePluginConfig } from "@jayyuen66/dsh-plugin-shared/config/oxlint";

export default definePluginConfig({
  // test/ 下这几个同步 API 走 shared 的 syncIoScopes 登记（`node/no-sync` 仍是 error，
  // 只对点名文件里的点名 API 放行）：门禁用例要造真目录树，同步版让夹具一眼看完，
  // 不必让每条用例都变成 async。名单只收实际用到的那几个，没用到的不预先登记。
  syncIoScopes: [
    {
      files: ["test/**"],
      apis: [
        "linkSync",
        "mkdirSync",
        "mkdtempSync",
        "renameSync",
        "rmSync",
        "utimesSync",
        "writeFileSync",
      ],
    },
    {
      files: ["lib/lessons/jsonl-fuse.ts"],
      apis: ["appendFileSync", "chmodSync", "linkSync", "renameSync", "rmSync", "writeFileSync"],
    },
    { files: ["lib/lessons/lesson-jsonl.ts"], apis: ["mkdirSync"] },
    { files: ["lib/lessons/lesson-db.ts"], apis: ["chmodSync", "mkdirSync"] },
  ],
  titlePrefixes: [],
});
