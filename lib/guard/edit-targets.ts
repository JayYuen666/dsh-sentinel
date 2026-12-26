// lib/guard/edit-targets.ts —— 一次编辑/写调用的目标路径提取（键形规则）。

import { applyPatchTargetsOf, isRecord } from "@jayyuen66/dsh-plugin-shared/tool";
import { isReadLikeToolName } from "./tool-names.ts";

/** 标量目标键。 */
const TARGET_PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "notebook_path",
  "notebookPath",
  "target_path",
  "targetPath",
  // 官方 MCP filesystem server 的 move_file / copy_file 用 source + destination。
  "source",
  "destination",
];

/** 批量目标键：数组形态同样逐个检查。 */
const TARGET_PATH_ARRAY_KEYS = [
  "paths",
  "file_paths",
  "filePaths",
  "notebook_paths",
  "notebookPaths",
  "target_paths",
  "targetPaths",
];

/** 只读动词（`str_replace_editor` 的 `command:"view"` 是合法只读形态）。 */
const READ_ONLY_VERBS = new Set(["view", "read", "cat", "list", "search", "fetch", "get"]);

/**
 * 出现这些字段就说明是写调用，不再信任 `action:"read"` 之类的声明。
 *
 * 名单按**实际会遇到的写形态**列，不按某一个工具的 schema 列：`str_replace_editor` 用
 * `old_str`/`new_str`，官方文件工具用 `old_string`/`new_string`，批量改动用 `edits`，打补丁用
 * `patch`/`diff`。漏一个就等于「带只读声明 + 那个字段」的调用整趟放开——目标清单为空，
 * 下游密钥闸连判都不判。宁可把名字像写载荷的字段判成写：写判多了只是多判一次路径，
 * 判少了是漏拦。
 */
const WRITE_PAYLOAD_KEYS = [
  "content",
  "file_text",
  "fileText",
  "new_text",
  "newText",
  "old_string",
  "new_string",
  "oldString",
  "newString",
  "old_str",
  "new_str",
  "oldStr",
  "newStr",
  "edits",
  "patch",
  "diff",
  "insert_line",
  "insertLine",
  "replacement",
] as const;

/** 键名本身像写载荷（`*_text`/`*_content`/`*_string`）时也算写：新 provider 换了字段名不失效。 */
const WRITE_PAYLOAD_SUFFIX = /(?:^|_)(?:text|content|string|str|patch|diff)$/u;
/** 插入写的行号键（两种拼法都认）。 */
const INSERT_LINE_KEY = /^(?:insert_line|insertLine)$/u;

/** 键名折成 snake_case 后再比：`newContent` 与 `new_content` 是同一个载荷位。 */
const snakeKeyOf = (key: string): string =>
  key
    .replaceAll("-", "_")
    .replaceAll(/(?<head>[a-z0-9])(?<upper>[A-Z])/gu, "$<head>_$<upper>")
    .toLowerCase();

/** 写载荷键清单转成 snake_case：驼峰拼法（`newContent`/`fileText`）也要命中。 */
const WRITE_PAYLOAD_SNAKE_SET: ReadonlySet<string> = new Set(
  WRITE_PAYLOAD_KEYS.map((key) => snakeKeyOf(key)),
);

/**
 * 该键的取值是否携带写载荷。
 *
 * 走到这里时键名已经落在写载荷键清单或 `*_text`/`*_content` 这类后缀里，所以取值形态够用即可：
 * 任何字符串都是写内容（空串是清空文件，仍然算写）；非空数组是批量编辑（`edits: []`
 * 等于没改，不算写）；行号是插入写。
 */
function isWriteValue(key: string, value: unknown): boolean {
  if (typeof value === "string") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (isRecord(value)) {
    return Object.keys(value).length > 0;
  }
  return typeof value === "number" && INSERT_LINE_KEY.test(key);
}

