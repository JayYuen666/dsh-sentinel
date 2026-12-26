// lib/core/skill.ts —— 本插件随包注册的运行时技能正文。
//
// 技能只提供操作说明，不携带可执行文件；它通过宿主 `ctx.skills.register` 进入技能目录，
// 由模型或用户按需加载，因此正文中的工具名、段名与设置键必须与实际注册面一致。

export const SENTINEL_SKILL_NAME = "dsh-sentinel";

/** 供测试与宿主注册读取的正文；当前没有随包脚本或额外资源。 */
export const SENTINEL_SKILL_CONTENT = [
  "# dsh-sentinel",
  "",
  "`dsh-sentinel` 在 DeepSeek Harness 上补四段行为，本技能说明如何判断它当前在做什么、以及被拦下之后怎么处理。",
  "",
  "## 四段",
  "",
  "- **guard**：在工具派发前判危险命令文本、密钥与凭据路径、受保护路径写入，以及首次编辑的事实门（需要引用面与层级证据）。先读后改由宿主的 `fs-observation-policy` 负责；本段补文件级事实门。",
  "- **gate**：在回合结束前跑检查（项目测试、类型检查、lint 等）；未通过时把待办检查带到下一回合。它不替代编辑器或 CI 里的检查。",
  "- **rescue**：处理被中断、链路截断、`max-tokens` 截断和未完成待办的回合，按设置自动续跑、续写或重问。",
  "- **lessons**：从回合里的工具错误、用户差评等事件记录经验；达到阈值后可升为 armed 规则并在后续回合开头注入提示词。",
  "",
  "## 模型可用的只读工具",
  "",
  "### `sentinel_status`",
  "",
  "无参数。返回 `version`、四段各自的 `active` / `disabled` / `yielded`、四个总开关与运行时计数。`yielded` 表示同能力插件已提供同名服务，本段主动让出；`disabled` 表示本包设置里该段总开关关闭。计数中的 `results` 是宿主通过 `tools/result` 交回的最终结果累计（`total`、`succeeded`、`failed`）：`isError` 为真时计入失败，预执行阶段被拒绝的调用也以错误结果交回并计入失败，不能从失败数推断失败由 sentinel 造成。结果只反映本进程的实时状态，不包含设置项的完整取值。",
  "",
  "### `sentinel_preview`",
  "",
  "参数是 `tool`（字符串，工具名，如 `bash`、`write`、`edit`）和可选的 `arguments`（对象）。它用与真实 guard 相同的判定链预判这次假设调用会得到 `allow`、`ask` 还是 `deny`，并给出 `reason`。它不执行目标工具、不写工具记录、不加统计、不写经验流水，也不改变会话状态。",
  "",
  "注意：`ask` 只表示本插件会把调用交给宿主审批；宿主可能因当前权限档位、审批禁用或沙箱策略把审批改成拒绝。预判也不覆盖宿主自己或其它插件在 guard 之后追加的判定。只在本包 guard 段未让出时才会注册本工具。",
  "",
  "## 被拦下之后",
  "",
  "遇到 `deny` 时先读拒绝理由，按理由改参数或改做法，不要换一种写法重试同一动作。`ask` 需要由宿主向用户请求审批；不要绕过审批，也不要把审批失败当成插件故障。`sentinel_preview` 只用于在动手前比较方案，实际执行仍以真实调用的判定为准。",
  "",
  "## 命令与数据面",
  "",
  "- `/lessons-digest`：手动触发一次经验提炼。需要 `lessons.enabled` 打开、会话与 LLM 服务可用；被拒绝时会把原因写回命令结果。",
  "- 设置卡使用 `sentinel-settings` 命名空间，数据在 `sentinel` 命名空间（12 个方法）。设置保存与状态查看走宿主设置卡；模型侧只使用上面的两个只读工具，不直接调用数据面。",
  "- 常用开关键：`guardEnabled`、`gateEnabled`、`rescueEnabled`、`lessonsEnabled`。它们由用户在设置里修改；模型不修改设置，也不应要求用户绕过安全设置。",
].join("\n");

/** 注册给 `ctx.skills.register` 的对象；调用方提供 lifecycle 承接 disposer。 */
export function sentinelSkill(): {
  name: string;
  description: string;
  whenToUse: string;
  content: string;
  source: "runtime";
  provider: "dsh-sentinel";
} {
  return {
    name: SENTINEL_SKILL_NAME,
    description:
      "dsh-sentinel 四段（guard/gate/rescue/lessons）的状态解读、只读预判工具与拒绝处理说明。",
    whenToUse:
      "需要了解 dsh-sentinel 当前哪些段启用或让出、在危险操作前用 sentinel_preview 预判、或收到 dsh-sentinel 拒绝后决定如何调整时加载。",
    content: SENTINEL_SKILL_CONTENT,
    source: "runtime",
    provider: "dsh-sentinel",
  };
}
