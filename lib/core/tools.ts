// lib/core/tools.ts —— 模型可见的两件只读工具：状态快照与无副作用预判。
//
// 两者都只读：status 读四段计数与设置开关；preview 复用守卫/需确认档的判定链，
// 但不记统计、不上报、不写记录、不执行被预判的工具。

import type { ToolDefinition, ToolExecution } from "@deepseek-ai/dsh-tools";
import { isRecord } from "@jayyuen66/dsh-plugin-shared/tool";

import type { ManualGateState } from "../gate/types.ts";
import type { GuardPreview } from "./wiring.ts";
import { SENTINEL_SEGMENTS } from "./state.ts";
import type { SentinelSegment, SentinelState } from "./state.ts";
import type { SentinelSettings } from "../settings-schema.ts";

export const SENTINEL_STATUS_TOOL = "sentinel_status";
export const SENTINEL_PREVIEW_TOOL = "sentinel_preview";

/** 状态工具交回的稳定形状。 */
export interface SentinelStatusValue {
  version: string;
  segments: { name: SentinelSegment; state: "active" | "disabled" | "yielded" }[];
  settings: {
    guardEnabled: boolean;
    gateEnabled: boolean;
    rescueEnabled: boolean;
    lessonsEnabled: boolean;
  };
  counters: {
    guard: { denied: number; byRule: { rule: string; count: number }[] };
    gate: { runs: number; fails: number; lastManual: ManualGateState | null };
    rescue: { resumptions: number; maxTokensContinues: number; reasks: number };
    lessons: { armed: number; injected: number };
    results: { total: number; succeeded: number; failed: number };
    yielded: string[];
  };
}

/** 预判工具交回的稳定形状。 */
export interface SentinelPreviewValue {
  tool: string;
  verdict: "allow" | "ask" | "deny";
  reason?: string;
}

function statusSchema(): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["version", "segments", "settings", "counters"],
    properties: {
      version: { type: "string" },
      segments: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "state"],
          properties: {
            name: { type: "string" },
            state: { type: "string", enum: ["active", "disabled", "yielded"] },
          },
        },
      },
      settings: {
        type: "object",
        additionalProperties: false,
        required: ["guardEnabled", "gateEnabled", "rescueEnabled", "lessonsEnabled"],
        properties: {
          guardEnabled: { type: "boolean" },
          gateEnabled: { type: "boolean" },
          rescueEnabled: { type: "boolean" },
          lessonsEnabled: { type: "boolean" },
        },
      },
      counters: {
        type: "object",
        additionalProperties: false,
        required: ["guard", "gate", "rescue", "lessons", "results", "yielded"],
        properties: {
          guard: {
            type: "object",
            additionalProperties: false,
            required: ["denied", "byRule"],
            properties: {
              denied: { type: "integer" },
              byRule: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["rule", "count"],
                  properties: {
                    rule: { type: "string" },
                    count: { type: "integer" },
                  },
                },
              },
            },
          },
          gate: {
            type: "object",
            additionalProperties: false,
            required: ["runs", "fails", "lastManual"],
            properties: {
              runs: { type: "integer" },
              fails: { type: "integer" },
              lastManual: {
                oneOf: [
                  { type: "null" },
                  {
                    type: "object",
                    additionalProperties: false,
                    required: ["runId", "state"],
                    properties: {
                      runId: { type: "string" },
                      state: { type: "string", enum: ["running", "passed", "failed"] },
                      command: { type: "string" },
                      problem: { type: "string", enum: ["code-failure", "not-run"] },
                    },
                  },
                ],
              },
            },
          },
          rescue: {
            type: "object",
            additionalProperties: false,
            required: ["resumptions", "maxTokensContinues", "reasks"],
            properties: {
              resumptions: { type: "integer" },
              maxTokensContinues: { type: "integer" },
              reasks: { type: "integer" },
            },
          },
          lessons: {
            type: "object",
            additionalProperties: false,
            required: ["armed", "injected"],
            properties: {
              armed: { type: "integer" },
              injected: { type: "integer" },
            },
          },
          results: {
            type: "object",
            additionalProperties: false,
            required: ["total", "succeeded", "failed"],
            properties: {
              total: { type: "integer" },
              succeeded: { type: "integer" },
              failed: { type: "integer" },
            },
          },
          yielded: { type: "array", items: { type: "string" } },
        },
      },
    },
  };
}

function previewSchema(): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["tool", "verdict"],
    properties: {
      tool: { type: "string" },
      verdict: { type: "string", enum: ["allow", "ask", "deny"] },
      reason: { type: "string" },
    },
  };
}

