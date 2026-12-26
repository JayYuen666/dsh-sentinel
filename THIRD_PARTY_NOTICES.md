# Third-party notices

本包自身编写的代码以 MIT 发布，见 [`LICENSE`](./LICENSE)。本文件记录**机制来源**与**运行期依赖**：本包的哪一部分来自别处、在什么意义上「来自」，以及本包自身代码与第三方代码的边界在哪里。

## 机制来源：ECC（Everything Claude Code）

守卫那一段的机制来源是 ECC。它单独写成一节，因为它是本包唯一的第三方机制来源。

- 上游项目：`ECC`（Everything Claude Code）
- 上游仓库：https://github.com/affaan-m/ECC
- 上游 npm 包：https://www.npmjs.com/package/ecc-universal
- 上游许可：MIT，版权归 Affaan Mustafa 所有
- 相关上游文件：`skills/gateguard/SKILL.md`、`scripts/hooks/gateguard-fact-force.js`、`scripts/hooks/block-no-verify.js`、`scripts/hooks/pre-bash-dev-server-block.js`

### 沿用的部分是什么

本包在守卫那一段**沿用 ECC 的机制与设计思路**，具体为两处：

1. **首次编辑事实强制门** —— 三段状态机 `DENY → FORCE → ALLOW`：拒绝模型的第一次编辑，要求它先给出具体事实而非自我评估，补齐后放行。上游把这一点写在 `skills/gateguard/SKILL.md` 的 "Core Concept" 一节。
2. **危险命令拦截的类目划分** —— git 钩子绕过、灾难性删除、下载即执行、长驻 dev server。上游对应两处 hook 加一处同文件判据：git 钩子绕过见 `scripts/hooks/block-no-verify.js`，长驻 dev server 见 `scripts/hooks/pre-bash-dev-server-block.js`，灾难性删除是 `scripts/hooks/gateguard-fact-force.js` 中由 `skills/gateguard/SKILL.md` 的 "Destructive Bash Gate" 一节描述的判据。下载即执行没有对应的上游文件，是本包按同一判定框架扩展出的类目。

本包在这两处都做了**扩展与改写**，与上游存在实质差异。下表逐项对照上游与本包守卫；逐项细节以本包源码为准：

| 维度 | 上游 ECC | 本包这一系 |
| --- | --- | --- |
| 事实门要求的项 | 引用者 / 受影响公共接口 / **数据 schema 与日期格式** / 逐字引用用户指令 | 引用者（带工具白名单规则）/ 受影响公共接口 **与需同步的测试文档** / 逐字引用用户指令 |
| 拒绝文案 | 所有情形共用一段固定文本，拒绝满预算后改用单行简版 | **按成因定制**：没读过 / 调用失败过 / 被别的会话改过，三种缺项给出三种不同指令 |
| 防死锁 | 拒绝次数用尽后降级为单行文本 | 缺项变少即视为正在收敛并重置计数 |
| 结构 | 单个 hook 文件内自含状态与取证 | 纯状态机 / 指令层 / 检索规则层三段分离，判定全部是纯函数 |
| 危险命令判定 | 按 hook 场景分支 | 逐段状态机拆词，对引号闭合与分词共用一台机器 |
| 判定强度 | 静态一档 | 跟**用户选的权限预设**走，四档 × 全部规则键的矩阵由测试逐格锁定 |
| dev server 规则 | `pre-bash-dev-server-block.js` 一条独立判据 | **不设此规则**，交宿主 shell 工具的 `promoteOnTimeout` |

### 不包含什么

本包**不包含上游的代码、词表或文案**。这句主张的定量依据是**未验证**的：要成立，需要按三种口径（去注释非空行、标识符 6-gram、正则字面量）把 `lib/guard/` 与上游同一 commit 逐项比对，并把读数补在这里。这项比对**没有做过**。在那之前，本节的主张仅为「设计思路沿自上游」，不主张代码层面的定量结论。

### 上游 MIT 原文（防御性随附）

```text
MIT License

Copyright (c) 2026 Affaan Mustafa

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 宿主自带的机制

本包刻意**不**重建的三条路径都属于宿主，不构成本包的第三方代码，但它们决定了本包能少写多少东西，所以来源记在这里：

- **先读后改策略** —— `@deepseek-ai/dsh-fs-observation-policy`。本包只在 bundle patch 里直接启用官方那一行。
- **请求重试** —— `@deepseek-ai/dsh-llm-retry`，base 层已挂。本包的中断恢复阶梯只在它拒绝之后接手。
- **跨进程重启续跑** —— `@deepseek-ai/dsh-session-auto-resume`，可选 bundle。本包只做展示与决策转发。

三者的许可随 DeepSeek Harness 本体，见该项目的仓库。

## 运行期依赖

本包的 `dependencies` 只有两条：

| 包 | 许可 | 为什么必须在运行期 |
| --- | --- | --- |
| `@jayyuen66/dsh-plugin-shared` | MIT | 设置卡的组件（`CardForm` / `Section` / `SaveBar`）、构建辅助切面与 `./tool/gates` 门禁引擎。它在宿主里是**单独一条客户端行**且按固定 id 插入，停用后本包的卡片无法激活。 |
| `zod` | MIT | 设置 schema 的校验。宿主把它列在 `PLATFORM_MODULES` 冻结模块表里，本包必须保持它**外部化**，否则每张卡会内联一份实现并产生第二份 zod 身份。 |

`peerDependencies` 里的宿主包覆盖两类运行期契约：源码按值导入的包（如 `dsh-brand`、`dsh-home-paths`、`dsh-llm`）和随 shared 实际装载的传递模块（`dsh-output-retention` 经 shared 文本模块、`dsh-fs-patch` 经 shared 工具事件模块）。它们必须由宿主提供同一份实例，本包只声明范围。仅类型面、集成测试或 testkit 链使用的宿主包（如 `dsh-agent-loop`、`dsh-sandbox`、`dsh-session-projection`、`dsh-settings`）不列入发布 peer，精确版本仍钉在 `devDependencies`。`cordis.patch.yml` 启用的官方 `fs-observation-policy` 行由宿主元包 `@deepseek-ai/dsh` 自带，本包不导入该包，只按 `devDependencies` 精确钉版供本地装配校验。peer 与 dev 不是冗余：前者服务宿主实例共享，后者服务本地类型检查与测试工具链。完整清单以 `package.json` 现量为准，本文件不复述。

`react` / `react-dom` 是 `peerDependencies` 里的 optional peer：只有客户端那一半需要它们，宿主运行时自带 React 19，本包不随包发一份。
