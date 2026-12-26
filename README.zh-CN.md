<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/JayYuen666/dsh-sentinel@main/icon.svg" width="96" height="96" alt="dsh-sentinel logo" />
</p>

<h1 align="center">dsh-sentinel</h1>

<p align="center"><em>派发前守、结束前判、中断后续、下一轮见效——四段能力收进一个包。</em></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@jayyuen66/dsh-sentinel"><img alt="npm version" src="https://img.shields.io/npm/v/@jayyuen66/dsh-sentinel?style=flat-square&logo=npm&logoColor=white" /></a>
  <a href="https://www.npmjs.com/package/@jayyuen66/dsh-sentinel"><img alt="npm downloads" src="https://img.shields.io/npm/d18m/@jayyuen66/dsh-sentinel?style=flat-square" /></a>
  <a href="https://github.com/JayYuen666/dsh-sentinel/actions/workflows/ci.yml"><img alt="ci" src="https://img.shields.io/github/actions/workflow/status/JayYuen666/dsh-sentinel/ci.yml?branch=main&style=flat-square&label=ci" /></a>
  <a href="./LICENSE"><img alt="license MIT" src="https://img.shields.io/badge/license-MIT-4c1?style=flat-square" /></a>
  <a href="https://nodejs.org"><img alt="node ^24.22.3 || >=26.13.1" src="https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-4c1?style=flat-square&logo=nodedotjs&logoColor=white" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="dsh ^0.4.0-alpha.1" src="https://img.shields.io/badge/dsh-%5E0.4.0--alpha.1-658EFF?style=flat-square" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="powered by dsh" src="https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white" /></a>
</p>

<p align="center">
  <img src="https://skillicons.dev/icons?i=typescript,nodejs,react,vitest,githubactions" alt="tech stack" />
</p>

<p align="center">
  <a href="https://github.com/JayYuen666"><img alt="GitHub" src="https://img.shields.io/badge/GitHub-JayYuen666-181717?style=flat-square&logo=github&logoColor=white" /></a>
  <a href="mailto:cqwkkj@gmail.com"><img alt="email" src="https://img.shields.io/badge/email-cqwkkj%40gmail.com-EA4335?style=flat-square&logo=gmail&logoColor=white" /></a>
  <a href="https://x.com/JayYuen666"><img alt="X" src="https://img.shields.io/badge/X-JayYuen666-000000?style=flat-square&logo=x&logoColor=white" /></a>
  <a href="./README.md"><img alt="language English" src="https://img.shields.io/badge/lang-English-658EFF?style=flat-square" /></a>
</p>

