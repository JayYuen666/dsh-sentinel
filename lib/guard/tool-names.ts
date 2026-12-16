// lib/guard/tool-names.ts —— 编辑/读取工具名的唯一判据。

const MCP_PREFIX = "mcp__";

/** 编辑类 MCP 工具的最后一段（宿主内置 fs 与常见 filesystem server 的拼法）。 */
const MCP_EDIT_SUFFIXES: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "create_file",
  "replace_in_file",
  "patch_file",
  "apply_patch",
  "str_replace",
  "write_text_file",
  // 常见 filesystem / patch server 的其它写形态：都带一个可识别的目标路径，
  // 按名字末段收进来才能进密钥闸与事实门；不认识的末段仍不猜。
  "append_file",
  "replace_text",
  "insert_text",
  "delete_text_range",
  "apply_diff",
  "move_file",
  "copy_file",
  "delete_file",
  "remove_file",
  "rename_file",
  "create_directory",
  "overwrite_file",
]);

/** MCP 里会**创建**目标的写工具末段；`write_file` 既可能覆盖也可能新建，按最保守的“可创建”算。 */
export const MCP_CREATABLE_SUFFIXES: ReadonlySet<string> = new Set([
  "write_file",
  "create_file",
  "write_text_file",
  "overwrite_file",
  "create_directory",
]);

/** 读取类 MCP 工具的最后一段。 */
const MCP_READ_SUFFIXES: ReadonlySet<string> = new Set([
  "read_file",
  "read_text_file",
  "get_file_contents",
  "view_file",
  "read_multiple_files",
]);

function mcpSuffixOf(name: string): string | undefined {
  let result: string | undefined;
  if (name.startsWith(MCP_PREFIX)) {
    result = name.slice(name.lastIndexOf("__") + 2).toLowerCase();
  }
  return result;
}

/** 这次写调用能否创建一个原本不存在的目标（MCP 末段判据与写闸共用同一份名单）。 */
export function isMcpCreatableToolName(name: string | undefined): boolean {
  const suffix = mcpSuffixOf(name ?? "");
  return suffix !== undefined && MCP_CREATABLE_SUFFIXES.has(suffix);
}

/** 写类工具：内置四个 + MCP 的常见文件写工具。 */
export function isEditToolName(name: string | undefined): boolean {
  if (name === undefined) {
    return false;
  }
  if (
    name === "edit" ||
    name === "write" ||
    name === "str_replace_editor" ||
    name === "apply_patch"
  ) {
    return true;
  }
  const suffix = mcpSuffixOf(name);
  return suffix !== undefined && MCP_EDIT_SUFFIXES.has(suffix);
}

/** 补丁类工具：内置 `apply_patch` 与 MCP 同名工具走同一条逐目标解析。 */
export function isApplyPatchToolName(name: string | undefined): boolean {
  return name === "apply_patch" || mcpSuffixOf(name ?? "") === "apply_patch";
}

/**
 * 读类工具（含只读二进制的 `read_image`：密钥读取闸的覆盖面）：内置 `read` / `read_image`、
 * `str_replace_editor` 的 view（由调用点带上 command）与 MCP 读工具。
 *
 * 覆盖面按「读得到凭据」算：`read_image` 也要算进来，漏掉它就给「读图片里的凭据」
 * 留了一条绕过密钥读取闸的路。
 */
export function isReadLikeToolName(name: string | undefined, command?: unknown): boolean {
  if (name === "read" || name === "read_image") {
    return true;
  }
  if (
    name === "str_replace_editor" &&
    typeof command === "string" &&
    command.toLowerCase() === "view"
  ) {
    return true;
  }
  const suffix = mcpSuffixOf(name ?? "");
  return suffix !== undefined && MCP_READ_SUFFIXES.has(suffix);
}
