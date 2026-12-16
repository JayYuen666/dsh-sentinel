// lib/guard/shell-face.ts —— 把「会执行命令行的工具」归一成 bash 判据能吃的调用面。

import type { GuardPreset } from "./mode-policy.ts";

/** 归一后的一次调用面：`name` 已是 bash 判据认识的调用点身份。 */
export interface ShellFace {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

/** 实验性持久终端 bundle 的发送工具（`@deepseek-ai/dsh-tool-terminal`）。 */
export const TERMINAL_SEND_TOOL = "terminal_send";

/** 宿主 MCP 客户端的工具名前缀（`packages/mcp/mcp-client` 注册为 `mcp__<server>__<tool>`）。 */
const MCP_TOOL_PREFIX = "mcp__";

/** MCP 工具里可能承载命令行的那几个参数名。`code` 不在此列：CUA 的
 *  `cua_run_code` 跑在 PTC 运行时自己的沙箱里，按命令词法读会误判成无沙箱执行。 */
const MCP_COMMAND_KEYS = ["command", "cmd"] as const;

/** 终端后端所在平台 → bash 判据认识的壳名；两处折面共用，避免一边认 pwsh 一边认 bash。 */
function shellNameOf(platform: NodeJS.Platform): string {
  return platform === "win32" ? "pwsh" : "bash";
}

/** 一次调用面折到平台壳：terminal_send 与 MCP shell 共用这一处，避免两边各认一种壳。 */
function shellFaceWithCommand(
  args: Record<string, unknown> | undefined,
  command: string,
  platform: NodeJS.Platform,
): ShellFace {
  return { name: shellNameOf(platform), args: { ...args, command } };
}

/** 把 command/cmd 的字符串、字符串数组，以及同级的 args 字符串数组拼成一条命令行。 */
function mcpCommandOf(args: Record<string, unknown> | undefined): string | undefined {
  const extra = args?.["args"];
  const extraWords =
    Array.isArray(extra) && extra.every((word): word is string => typeof word === "string")
      ? extra
      : [];
  let result: string | undefined;
  for (const key of MCP_COMMAND_KEYS) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim().length > 0) {
      result = [value, ...extraWords].join(" ");
      break;
    }
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((word): word is string => typeof word === "string")
    ) {
      result = [...value, ...extraWords].join(" ");
      break;
    }
  }
  return result;
}

/**
 * 这次调用是否真的处在宿主文件沙箱之下。
 *
 * 三处为假：
 * - MCP 工具：宿主 `StdioClientTransport` 直接 spawn 子进程，没有 bash 执行器的沙箱。
 * - 显式 `sandbox_permissions` **严格更宽**：审批通过后 bash 工具以 `approvedMode` 执行，
 *   插件此刻读到的常驻档位已经不是它要跑的档位；再按常驻档位算"沙箱盖得住"就是给一次
 *   真实的全权删除让出。
 * - 显式 `sandbox_permissions` **更弱**：宿主把它当 no-op 并返回 **effectiveMode**
 *   （`approveEscalation` 的原话是 "requesting it or a weaker mode needs no approval"），
 *   调用并不按请求档执行，不能拿请求档当常驻档。完全权限下的等值同理——那一档不拦文件效应。
 *
 * 唯一为真的显式形态是**等值且收窄**（`workspace-write` 重复自己）：宿主原样返回
 * effectiveMode、不审批，调用仍在该档的沙箱里。`read-only` 不在 bash 的
 * `ESCALATION_TARGETS` 枚举里，这一格实际发不出来；判据仍按同一规则收着，免得将来枚举放开
 * 时这里先漏。
 *
 * 这几类不只影响 `rmrf` 的让出位：`nestedShellUnconfirmed` 在工作区档的 `allow` 也以
 * "沙箱仍会拦住写入"为前提，同一个布尔值两处共用。
 *
 * @param name 原始工具名。
 * @param args 原始参数（非记录时由调用方折成 `undefined`）。
 * @param mode 当次调用的 effective 档位（`PolicyFacts.mode`）；`unknown` 与收窄档之外的
 *   取值一律判不覆盖，方向保守。
 */
export function sandboxAppliesTo(
  name: string,
  args: Record<string, unknown> | undefined,
  mode: GuardPreset,
): boolean {
  if (name.startsWith(MCP_TOOL_PREFIX) && mcpCommandOf(args) !== undefined) {
    return false;
  }
  const escalation = args?.["sandbox_permissions"];
  if (typeof escalation === "string" && escalation.length > 0) {
    return escalation === mode && (mode === "read-only" || mode === "workspace-write");
  }
  return true;
}

/**
 * 把一次工具调用折成 bash 判据的调用面。
 *
 * @param name 原始工具名。
 * @param args 原始参数（非记录时由调用方折成空记录或 undefined）。
 * @param platform 终端后端所在平台的 `process.platform` 形；测试可注入。
 * @returns `terminal_send` 折成 `bash` / `pwsh` 与 `command`；其余工具原样交回
 *          （`args` 缺省折成空记录，调用方无需再判空）。
 */
export function shellFaceOf(
  name: string,
  args: Record<string, unknown> | undefined,
  platform: NodeJS.Platform = process.platform,
): ShellFace {
  if (name === TERMINAL_SEND_TOOL) {
    const text = args?.["text"];
    return shellFaceWithCommand(args, typeof text === "string" ? text : "", platform);
  }
  if (name.startsWith(MCP_TOOL_PREFIX)) {
    const command = mcpCommandOf(args);
    if (command !== undefined) {
      return shellFaceWithCommand(args, command, platform);
    }
  }
  return { name, args: args ?? {} };
}