**一个 [dsh](https://github.com/deepseek-ai/deepseek-harness) 的插件：四段能力，专补宿主刻意留空的那几处——破坏性命令在动手前拦下，门禁未通过在结束前拦下，断掉的回合在断掉之后续上，两边攒下的证据变成下一轮直接生效的规则。**

## <img src="https://api.iconify.design/lucide/shield.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 它做什么

四段能力，每一段只做宿主没做的那部分：

- **守卫** —— 在派发之前判。危险命令文本（整树递归删除、`--no-verify`、强推、藏在解释器里的 shell、基础设施拆解、数据库删除）、密钥与凭据路径，以及一道首次编辑取证门：第一次改某个文件，需要引用证据与层级证据（test / e2e / docs 层存在时）。先读后改由官方的 `fs-observation-policy` 判；本包另有一道文件级事实门，缺引用面或层触达证据的写调用会被拒绝，不可判定时放行。判定是一个吃权限事实（档位、可否询问、是否自动审查、沙箱是否覆盖）的纯函数，完全权限有三个出口，每一格都由测试锁定。
- **门禁** —— 在回合结束时判。先跑项目自己的声明，没有声明才落到九条语言族（另加 Bazel 与 Makefile test 入口）。门禁未通过不会安静收场：失败写进这一回合的待办检查，由 `agent.steer` 在同一回合续跑并重试批次。
- **中断恢复** —— 在中断之后判。失败分类、回合续跑、输出续写、未完成的 todo，以及一道只在官方重试处理器拒绝之后才开工的限速阶梯。
- **经验** —— 每个回合首步注入已确认的规则。证据变成候选规则，重复让它升级，闲置让它衰减，而只有人确认过的规则才会被注入。

四段在一个地方汇合。一个回合结束时欠下的东西——失败的门禁、未完成的 todo 清单——合成**一条**待办检查发出去，而不是一条来源一条消息，所以一回合错了两处也只需要读一遍。

这个包最要紧的一点，是它**不**建什么。下一节就是这件事。

## <img src="https://api.iconify.design/lucide/circle-slash.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 它刻意不提供什么

这一类插件过去自己造的四条机制里，有三条宿主已经发了。再造一遍等于给同一个决定准备两个真源，而输的永远是用户正在看的那个。

- **先读后改策略是宿主的。** `fs-observation-policy` 已经会拒绝修改一个本会话从没读过的文件。补丁直接启用官方那一行，不再实现第二道。本包保留围绕它的事实采集、预检上下文与统计，另有一道文件级事实门：缺引用面或层触达证据的写调用会被拒绝，不可判定时放行。
- **请求重试先走宿主。** `llm-retry` 是 base 的一行，也已经盖住限速。只有官方放弃后，本包才在 `agent/request-finish` 上接一道有上限的限速阶梯；上限是固定常量，它不抢在官方前面重试。
- **重启续跑是宿主的。** 那是 `@deepseek-ai/dsh-session-auto-resume`，一个可选 bundle。装了，总览页展示它那个队列并把裁决转发给它；没装，总览页仍保留恢复队列分区，并写明官方服务未启用，而不是提供一个自己服务不了的队列。
- **dev server 那条规则整体删掉了。** 一个活过超时的 dev server 现在是宿主 shell 工具的 `promoteOnTimeout`，本包再立一条，只会在宿主已经回答过的问题上给出第二份意见。

所以守卫管的是网络、进程与 git——沙箱根本看不见的那一面，因为它自己的类型注释就把网络与进程可见性排除在词表之外。凡沙箱已经能拦住的写操作，这里不会给出第二份意见。

## <img src="https://api.iconify.design/lucide/package.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 安装

```sh
dsh plugin --profile web add @jayyuen66/dsh-sentinel
```

卸载：`dsh plugin --profile web remove @jayyuen66/dsh-sentinel`

### <img src="https://api.iconify.design/lucide/arrow-down-to-line.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 前提

**要求 Node.js `^24.22.3 || >=26.13.1`（24.x 线为 24.22.3 及以上，或 26.13.1 及以上），宿主 `dsh` 满足 `^0.4.0-alpha.1`。** 范围由 `engines.dsh` 单独决定；窗口内的预发布也算（`0.4.0` 满足；`0.5.0-alpha.1` 不满足）。被拒的宿主需要 `dsh plugin --profile <p> allow-version <pkg>@<ver> --dsh-version <exact> --accept-risk`。支持窗口是滚动的：本包在发布时把窗口内的每个已发布宿主版本逐版取证，窗口滚动后重新取证，不把这一句里的版本号当长期承诺。

**键名怎么起。** 每个设置键都带一个段前缀——`guardEnabled`、`gateMaxInjectsPerTurn`、`rescueMaxResumes`、`lessonsEnabled`——名字本身就说清了四段里归谁，也让 `enabled` 这种共用词在四段之间不会相撞。`docs/DETAIL.zh.md` 逐个列出键、默认值与上限。

**包形态：** 直接按值导入的宿主包与 shared 实际装载的传递模块（如输出留存与补丁工具）经 peer 保持外部化；仅类型与测试工具链使用的包精确钉在 `devDependencies`。`cordis.patch.yml` 启用的官方 `fs-observation-policy` 行由宿主元包提供，本包不导入它，只在 `devDependencies` 精确钉版。产物刻意压缩；不随包发 TypeScript 声明，因为宿主按包名载入 `host.js`、`settings.js` 与 `client.js`；`locale/` 与 `docs/` 随包发出，供插件页使用。

## <img src="https://api.iconify.design/lucide/circle-check.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 验证它真的生效了

四步，代价递增：

1. `dsh --profile web --dump-config` 末尾应当出现本包的层行 `# == @jayyuen66/dsh-sentinel`，以及它插入的 `- id: sentinel` 那一行。这条命令**不是只读**的——它会重写 profile 的装配文件——而层行走 stdout、未匹配的补丁目标走 stderr，所以单看退出码为 0 证明不了任何事。`# == <层>` 与 `# == <层>, patched by <路径>` 两种形状都要认。旁边还应当列出 `sentinel-settings` 那一行；只出现其中一行，说明那一行没被应用，运行条目正跑在内置默认上。
2. 打开设置卡。五个分区应当渲染出实时数据，而不是骨架；`plugins.bundle.config` 下的详情卡只画一行副标题，页面视图打开总览页。改一个值，看着「保存」从 disabled 转成 enabled，点下去，确认写入落地。
3. 触发出真实行为：跑一条守卫会拒绝的命令，或者带着一条失败的检查结束一个回合，看下一个回合带着那条待办检查开场。两种情况下总览页的计数都会动。宿主每交回一条最终工具结果，工具结果计数也随之累计；预执行阶段被拒绝的调用以错误结果交回，计入失败。
4. 在模型会话里要求调用 `sentinel_status`，返回四段状态与计数器，其中 `results` 是工具结果累计；用 `sentinel_preview` 预判一次假设调用，状态与计数器不变。

## <img src="https://api.iconify.design/lucide/plug.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 在 dsh 里怎么启用

- **bundle 形态：** 包里声明了 `dsh.bundle.patch`，所以宿主在安装时把它 reconcile 进层栈。没有单独的启用步骤。
- **两行加一个供应者：** 补丁插入一条持严格 schema 的设置行、一条自己不持有 `Config` 的运行行，并直接启用官方 `fs-observation-policy` 那一行。`@jayyuen66/dsh-plugin-shared` 那行按固定 id 插入，**必须保持开启**——停用它再重载页面，设置卡就激活不了，并报 `missed the module table`。
- **作用域：** 进程内一把实例锁。一个 profile 里装两份是配置错误，不是受支持的形态。
- **默认值与失败形态：** 部署默认写在设置行的 `config:` 块里；卡上存下的值优先。设置行落地失败时，只有设置条目变 FAILED——运行条目回落到一份冻结的内置默认并打一条告警。

### 模型可见的工具与技能

- `sentinel_status` 返回插件版本、四段各自处于 `active`、`disabled` 还是 `yielded`、四个段的开关状态，以及当前计数快照，其中 `results` 是宿主交回的最终工具结果累计。
- `sentinel_preview` 接收一个假设的工具名与参数对象，返回 `allow`、`ask` 或 `deny` 及理由。它只运行守卫段的判定与审批规则；不执行目标工具，不写统计、经验或拒绝模式记录。守卫段关闭或让出时不注册此工具。
- 宿主提供 `skills` 服务时，装配同时注册运行时技能 `dsh-sentinel`，说明四段、拒绝理由的读法、预判工具的边界与 `/lessons-digest` 的用法。技能正文只在模型按需加载时进入上下文。

## <img src="https://api.iconify.design/lucide/sliders-horizontal.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 设置

五个分区，按序：

| 分区 | 里面是什么 |
|---|---|
| 总览 | 各段进程内计数、持久化规则库存、最终工具结果数、最近一次手动门禁结果、让出的段清单，以及官方恢复队列。四段开关在各自的段分区里 |
| 守卫 | 拦截开关、判定耗时统计开关、额外密钥与凭据模式 |
| 门禁 | 门禁开关、每回合注入配额、单批共享预算、额外 pnpm 脚本、安全审计开关，以及两个部署值 |
| 中断恢复 | 回合内续跑的延迟与上限、续写的延迟与上限、未完成 todo 策略 |
| 经验 | 升级与降级阈值、衰减窗口、注入正文的字符上限，以及规则表、逐行人工操作（确认、驳回、降级、归档、恢复、编辑、删除）、定时重读与手动刷新、证据面板 |

另有一张 `plugins.bundle.config` 下的详情卡，键是包名。它的卡片视图只画一行副标题，页面视图渲染总览页；它从不提交。

**四十个键，其中五个是部署值而不是设置项：** `maxRootDepth`、`gateStdoutMaxBytes`、`digestTimeoutMs`、`decayIntervalMs`、`maxInjectedRules`。它们在所属分区只读展示，永远不进表单白名单；改设置行的 `config:` 块后热重载生效，越界值会告警并回落内置默认。其余都从各自分区保存，每页只提交自己那份字段白名单。设置卡与表单走 `sentinel-settings` 命名空间，数据面仍是 `sentinel`。

## <img src="https://api.iconify.design/lucide/radio.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 数据命名空间

一个命名空间 `sentinel` 下十二个方法：`state`、`stats`、`run`、`cancel`、`toggle`、`resume`、`reask`、`rules`、`lessonAction`、`lessonDetail`、`restore`、`restoreDecide`。`restore` 是流：转发官方的自动续跑视图，收一个 `signal` 用来停。`reask` 停下正在跑的回合把同一句话重问一遍，按调用方给的 `requestId` 去重。所有拒绝都以数据回来——`{ok: false, code, status}`——不抛异常，卡片不必包一层 catch 才画得出原因。`state` 与 `stats` 带 `results`：宿主通过 `tools/result` 交回的最终结果总数、成功数与失败数。`isError: true` 的结果计入失败；预执行阶段被拒绝的调用以错误结果交回，也计入失败。这组计数只保存在当前进程内，重载后从零开始；计数不区分失败来自哪一段或哪一来源。`run` 为指定会话起一轮手动门禁：起飞前清空该会话的修复链配额，运行中、通过或未通过的结果记在 `state.gate.lastManual`。`stats.lessons` 从经验库读取持久化规则状态分布与经验流水条数，重启后保留；`state` 的四段计数只属于当前进程。门禁批次失败与中断恢复的瞬时失败、截断续写、未完成待办都会作为经验信号交给经验总线。

## <img src="https://api.iconify.design/lucide/arrow-down-to-line.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> shared 的下限

`@jayyuen66/dsh-plugin-shared` 声明为 `^0.3.8`。这不是装饰：构建脚本用到 `./tool/gates`，客户端用到卡片组件，设置卡还调了 `useInvalidFields.clear({ guard })`。profile 里把 shared 压到更早版本的 override，会让卡片激活不了，控制台留下 `N entries did not activate` 与一行 `does not provide an export named ...`。本版从 `./client` 导入 `remoteServiceKey`，该导出自 shared `0.3.8` 起提供；shared `0.3.8` 已发布，伞根 catalog 现为 `^0.3.8`。

## <img src="https://api.iconify.design/lucide/lock.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 数据与隐私

所有东西都存在 `$DSH_HOME` 下：`data/sentinel/lessons.db` 装规则与证据，`cache/sentinel/lessons.jsonl` 是写在旁边的事件日志（只在库打不开时启用），门禁把捕获到的输出转存到 `cache/sentinel/gate-spills`（保留 7 天、最多 50 份）。不上传任何东西。安全审计默认关，因为打开它会按锁文件跑联网检查。

## <img src="https://api.iconify.design/lucide/triangle-alert.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 已知边界

- **重启不是续跑。** 本包只在一个进程内续跑回合。进程已经死了，需要官方的自动续跑 bundle；没有它，中断恢复页会写明这一点，别的不发生。
- **门禁会同回合续跑。** 失败后由 `agent.steer` 在同一回合续跑并重试批次，`gateMaxInjectsPerTurn` 按回合限制重试次数，配额键为 `gate:<sid>:<turn>`，同一修复链通过后清零；手动运行起飞前清空该会话配额，最近一次结果保留在 `state.gate.lastManual`。`gateBudgetMs` 是单个批次的预算，同回合每次重试各取新的一份。
- **守卫看的是命令文本，不是意图。** 一个躲在运行期自己拼参数的程序背后的破坏性动作，它够不着。它抬高的是事故的成本，不是让事故不可能发生。

## <img src="https://api.iconify.design/lucide/circle-help.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 常见问题

**我只想关掉其中一段，另外三段照常行吗？** 行。四段各在自己的分区上有开关（守卫、门禁、中断恢复、经验），关掉一段，另外三段的行为一点不变。

**为什么设置卡上有个值是只读的？** 那是五个部署值之一。改设置行的 `config:` 块后热重载生效；越界值会告警并回落内置默认。

**为什么我的规则没被注入？** 规则只在人确认之后才注入。去看规则表；还在等确认的候选不算 armed，可在该行点「确认」生效。总览里的「上次注入生效规则」是上一次注入时的进程读数，重启归零；「规则库存」从经验库读取，显示各状态的持久化条数。

**经验页为什么只显示一条候选？** 守卫拦截、门禁失败与中断恢复上报先沉淀为经验证据；达到阈值后生成候选规则，候选规则需要在经验页人工确认后才会进入 armed 注入。

**为什么总览页说某一段让出了？** 宿主当前存在另一个同能力插件发布的同名服务。这一段整段不接线并写明让给了谁，`state.yielded` 实时反映。该服务撤下后本段自动接回，服务重新出现时再次让出，无需重启或重载条目。

## <img src="https://api.iconify.design/lucide/wrench.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 开发

```sh
pnpm install --ignore-scripts
pnpm run check
```

完整细节——守卫在哪里判、门禁补了什么、中断恢复在哪里停、以及完整的键表——在 [docs/DETAIL.zh.md](./docs/DETAIL.zh.md)。

## Feedback

问题与 PR 欢迎：[github.com/JayYuen666/dsh-sentinel/issues](https://github.com/JayYuen666/dsh-sentinel/issues)。

插件起不来时请附上 dsh 宿主版本、profile 安装形态与浏览器控制台那一行。`missed the module table` 尤其有用——它说明 shared 客户端行有没有被物化。

## <img src="https://api.iconify.design/lucide/scale.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> 许可

MIT。源码在 [github.com/JayYuen666/dsh-sentinel](https://github.com/JayYuen666/dsh-sentinel)。守卫机制沿自 ECC（MIT，Affaan Mustafa）；[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) 记下取用了什么、没取用什么。