function hasWritePayload(args: Record<string, unknown>): boolean {
  return Object.entries(args).some(([key, value]) => {
    const snake = snakeKeyOf(key);
    return (
      (WRITE_PAYLOAD_SNAKE_SET.has(snake) || WRITE_PAYLOAD_SUFFIX.test(snake)) &&
      isWriteValue(key, value)
    );
  });
}

/**
 * 这次调用是否**纯读取**：没有动作字段（原生 `read` / `read_image`），或所有动作字段都
 * 明确是只读动词（`str_replace_editor view`、MCP 的 `action:"read"`），且不带任何写载荷。
 *
 * 与 {@link readOnlyAction} 的差别只在「没有动作字段」这一格：编辑目标门要求**显式**只读
 * 才跳过写闸，而读取面的密钥闸要把原生 `read` 这种没有动作字段的调用认成读。两者共用
 * 同一份写载荷判据，避免「`read` 带 `content`」在一条路上被当读、另一条路上被当写。
 */
function actionWordsOf(args: Record<string, unknown>): string[] {
  return [args["command"], args["action"], args["mode"]].filter(
    (verb): verb is string => typeof verb === "string",
  );
}

export function isReadOnlyToolCall(args: Record<string, unknown>): boolean {
  return (
    actionWordsOf(args).every((verb) => READ_ONLY_VERBS.has(verb.toLowerCase())) &&
    !hasWritePayload(args)
  );
}

/** 编辑目标门的只读声明：必须**显式**给出只读动词，且不带写载荷。 */
function readOnlyAction(args: Record<string, unknown>): boolean {
  return actionWordsOf(args).length > 0 && isReadOnlyToolCall(args);
}

/** 参数里的全部目标路径（不按动作字段做只读豁免）。 */
function targetPathsOf(args: Record<string, unknown>): string[] {
  const targets: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value !== "string") {
      return;
    }
    const trimmed = value.trim();
    if (trimmed.length > 0 && !targets.includes(trimmed)) {
      targets.push(trimmed);
    }
  };
  /** 数组键里的目标偶尔是对象形态（`{ path: "a" }`）；只认键、不认这种形态会静默丢目标。 */
  const addItem = (item: unknown): void => {
    add(item);
    if (isRecord(item)) {
      for (const key of TARGET_PATH_KEYS) {
        add(item[key]);
      }
    }
  };
  for (const target of applyPatchTargetsOf(args)) {
    add(target.path);
    add(target.moveTo);
  }
  for (const key of TARGET_PATH_KEYS) {
    add(args[key]);
  }
  for (const key of TARGET_PATH_ARRAY_KEYS) {
    const value = args[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        addItem(item);
      }
    } else {
      // zod 的 `string | string[]` 在 MCP 工具里很常见；标量形态同样是一个目标。
      addItem(value);
    }
  }
  return targets;
}

/** 一次工具调用声明的全部目标路径（键形规则，去重后按键位顺序给出）。 */
export function declaredTargets(args: Record<string, unknown> | undefined | null): string[] {
  return args && typeof args === "object" && !readOnlyAction(args) ? targetPathsOf(args) : [];
}

/**
 * 读取类工具的目标路径：`read` / `read_image`、`str_replace_editor view` 与 MCP 读工具。
 *
 * 不复用 `declaredTargets`：后者按「只读动作」豁免，而 `str_replace_editor view` 与
 * MCP 的 `action:"read"` 恰好都带只读动词——豁免之后密钥读取闸拿不到目标。
 * 目标键形仍复用同一份 `targetPathsOf`，不另抄一套数组/对象解析。
 */
export function readToolTargetsOf(
  name: string | undefined,
  args: Record<string, unknown>,
): string[] {
  return isReadLikeToolName(name, args["command"]) ? targetPathsOf(args) : [];
}

/**
 * 调用是否携带写载荷。读取面的密钥闸用它把「名叫 read、实际带 content」的调用排除在
 * 只读豁免之外——这类调用仍要走写类密钥闸，不能被读取面的 `secretRead` 处置放行。
 */
export function carriesWritePayload(args: Record<string, unknown>): boolean {
  return hasWritePayload(args);
}
