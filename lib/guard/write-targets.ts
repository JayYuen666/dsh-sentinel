// lib/guard/write-targets.ts —— 写调用的目标清单、风险事实与档位。

import { applyPatchTargetsOf } from "@jayyuen66/dsh-plugin-shared/tool";
import { DEFAULT_BIG_EDIT_CHARS, DEFAULT_SMALL_EDIT_CHARS } from "../core/defaults.ts";
import { editTargetPath } from "./danger-rules.ts";
import { declaredTargets } from "./edit-targets.ts";
import { isApplyPatchToolName, isEditToolName, isMcpCreatableToolName } from "./tool-names.ts";

/** 触及导出名单/签名的关键字：改动文本含这些词 → 影响范围大概率超出文件自身，升档。 */
const SIG_KEYWORD_RE =
  /\b(?:export|default|declare|pub|fn|func|def|class|interface|type|enum|struct|trait|impl|public|protected)\b/u;

/** 高风险路径：manifest / lockfile / 构建配置 / CI / cordis 装配——改一个字符也能全局波及。 */
const RISKY_PATH_RE =
  /(?:^|[/\\])(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json|bun\.lockb?|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|pyproject\.toml|poetry\.lock|uv\.lock|requirements\.txt|setup\.py|tsconfig[^/]*\.json|vite\.config\.[cm]?[jt]s|webpack\.config\.[cm]?js|cordis\.(?:ya?ml|json)|Makefile|Dockerfile|docker-compose\.ya?ml|\.env(?:\.[\w-]+)*|schema\.sql|\.github[/\\]workflows[/\\][^/\\]+\.ya?ml|\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines\.yml|Jenkinsfile)$/iu;

/** 取证档位：按写入风险分档。阈值是**判据本体**，不进设置接口（见 {@link tierOf}）。 */
export type FactTier = "low" | "mid" | "high";

export interface RiskFacts {
  /** 本次调用能否创建文件（write / str_replace_editor create / apply_patch Add）。 */
  creatable: boolean;
  /** 高风险路径（manifest/lockfile/CI/装配）。 */
  riskyPath: boolean;
  /** 改动文本是否触及导出名单/签名关键字。 */
  sigChanged: boolean;
  /** 写入字符数；**取不到**（write 整文件覆盖、str_replace_editor edits 数组、apply_patch）。 */
  contentChars: number | undefined;
}

/**
 * 定档。缺信息一律**升档**：宁可多要一次探查，不可少要。
 *   high：新建 / 大段重写 / 触及导出签名 / 高风险路径（manifest·lockfile·装配）
 *   low ：小改且不触及签名且非高风险路径（只要 read）
 *   mid ：其余（read + 项目级引用探查）
 *
 *  两档下沿是**固定常量**（200 / 2000 字符），不读设置：这两个数定义的是"什么算小改"
 *  这条判据本身，用户改它等于改取证强度——那不是设置卡该提供的能力。
 */
export function tierOf(facts: RiskFacts): FactTier {
  if (facts.creatable) {
    return "high";
  }
  if (facts.sigChanged) {
    return "high";
  }
  if (facts.contentChars === undefined) {
    return "high";
  }
  if (facts.contentChars > DEFAULT_BIG_EDIT_CHARS) {
    return "high";
  }
  if (facts.riskyPath) {
    return "high";
  }
  if (facts.contentChars <= DEFAULT_SMALL_EDIT_CHARS) {
    return "low";
  }
  return "mid";
}

/**
 * 从一次写调用提取风险事实。缺信息一律留 undefined → tierOf 保守升档。
 * `creatableOverride` 是给调用方显式覆盖用的可选口；本模块的 `writeTargetsOf` 不传它，
 * `apply_patch` 的 creatable 由补丁操作种类直接给出。
 */