function outputOf(schema: Record<string, unknown>): ToolDefinition["output"] {
  return {
    // 校验器按受支持的 JSON Schema 子集检查；这里的 schema 只含该子集字段。
    schema,
    render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
  };
}

/** 设置开关与让出结果折成四段状态。 */
function segmentsOf(
  settings: Pick<
    SentinelSettings,
    "guardEnabled" | "gateEnabled" | "rescueEnabled" | "lessonsEnabled"
  >,
  yielded: readonly string[],
): SentinelStatusValue["segments"] {
  const enabledOf: Record<SentinelSegment, boolean> = {
    guard: settings.guardEnabled,
    gate: settings.gateEnabled,
    rescue: settings.rescueEnabled,
    lessons: settings.lessonsEnabled,
  };
  return SENTINEL_SEGMENTS.map((name) => {
    if (yielded.includes(name)) {
      return { name, state: "yielded" };
    }
    return { name, state: enabledOf[name] ? "active" : "disabled" };
  });
}

/** 只读状态快照。 */
export function sentinelStatusTool(options: {
  version: string;
  state: () => SentinelState;
  settings: () => SentinelSettings;
}): ToolDefinition {
  return {
    name: SENTINEL_STATUS_TOOL,
    // 只在宿主进程内读本地计数与设置：声明为 independent，避免 exec-host-policy 把它改写成
    // 指向非本地执行主机的主机目标条目后在政策前被拒。
    host: "independent",
    description:
      "读取 dsh-sentinel 当前四段（guard/gate/rescue/lessons）启用、让出与计数状态，以及宿主 tools/result 交回的最终工具结果成功/失败总数；只读，不改设置与记录。",
    parameters: { type: "object", additionalProperties: false, properties: {} },
    output: outputOf(statusSchema()),
    execute: () => {
      const state = options.state();
      const settings = options.settings();
      const value: SentinelStatusValue = {
        version: options.version,
        segments: segmentsOf(settings, state.yielded),
        settings: {
          guardEnabled: settings.guardEnabled,
          gateEnabled: settings.gateEnabled,
          rescueEnabled: settings.rescueEnabled,
          lessonsEnabled: settings.lessonsEnabled,
        },
        counters: {
          guard: {
            denied: state.guard.denied,
            byRule: Object.entries(state.guard.byRule).map(([rule, count]) => ({ rule, count })),
          },
          gate: { ...state.gate },
          rescue: { ...state.rescue },
          lessons: { ...state.lessons },
          results: { ...state.results },
          yielded: [...state.yielded],
        },
      };
      return Promise.resolve(value);
    },
  };
}

/** 预判一次假设的工具调用：判定链与真实 guard 同源，但不执行、不记账。 */
export function sentinelPreviewTool(options: {
  preview: (
    exec: ToolExecution,
    tool: string,
    args: Record<string, unknown>,
  ) => Promise<GuardPreview>;
}): ToolDefinition {
  return {
    name: SENTINEL_PREVIEW_TOOL,
    // 判定链只读本进程状态，不碰执行主机：声明为 independent，理由同 sentinel_status。
    host: "independent",
    description:
      "按 dsh-sentinel 当前的 guard 与审批规则预判一次假设的工具调用会得到 allow、ask 还是 deny，并给出拒绝或审批理由。只覆盖本插件的判定，不代表宿主设置档位或其它插件的结果；不执行目标工具，不写统计与记录。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["tool"],
      properties: {
        tool: {
          type: "string",
          description: "要预判的工具名，例如 bash、write、edit、read。",
        },
        arguments: {
          type: "object",
          additionalProperties: true,
          description: "传给该工具的参数对象；省略时按空对象判定。",
        },
      },
    },
    output: outputOf(previewSchema()),
    execute: async (raw, exec) => {
      if (!isRecord(raw)) {
        throw new TypeError("sentinel_preview: 参数必须是对象");
      }
      const { tool, arguments: rawArgs } = raw;
      if (typeof tool !== "string" || tool.length === 0) {
        throw new TypeError("sentinel_preview: tool 必须是非空字符串");
      }
      if (rawArgs !== undefined && !isRecord(rawArgs)) {
        throw new TypeError("sentinel_preview: arguments 必须是对象");
      }
      const targetArgs = rawArgs ?? {};
      const simulated: ToolExecution = { ...exec, name: tool, arguments: targetArgs };
      const result = await options.preview(simulated, tool, targetArgs);
      return {
        tool,
        verdict: result.verdict,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
      };
    },
  };
}