export function riskFactsOf(
  name: string,
  args: Record<string, unknown>,
  target: string,
  creatableOverride?: boolean,
): RiskFacts {
  let contentChars: number | undefined;
  let sigChanged = false;
  if (name === "edit") {
    const oldS = typeof args["old_string"] === "string" ? args["old_string"] : undefined;
    const newS = typeof args["new_string"] === "string" ? args["new_string"] : undefined;
    if (oldS !== undefined && newS !== undefined) {
      contentChars = oldS.length + newS.length;
    }
    sigChanged = SIG_KEYWORD_RE.test(newS ?? "") || SIG_KEYWORD_RE.test(oldS ?? "");
  }
  return {
    creatable:
      creatableOverride ??
      (name === "write" ||
        (name === "str_replace_editor" && args["command"] === "create") ||
        isMcpCreatableToolName(name)),
    riskyPath: RISKY_PATH_RE.test(target),
    sigChanged,
    contentChars,
  };
}

/** `apply_patch` 的逐目标检查上限：一条补丁跨上百个文件时，事实门逐目标取证的成本会把
 *  同步 guard 拖成一条长尾；超过上限按无法完整核对处理，交回用户改用 edit/write。 */
export const APPLY_PATCH_TARGET_LIMIT = 128;

/** 一次写调用要过事实门的目标；`creatable` 按补丁操作而非常量给。 */
export interface WriteTarget {
  readonly path: string;
  readonly creatable: boolean;
}

export interface WriteTargetScan {
  readonly targets: readonly WriteTarget[];
  readonly overflow: boolean;
}

/** 同一路径在补丁里出现多次时按最保守的一侧统一处理：只要有一次是新增，这条路径就可能尚不存在。 */
export function dedupeWriteTargets(targets: readonly WriteTarget[]): readonly WriteTarget[] {
  const byPath = new Map<string, boolean>();
  for (const target of targets) {
    if (target.path.length > 0) {
      const previous = byPath.get(target.path);
      byPath.set(target.path, previous === true || target.creatable);
    }
  }
  return Array.from(byPath, ([filePath, creatable]) => ({ path: filePath, creatable }));
}

/**
 * 一次写调用的目标清单。普通编辑器仍走 `editTargetPath`；`apply_patch` 走补丁操作，
 * 并把 move 的源路径与目的路径都算进来——源路径被删除，目的路径被创建，两个文件效应
 * 都要过凭据面与事实门。补丁解析失败时交回空表，调用方按工具名 fail-closed。
 */
export function writeTargetsOf(name: string, args: Record<string, unknown>): WriteTargetScan {
  if (isApplyPatchToolName(name)) {
    const raw: WriteTarget[] = [];
    for (const operation of applyPatchTargetsOf(args)) {
      raw.push({ path: operation.path, creatable: operation.kind === "add" });
      if (operation.kind === "update" && operation.moveTo !== undefined) {
        raw.push({ path: operation.moveTo, creatable: true });
      }
    }
    const targets = dedupeWriteTargets(raw);
    return {
      targets,
      // 判定的是"要核对几个文件"，不是补丁写了几条操作：同一路径的重复操作与 move 的
      // 源/目的两行都不增加核对面，按未去重的条数判会让目标数很少的补丁误进不透明分支。
      overflow: targets.length > APPLY_PATCH_TARGET_LIMIT,
    };
  }
  const target = editTargetPath(name, args);
  if (target === null && isEditToolName(name) && name.startsWith("mcp__")) {
    // move_file / copy_file 等 MCP 写工具用 source + destination 声明两个目标，
    // 单个 `editTargetPath` 拾不到；交给按目标键解析的 `declaredTargets` 并逐目标核。
    const declared = dedupeWriteTargets(
      declaredTargets(args).map((filePath) => ({
        path: filePath,
        creatable: riskFactsOf(name, args, filePath).creatable,
      })),
    );
    return { targets: declared, overflow: false };
  }
  return {
    targets:
      target === null
        ? []
        : [{ path: target, creatable: riskFactsOf(name, args, target).creatable }],
    overflow: false,
  };
}
