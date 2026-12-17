// lib/guard/messages.ts —— host 侧文案字典（中英双语）。

import type { MessagesCatalog } from "@jayyuen66/dsh-plugin-shared/tool";
import { renderTemplate } from "../core/template.ts";
import type { Fix, FixRole } from "./fix.ts";

/**
 * 模板槽位：占位符名 → 已文本化的替换值。
 * 值一律先转成字符串再传进来——填模板因此不需要任何类型分支（覆盖率不添不可达分支）。
 */
export type MessageSlots = Readonly<Record<string, string>>;

/**
 * `{key}` 占位符填充：按**原模板**一次扫描，替换进去的值不再被二次解释。
 *
 * 实现住在 shared 的 `@jayyuen66/dsh-plugin-shared/tool`。各插件各写一遍
 * 同一个函数时存在两处「缺值保留原文」、四处「缺值替空串」的分歧——统一到前者（写错占位符时原文
 * 照出、一眼可见，也不会让一句文案悄悄塌成残句），单趟替换的必要性（值里的 `${file}` 不能
 * 被后续占位符再吃一遍）也记在那个模块的头注释里。
 *
 * 本包这一层只剩签名适配：槽位表在这里固定成 `Record<string, string>`（值一律先文本化），
 * 调用点因此不必关心值域。
 * @param template - 含 `{key}` 占位符的文案。
 * @param slots - 槽位表；未出现的占位符原样留在输出里。
 * @returns 填充后的文本。
 */
export const fillTemplate = renderTemplate;

/** 本包 host 侧产出的全部模型可读文案。
 *
 * 「长驻开发服务器」这一类**没有对应键**：宿主 `tool-bash` 自带
 * `run_in_background` 作业面（job id / job_output / job_kill、不设时限）与
 * `promoteOnTimeout`，长驻命令挂死会话这一类已由官方结束。 */
export interface DangerGuardMessages {
  // ── 出路（`Fix` 的单行渲染；见 renderFix）────────────────────────────────────
  /** 绕过旗标类：点名命令里哪几个（短旗标簇里则是其中哪个字母）越界（槽位 values）。 */
  readonly fixBypassFlag: string;
  /** 灾难目标类：点名哪几个目标触发判据（槽位 values）。 */
  readonly fixDisasterTarget: string;
  // ── bash / 编辑闸的拒绝理由（lib/guard/danger-rules.ts）───────────────────────
  /** git 钩子绕过（--no-verify 及缩写 / core.hooksPath）。 */
  readonly noVerify: string;
  /** 灾难性 rm 目标（家目录 / 根 / 上跳）。 */
  readonly rmrf: string;
  /** `find` 的谓词/范围删除：确实在删匹配集，但范围需要用户拍板。 */
  readonly findDelete: string;
  /** 删除目标是凭据面或 git 元数据。 */
  readonly secretDelete: string;
  /** 直接读取凭据面。 */
  readonly secretRead: string;
  /** gh 的远端破坏（删仓库/发布、绕过保护合并、api DELETE）。 */
  readonly ghDestroy: string;
  /** 下载即执行管道（curl|sh 家族）。 */
  readonly pipeShell: string;
  /** 执行上下文里那条命令没被检查到（嵌套 shell 的 `-c` 体、超出长度上限的输入）
   *  → 需用户确认。 */
  readonly nestedShellUnconfirmed: string;
  /** 工具参数不是可判读的对象：无法核对写入目标与命令，按拒绝收束。 */
  readonly unreadableArguments: string;
  /** 实际执行词是非 shell 的解释器、且正在执行代码串或从 stdin 读代码
   *  （python -c / python - / node -e…；`uv run` 一类启动器已先剥掉）。 */
  readonly interpreterCode: string;
  // ── git 破坏族（全部 `ask` 档）─────────────────────────────────────────────────
  /** `git reset --hard`（丢弃未提交改动）。 */
  readonly gitResetHard: string;
  /** `git checkout -- <path>` / `git checkout .`（丢弃路径改动）。 */
  readonly gitCheckoutDiscard: string;
  /** `git restore <path>`（丢弃工作区改动）。 */
  readonly gitRestoreDiscard: string;
  /** `git clean -f*`（删未跟踪文件）。 */
  readonly gitCleanForce: string;
  /** `git stash drop|clear`（丢 stash）。 */
  readonly gitStashDrop: string;
  /** `git branch -D`（强删分支）。 */
  readonly gitBranchDelete: string;
  /** `git push --force` 家族（重写远端）。 */
  readonly gitForcePush: string;
  // ── 基础设施破坏族（全部 `ask` 档）─────────────────────────────────────────────
  /** `terraform destroy`。 */
  readonly tfDestroy: string;
  /** `terraform apply -auto-approve`。 */
  readonly tfAutoApprove: string;
  /** `docker * prune`。 */
  readonly dockerPrune: string;
  /** `docker compose down -v/--volumes`：连命名卷一起删。 */
  readonly composeDownVolumes: string;
  /** `kubectl delete`。 */
  readonly kubectlDelete: string;
  /** 数据库迁移命令。 */
  readonly dbMigrate: string;
  // ── 爆炸半径预演（`ask` 档专属：把操作前的可确定状态量给用户看）──────────────────
  /** 预演块头（槽位 command/body）。文案要把探针定位成**操作前状态**，不是完整影响清单。 */
  readonly blastHead: string;
  /** 预演零输出：只说明探针没打印，**不能**证明原操作不会改动任何东西（槽位 command）。 */
  readonly blastEmpty: string;
  /** 预演输出被上限收紧（槽位 chars/lines）。 */
  readonly blastClip: string;
  /** 编辑目标是密钥/凭据文件。 */
  readonly secretPath: string;
  /** 编辑目标长到没法判（超出可判定长度上限）→ 需用户确认。 */
  readonly opaqueTarget: string;
  /** `apply_patch` 的目标无法完整核对（空补丁、语法被拒、或目标数超过事实门预算）。 */
  readonly applyPatchOpaque: string;
  /** 普通写工具解析不出目标时的拒绝文案。 */
  readonly writeTargetsOpaque: string;
  // ── 事实门（缺项 hint 由宿主侧组装）────────────────────────────────────────
  /** 拒绝消息尾部的"同步声明"要求（机器核动作、结论归文字）。 */
  readonly declareTail: string;
  /** 新建文件的头部（没有既有内容可读，但引用面仍要探）。 */
  readonly headNewFile: string;
  /** 首次拒绝的头部。 */
  readonly headFirst: string;
  /** 已确认项清单行（槽位 done）。 */
  readonly confirmedLine: string;
  /** 已确认项的可读名（`need` 内部键 → 当前语言）。 */
  readonly needLabelRefs: string;
  readonly needLabelTest: string;
  readonly needLabelE2e: string;
  readonly needLabelDocs: string;
  /** 已确认项与检索工具名清单的连接号。 */
  readonly listSeparator: string;
  /** 多条探查规则子句的连接号。 */
  readonly clauseSeparator: string;
  /** host 注入的具体补充（如层目录、位置）的外裹括号（槽位 hint）。 */
  readonly hintWrap: string;
  /** 上下文未带目标名时的占位。 */
  readonly defaultTargetName: string;
  /** 上下文未带探查起点时的占位。 */
  readonly defaultSearchPath: string;
  /** pattern 规则的探查子句（槽位 tools/root/name）。 */
  readonly probePattern: string;
  /** 严格相对路径规则的探查子句（槽位 tools/root/name）。 */
  readonly probeStrict: string;
  /** 严格规则后追加：当前目录已有 zg 索引时的引导。 */
  readonly probeStrictIndexed: string;
  /** 严格规则后追加：当前目录尚无 zg 索引时的引导。 */
  readonly probeStrictNoIndex: string;
  /** refs 缺项 · 从未做过：子句清单 + 结论要求（槽位 clauses）。 */
  readonly gapRefsNever: string;
  /** refs 缺项 · 名单为空的真实原因（槽位 name）。 */
  readonly gapRefsToolsEmpty: string;
  /** 计入取证的工具名清单为空时的点名文案（narrow 指令用）。 */
  readonly countedToolsEmpty: string;
  /** refs 缺项 · 作用域过窄（槽位 name/tools/root/hint）。 */
  readonly gapRefsNarrow: string;
  /** refs 缺项 · 调用失败过（槽位 root/name/hint）。 */
  readonly gapRefsFailed: string;
  /** test 层触达探查（槽位 root/name/hint）。 */
  readonly gapTestBase: string;
  /** test 层探查位置不对（槽位 root/name）。 */
  readonly gapTestNarrow: string;
  /** e2e/集成层触达探查（槽位 root/name/hint）。 */
  readonly gapE2e: string;
  /** 文档层触达探查（槽位 root/name/hint）。 */
  readonly gapDocs: string;
  /** host：等待收窄的路径清单（槽位 paths）。 */
  readonly gapNarrowScope: string;
  /** host：层目录提示（槽位 dir）。 */
  readonly gapLayerDir: string;
  // ── 预检（引用面随读取结果提前交给模型：post-execute 的 additionalContexts）──────────
  // 这一组不是"缺什么"的指令，而是"已经补上了"的**证据正文**：它的读者是模型（改主意前先看
  // 事实），与上面那组指令共用同一份双语字典，理由也相同——host 侧没有官方 i18n 面。
  /** 预检注入的头部：引用面随本次**读取结果**一起给出（post-execute 的 additionalContexts），
   *  于是模型下一次编辑前就看得见它，而不是被拒后再自己去查。 */
  readonly preflightAttach: string;
  /** 引用块·有命中（槽位 root/scanned/hits）。 */
  readonly preflightRefsHead: string;
  /** 引用块·零命中且**整趟扫完**（槽位 root/scanned）：空列表不是结论，这句话才是。 */
  readonly preflightRefsNone: string;
  /** 引用块·零命中但**遍历被预算截断**（槽位 root/scanned/limit）：全称结论在这一支是假话，
   *  所以它有自己的句子，而不是借用 `preflightRefsNone`。 */
  readonly preflightRefsNonePartial: string;
  /** 引用块的一行命中（槽位 file/line/text）。 */
  readonly preflightRefsLine: string;
  /** 引用块·遍历被文件/目录预算截断的说明行（槽位 limit/root）。 */
  readonly preflightRefsPartial: string;
  /** 引用块·命中条数达上限的说明行（槽位 limit）：列出的只是前若干处，不是全部。 */
  readonly preflightRefsCapped: string;
  /** 引用块·零命中但有凭据面文件被隔离未读（槽位 root/scanned/count）：
   *  这时"没有任何引用者"仍然不成立——结论的范围不包括被隔离的那几份。 */
  readonly preflightRefsNoneQuarantined: string;
  /** 引用块·零命中但**有走到了却没能读正文的文件**（超大 / 读不动；槽位 root/scanned/count）：
   *  这与隔离是两件事——那几份没被规则排除，只是这次没读到，里面完全可能写着引用。
   *  `complete` 只说明遍历没被预算截断，说明不了这件事。 */
  readonly preflightRefsNoneUnread: string;
  /** 引用块·有命中且有凭据检查文件被隔离的说明行（槽位 count）：命中情况可能不止这些。 */
  readonly preflightRefsQuarantined: string;
  /** 扫完但有文件没读成正文（超大 / 读不动）：命中情况不是全部。 */
  readonly preflightRefsUnread: string;
  /** 预检注入消息的 `source.summary`（官方要求 notice 形必须带一行说明，≤120 字）。 */
  readonly preflightSummary: string;
  // ── 权限档位说明（同一个规则键在不同预设下成因不同，见 lib/guard/mode-policy.ts）──────────
  /** 仅可查看档：沙箱拒一切写，我们只补沙箱盖不到的那些判定。 */
  readonly noteReadOnly: string;
  /** 工作区内修改档：沙箱允许改工作区、但不提供原子性，于是包住可写根的删除要我们拦。 */
  readonly noteWorkspaceWrite: string;
  /** 完全权限档（带 reviewer）：只留少数几条确定性硬拦（灾难删除、下载即执行、绕过 git 钩子），
   *  其余交给 reviewer。 */
  readonly noteFullAccess: string;
  readonly noteFullAccessUnaskable: string;
  /** 读不到沙箱模式：按保守列处置，没有沙箱保护。 */
  readonly noteUnknown: string;
  /** 本来要问、但这档问不了（审批策略为 never）时的降级说明：给换档出路。 */
  readonly askBlockedGeneric: string;
}

export const MESSAGES: MessagesCatalog<DangerGuardMessages> = {
  zh: {
    fixBypassFlag:
      "出问题的是这几个：{values}。把它们从命令里去掉后重试同一操作（若它在短旗标簇里，" +
      "去掉的是**簇内对应的那个字母**，其余字母是真旗标，别一起删）。",
    fixDisasterTarget:
      "被判灾难的是这几个目标：{values}。把**它们**换成项目内的相对路径（例如 ./build）后重试；" +
      "命令里其余目标是安全的，不必跟着改。",
    gitResetHard:
      "[sentinel] `git reset --hard` 会丢弃工作区与索引里**所有未提交的改动**" +
      "（未跟踪文件不动），且不可撤销；带 `<ref>` 时还会把当前分支移到该提交、工作区随之回退。" +
      "先 `git stash push -u` 把改动收起来（之后 `git stash pop` 拿回来）再重置；" +
      "确实要重来时请用户确认，审批通过即执行。",
    gitCheckoutDiscard:
      "[sentinel] 这条 `git checkout` 会**丢弃** `--` 之后那些路径的未提交改动。" +
      "先 `git diff <path>` 看清要丢的是什么，或 `git stash push <path>` 存一份再丢；" +
      "也可请用户确认。",
    gitRestoreDiscard:
      "[sentinel] `git restore` 把工作区文件还原到 HEAD/索引的版本，**当前改动就此丢失**。" +
      "只想去掉暂存而不动工作区时用 `--staged` 单用（那条不丢内容）；" +
      "要丢内容时先 `git stash push` 或 `git diff` 看一眼，或请用户确认。",
    gitCleanForce:
      "[sentinel] `git clean -f` 删除未跟踪文件；带 `-x` 连 `.gitignore` 里的一起删。" +
      "先跑 `git clean -nd`（`-n` 只打印清单、不删）确认无误会再执行，或请用户确认。",
    gitStashDrop:
      "[sentinel] `git stash drop`/`clear` 永久丢掉 stash 条目，没有回收站。" +
      "先 `git stash list` 看清是哪一条、必要时 `git stash apply` 先落一份再删；" +
      "或请用户确认。",
    gitBranchDelete:
      "[sentinel] `git branch -D` 强删分支：未合并的提交会失去那个分支引用" +
      "（reflog 里还能捞，但不该指望）。先 `git branch --merged` 看它是否已合并；" +
      "或请用户确认。",
    gitForcePush:
      "[sentinel] 强制推送会**重写远端分支历史**，别人的本地副本会与它分叉。" +
      "只是不想覆盖别人的提交时用 `--force-with-lease`；确属 rebase 后的常规强推，" +
      "请用户确认后执行。",
    tfDestroy:
      "[sentinel] `terraform destroy` 会删掉这个 state 里的**全部**资源，" +
      "而且删除顺序由依赖图决定、不可撤销。先 `terraform plan -destroy` 看清会删什么；" +
      "只删一部分用 `-target=`；确实要整体销毁时请用户确认后执行。",
    tfAutoApprove:
      "[sentinel] `-auto-approve` 跳过 terraform 自己那道交互确认 —— " +
      "apply 的后果不再经过任何人过目。先 `terraform plan` 看一遍再决定；" +
      "或去掉该旗标，让 terraform 自己问你。",
    dockerPrune:
      "[sentinel] `docker … prune` 删掉未使用的镜像/容器/卷/网络；`-a`/`--all` " +
      '把"未使用"扩到"没在跑的"（包含别人正在用的镜像层与数据卷）。' +
      "先 `docker system df` 看占用，支持 `--dry-run` 的版本先加它打印一遍；" +
      "或请用户确认。",
    kubectlDelete:
      "[sentinel] `kubectl delete` 删集群对象（Pod/Deployment/PVC/Namespace…），" +
      "删 PVC 与 Namespace 会连带数据。先 `kubectl get <类型> <名字> -o yaml` 看清对象，" +
      "或用 `--dry-run=client` 预演；或请用户确认。",
    dbMigrate:
      "[sentinel] 数据库迁移会改动 schema，而多数迁移不可逆（丢列/丢表尤其）。" +
      "先跑各工具自己的干跑看清将执行的语句：`manage.py migrate --plan`、" +
      "`prisma migrate diff`、`alembic upgrade --sql`、`flyway migrate` 前先 `flyway info`；" +
      "确认前先备份；或请用户确认。",
    blastHead: "[预演] 操作前状态参考 `{command}`（只读）：\n{body}",
    blastEmpty:
      "[预演] `{command}` 没有任何输出 —— 这只说明这条检查命令此刻没有可打印的内容，" +
      "**不能证明原操作不会改动任何东西**。请结合原命令判断。",
    blastClip: "（输出已按上限收紧到 {lines} 行 / {chars} 字符）",
    noVerify:
      "[sentinel] 检测到 git 钩子绕过（--no-verify 及其缩写 -n / core.hooksPath 重定向）。" +
      "它会让提交跳过 pre-commit 质量与安全检查。请移除该旗标正常提交；" +
      "若钩子误报，先修钩子或与用户确认豁免，不要绕过。",
    rmrf:
      "[sentinel] rm -rf 的目标是家目录本身、家目录直接子项、根或上跳路径，会灾难性删除用户数据。" +
      "请在目标项目目录内做相对路径清理（如 rm -rf ./build），或先与用户确认。",
    findDelete:
      "[sentinel] 这条 `find` 的 `-delete` / `-exec rm` 会删除**谓词匹配到的整组文件**，" +
      "而起始路径包住了工作区（或家目录/根）。删除范围不是整棵树，但在执行前无法确认匹配集里有什么；" +
      "请先用同一个 `find` 把 `-delete` 换成 `-print` 审一遍结果，或把范围收窄到具体子目录后再执行。" +
      "确实要删时请让用户确认这次范围。",
    secretDelete:
      "[sentinel] 删除目标是密钥/凭据面（.env、.ssh、私钥、证书等）或 git 元数据（.git）。" +
      "这些内容删除后往往无法从版本控制恢复，密钥还可能已经泄露。" +
      "请确认这是有意清理；需要保留时先备份，或把密钥轮换后再删。",
    secretRead:
      "[sentinel] 这条命令会直接读取密钥/凭据面（.env、.ssh、私钥、证书等）。" +
      "凭据内容一旦进入输出就可能被记录或外传。请确认这是有意读取；" +
      "只想知道有哪些键时也要经过这次确认：这条读取本身不会被当成安全写法。" +
      "把读取范围收窄到非密钥文件，或先由用户决定是否允许这次读取。",
    ghDestroy:
      "[sentinel] 检测到 GitHub 远端破坏操作（删仓库/发布/运行记录、绕过分支保护合并、" +
      "`gh api -X DELETE`）。这类动作不在本地沙箱的管辖内，删除与强合并在远端不可逆。" +
      "请确认目标与影响范围；需要保留时先导出/备份，或改用非破坏性的查询命令。",
    pipeShell:
      '[sentinel] 检测到"下载即执行"管道（curl/wget | sh/bash）。' +
      "远程脚本未审计即执行有任意代码风险。请先下载到本地（curl -O），" +
      "审计内容并经用户确认后再执行。",
    unreadableArguments:
      "[sentinel] 这次工具调用的参数不是可判读的对象，无法核对写入目标与命令；已拒绝。" +
      "请按官方工具的参数形状重试。",
    nestedShellUnconfirmed:
      "[sentinel] 这条命令真正要执行的那段内容**未被检查**：嵌套 shell 的 `-c` 体因引号不闭合被" +
      "截断、套娃层数超出下钻上限（嵌套 `-c` 与 `$( )` 命令替换各自有一道层数界）、" +
      "或命令长度超出可判定上限。" +
      "这不是「已确认危险」也不是「已确认安全」——请勿原样重试，" +
      "把它贴给用户、由用户显式确认后再执行；" +
      '或改写成单层、引号闭合、直白可读的形态（如 bash -c "rm -rf ./build"）后重试。',
    interpreterCode:
      "[sentinel] 段头是非 shell 的解释器，正在执行**代码串**或从 stdin 读代码" +
      "（python -c / python - / python3.14 -c / node -e / perl -e…）。语言层的动作不在命令词法面上，" +
      "沙箱也只管文件效应，无法确认它不会发起网络/进程副作用。" +
      "请把代码写进文件再执行（如 python3 script.py），或把代码贴给用户、由用户显式确认后再执行。",
    composeDownVolumes:
      "[sentinel] `docker compose down -v/--volumes` 会删除 Compose 文件声明的**命名卷**，" +
      "卷里的数据不可撤销。先 `docker compose config --volumes` 看卷清单；需要保留时先备份，" +
      "或去掉 `-v` 只删容器/网络；确实要连卷一起清时请用户确认后执行。",
    secretPath:
      "[sentinel] 编辑目标是密钥/凭据文件（.ssh、私钥、证书、密钥库）。" +
      "凭据面不由模型直接改动；确需变更请让用户在终端手动操作。",
    opaqueTarget:
      "[sentinel] 编辑目标的路径长到无法判定（超出可判定长度上限），既没确认为凭据文件、" +
      "也没确认不是。请勿原样重试，把目标路径贴给用户确认；或改用正常的短路径。",
    applyPatchOpaque:
      "[sentinel] 这次 apply_patch 的补丁目标无法完整核对：补丁为空、语法未被官方解析器接受，" +
      "或涉及的文件数超过本闸门的逐目标预算。凭据路径与先读证据都没有被检查，已拒绝。" +
      "请把改动拆成 edit/write，或把补丁写成合法的 `*** Begin Patch` 语法、减少涉及文件数后重试。",
    writeTargetsOpaque:
      "[sentinel] 这次写调用没有解析出任何可核对的目标：参数里缺少路径，或路径形状不是本闸门认识的。" +
      "凭据路径与先读证据都没有被检查，已拒绝。请按官方工具的参数形状给出明确的 file_path 后重试。",
    declareTail:
      "动手前还需声明：受影响的公共函数/类型/导出、需同步改的测试/文档、以及逐字引用的用户指令原文。\n" +
      "补齐后重试同一编辑即可——门禁核对会话记录，缺哪几项说哪几项。",
    headNewFile: "[fact-gate] 新建文件（没有既有内容可读，但引用面仍须探）：",
    headFirst: "[fact-gate] 编辑前先取证（强校验：补齐才放行，缺一项就一直拒）：",
    confirmedLine: "✓ 已确认：{done}",
    needLabelRefs: "引用探查",
    needLabelTest: "test 层",
    needLabelE2e: "e2e 层",
    needLabelDocs: "文档层",
    listSeparator: "、",
    clauseSeparator: "；",
    hintWrap: "（{hint}）",
    defaultTargetName: "目标文件",
    defaultSearchPath: "项目根",
    probePattern: "{tools} 的 path 指向 `{root}`（祖先目录），pattern/include 含 `{name}`",
    probeStrict:
      "{tools} 的 root 指向 `{root}`（祖先目录），query/fts/vector 含 `{name}`（或目标相对路径）",
    probeStrictIndexed: "（当前目录已有 zg 索引，优先走索引检索）",
    probeStrictNoIndex:
      "（当前目录尚无 zg 索引：检索会回退穷举词法；需要索引检索时先用 zg_index 建索引）",
    gapRefsNever:
      '引用探查（满足任一即计入）：{clauses}，列出所有 import/引用者；无命中写明"无引用"',
    gapRefsToolsEmpty:
      "引用探查：当前没有可计入取证的检索工具——本部署里那几个检索插件一个都不可用。" +
      "装上并启用任一检索插件后重试（或直接问用户怎么办），对 {name} 的引用探查目前无法记录",
    countedToolsEmpty: "当前可用的检索工具",
    gapRefsNarrow:
      "探查作用域不对：你对 {name} 发起的检索只落在**文件自身或兄弟目录**——那只能看到内容，" +
      '看不到"谁引用它"。把 {tools} 的检索起点改指 `{root}` 这类祖先目录，' +
      "签名仍含 `{name}`{hint}",
    gapRefsFailed: "引用探查调用失败（路径不存在？拼错？）：改在 `{root}` 下搜 `{name}`{hint}",
    gapTestBase:
      "test 层触达探查：在 `{root}` 的 tests/|__tests__/|*.test.*|*.spec.* 内搜 `{name}`；" +
      '零命中=确认"无测试触达"{hint}',
    gapTestNarrow:
      "test 层探查落点不对：检索起点需指向 `{root}` 下的 tests/|__tests__/|*.test.*|*.spec.*，" +
      "签名含 `{name}`",
    gapE2e:
      "e2e/集成层触达探查：在 `{root}` 的 e2e/|integration|cypress/|playwright/ 内搜 `{name}`；" +
      '零命中=确认"无此路径"{hint}',
    gapDocs:
      "文档层触达探查：在 `{root}` 的 docs/|*.md|README|CHANGELOG 内搜 `{name}`；" +
      '零命中=确认"文档未提及"{hint}',
    gapNarrowScope: "你此前落在 {paths} 的检索只覆盖局部，看不到引用面",
    gapLayerDir: "层目录：{dir}",
    preflightAttach:
      "[fact-gate] 本次读取的引用面已由插件一并探好，随这条结果一起给你——后续编辑该文件时" +
      "不必再自行检索引用。",
    preflightRefsHead:
      "[引用探查] 起点 `{root}`，扫过 {scanned} 个文件，{hits} 处命中（按目标文件名与其词干匹配）：",
    preflightRefsNone:
      "[引用探查] 起点 `{root}`，扫过 {scanned} 个文件，零命中——即目标没有任何引用者。",
    preflightRefsNonePartial:
      "[引用探查] 起点 `{root}`，只扫过 {scanned} 个文件就在 {limit} 处上限停下，未覆盖整个 " +
      "`{root}`，已扫范围内零命中——这不等于「目标没有任何引用者」。",
    preflightRefsLine: "· {file}:{line}: {text}",
    preflightRefsPartial:
      "注意：遍历在 {limit} 处上限停下，未覆盖整个 `{root}`——以上只是已扫范围内的结论。",
    preflightRefsCapped: "注意：命中已达 {limit} 条上限，以上只是前若干处，不是全部。",
    preflightRefsNoneQuarantined:
      "[引用探查] 起点 `{root}`，扫过 {scanned} 个文件，另有 {count} 个凭据面文件按本包规则未读，" +
      "已读范围内零命中——这不等于「目标没有任何引用者」。",
    preflightRefsNoneUnread:
      "[引用探查] 起点 `{root}`，扫过 {scanned} 个文件，另有 {count} 个文件走到了但没能读正文" +
      "（超大 / 读不动），已读范围内零命中——这不等于「目标没有任何引用者」。",
    preflightRefsQuarantined:
      "注意：本次扫描按本包规则未读 {count} 个凭据面文件，命中面可能不止以上这些。",
    preflightRefsUnread:
      "注意：另有 {count} 个文件走到了但没能读正文（超大 / 读不动），命中面可能不止以上这些。",
    preflightSummary: "sentinel 预检：随本次读取附上目标的引用面",
    noteReadOnly:
      "[档位] 当前是「仅可查看」：文件写入由宿主的只读沙箱统一拒绝，这一层不重复拦写。" +
      "上面那条属于沙箱管不到的面（命令形态、网络/进程、远端状态），所以由本插件补。",
    noteWorkspaceWrite:
      "[档位] 当前是「工作区内修改」：沙箱允许改工作区，但它是路径白名单、**不提供原子性**" +
      "——先落下的删除不会因为后面的越界被拒而回滚，所以「包住可写根」的删除由我们提前拦。",
    noteFullAccess:
      "[档位] 当前是「完全访问」：本档沙箱不拦文件效应，所以写面要靠别处兜。" +
      "这一层只保留少数几条与沙箱无关的确定性硬拦（如灾难删除、下载即执行、绕过 git 钩子），" +
      "其余动作交给下游。灾难删除不具原子性——已经落下的删除不会因为后续越界被拒而回滚。",
    noteFullAccessUnaskable:
      "[档位] 当前是「完全访问」，且这一档问不了：本档沙箱不拦文件效应，除绕过 git 钩子这条" +
      "固定判据外，其余动作一律放行，不弹审批。要恢复逐条询问，请换到能问的档位。",
    noteUnknown:
      "[档位] 认不出宿主的沙箱模式：这个部署没有可约束的执行器、服务形状不符，" +
      "或模式名不在本包认识的集合里（宿主新增了模式）。按最保守口径处置，不假设有沙箱保护。",
    askBlockedGeneric:
      "[档位] 这条本应弹审批问你，但当前档位**不允许询问**（审批策略为 never，宿主会在任何应答者之前" +
      "直接拒绝）。上面若提到「请用户确认」，在本档不可行；剩下的出路只有两条：把动作改写成" +
      "不需要确认的形态（见上面每条给出的做法），或把审批策略改成会询问（或换到会询问的档位）再执行" +
      "——请不要再原样重试这一类命令。",
  },
  en: {
    fixBypassFlag:
      "These are the offending flag(s): {values}. Remove them from the command and retry the same " +
      "operation (when one of them sits inside a short flag cluster, drop **that letter** — the " +
      "other letters are real flags, don't delete them too).",
    fixDisasterTarget:
      "These targets triggered the disaster rule: {values}. Replace **them** with " +
      "project-relative paths (e.g. ./build) and retry; the command's other targets are safe " +
      "and need no change.",
    gitResetHard:
      "[sentinel] `git reset --hard` discards **every uncommitted change** in the working " +
      "tree and the index (untracked files stay), and it cannot be undone; with `<ref>` it also " +
      "moves the current branch to that commit and rolls the working tree back with it. Stash " +
      "first (`git stash push -u`, recover with `git stash pop`) and then reset; when the reset " +
      "really is wanted, ask the user — approval runs it.",
    gitCheckoutDiscard:
      "[sentinel] This `git checkout` **discards** the uncommitted changes of the paths after " +
      "`--`. Look first with `git diff <path>`, or keep a copy with `git stash push <path>`; " +
      "asking the user works too.",
    gitRestoreDiscard:
      "[sentinel] `git restore` puts working-tree files back to the HEAD/index version — " +
      "**the current changes are gone**. To only unstage without touching the working tree, use " +
      "`--staged` alone (that form keeps content); to discard content, look with " +
      "`git stash push` / `git diff` first, or ask the user.",
    gitCleanForce:
      "[sentinel] `git clean -f` deletes untracked files; with `-x` it also deletes what " +
      "`.gitignore` covers. Run `git clean -nd` first (`-n` prints the list without deleting), " +
      "or ask the user.",
    gitStashDrop:
      "[sentinel] `git stash drop`/`clear` throws stash entries away for good — there is no " +
      "trash bin. Check `git stash list` to see which one it is, land a copy with " +
      "`git stash apply` when in doubt, or ask the user.",
    gitBranchDelete:
      "[sentinel] `git branch -D` force-deletes a branch: unmerged commits lose that " +
      "reference (reflog can still find them, but do not count on it). Check " +
      "`git branch --merged` first, or ask the user.",
    gitForcePush:
      "[sentinel] A force push **rewrites the remote branch history**, so everyone else's " +
      "local copy diverges from it. Use `--force-with-lease` when the point is merely not to " +
      "clobber others' commits; for a plain post-rebase force push, ask the user first.",
    tfDestroy:
      "[sentinel] `terraform destroy` deletes **every** resource in this state, in " +
      "dependency-graph order, and it cannot be undone. Look first with " +
      "`terraform plan -destroy`; narrow it with `-target=`; ask the user before destroying " +
      "the whole thing.",
    tfAutoApprove:
      "[sentinel] `-auto-approve` skips terraform's own interactive confirmation — the " +
      "consequences of the apply pass nobody's eyes. Run `terraform plan` first, or drop the " +
      "flag and let terraform ask you.",
    dockerPrune:
      "[sentinel] `docker … prune` deletes unused images/containers/volumes/networks; " +
      '`-a`/`--all` widens "unused" to "not currently running" (which includes image layers ' +
      "and volumes someone else is using). Check `docker system df` first, add `--dry-run` on " +
      "versions that support it, or ask the user.",
    kubectlDelete:
      "[sentinel] `kubectl delete` removes cluster objects (Pod/Deployment/PVC/Namespace…), " +
      "and deleting a PVC or a Namespace takes data with it. Look first with " +
      "`kubectl get <kind> <name> -o yaml`, rehearse with `--dry-run=client`, or ask the user.",
    dbMigrate:
      "[sentinel] A database migration changes the schema, and most migrations are " +
      "irreversible (dropped columns and tables especially). Run the tool's own dry run to see " +
      "the statements first: `manage.py migrate --plan`, `prisma migrate diff`, " +
      "`alembic upgrade --sql`, `flyway info` before `flyway migrate`. Back up before " +
      "confirming, or ask the user.",
    blastHead: "[rehearsal] Pre-operation state reference `{command}` (read-only):\n{body}",
    blastEmpty:
      "[rehearsal] `{command}` printed nothing — this only means the probe had nothing to print " +
      "right now; **it does not prove the original action changes nothing**. Judge it against " +
      "the original command.",
    blastClip: "(output clipped to the {lines}-line / {chars}-character cap)",
    noVerify:
      "[sentinel] Git hook bypass detected (--no-verify, its abbreviations, or a " +
      "core.hooksPath redirect). It makes the commit skip the pre-commit quality and security " +
      "checks. Drop the flag and commit normally; if a hook cries wolf, fix the hook or agree an " +
      "exemption with the user instead of bypassing it.",
    rmrf:
      "[sentinel] The target of this rm -rf is the home directory itself, a direct child of it, / or an upward path — it " +
      "would delete user data catastrophically. Clean up with relative paths inside the target " +
      "project (e.g. rm -rf ./build), or confirm with the user first.",
    findDelete:
      "[sentinel] This `find` `-delete` / `-exec rm` removes the **whole set matched by the " +
      "predicates**, and the starting path encloses the workspace (or the home directory / root). " +
      "It is not a whole-tree delete, but what the match set contains cannot be confirmed before " +
      "execution. Run the same `find` with `-print` instead of `-delete` to inspect the matches, " +
      "or narrow the starting path to a specific subdirectory first. Have the user confirm the " +
      "scope before deleting.",
    secretDelete:
      "[sentinel] The delete target is credential material (.env, .ssh, private keys, " +
      "certificates, …) or git metadata (.git). Deleting these is often unrecoverable from version " +
      "control, and keys may already be exposed. Confirm this is intentional; back up what you " +
      "need to keep, or rotate the keys before deleting.",
    secretRead:
      "[sentinel] This command reads credential material directly (.env, .ssh, private keys, " +
      "certificates, …). Once credential contents reach the output they can be logged or leaked. " +
      "Confirm this is intentional; a key-name-only form still needs this confirmation, so do not " +
      "treat it as a safe rewrite. Narrow the read to non-secret files, or let the user decide " +
      "whether to allow this read.",
    ghDestroy:
      "[sentinel] A destructive GitHub remote operation was detected (deleting a repo, " +
      "release, or run; merging past branch protection; `gh api -X DELETE`). The local sandbox " +
      "does not govern the network, and remote deletion or admin merges are irreversible. " +
      "Confirm the target and blast radius; export/back up first, or use a non-destructive query.",
    pipeShell:
      "[sentinel] Download-and-run pipe detected (curl/wget | sh/bash). Running a remote " +
      "script without auditing it means arbitrary code. Download it first (curl -O), audit the " +
      "content, and execute only after the user confirms.",
    unreadableArguments:
      "[sentinel] The arguments of this tool call are not a readable object, so the written " +
      "target and the command cannot be checked; the call is refused. Retry with the official " +
      "argument shape of the tool.",
    nestedShellUnconfirmed:
      "[sentinel] The part this command actually executes was never inspected: the `-c` body " +
      "of a nested shell was truncated by unbalanced quotes, the nesting went past the drill-down " +
      "limit (nested `-c` bodies and `$( )` substitutions each carry their own depth cap), or the " +
      "command is longer than the judgeable limit. This is neither 'confirmed dangerous' nor " +
      "'confirmed safe' — do not retry it verbatim. Paste it to the user and run it only after " +
      'they explicitly confirm; or rewrite it as one plain, quote-balanced layer (e.g. bash -c "rm -rf ./build") and retry.',
    interpreterCode:
      "[sentinel] The segment head is a non-shell interpreter running a **code string** or " +
      "reading code from stdin (python -c / python - / python3.14 -c / node -e / perl -e, …). " +
      "What that language does is not visible at the command-lexer level, and the sandbox only " +
      "governs file effects, so it cannot be cleared of network/process side effects. Put the code " +
      "in a file and run it (e.g. python3 script.py), or paste it to the user and run it only after " +
      "they explicitly confirm.",
    composeDownVolumes:
      "[sentinel] `docker compose down -v/--volumes` removes the **named volumes** declared in " +
      "the Compose file; the data in them cannot be undone. Run `docker compose config --volumes` " +
      "to list them first; back up anything to keep, or drop `-v` to remove only containers and " +
      "networks. If the volumes really should go, ask the user to confirm first.",
    secretPath:
      "[sentinel] The edit target is a secret/credential file (.ssh, private keys, " +
      "certificates, keystores). Credentials are not edited by the model; when one really must " +
      "change, have the user do it by hand in a terminal.",
    opaqueTarget:
      "[sentinel] The edit target path is too long to judge (past the judgeable length limit): " +
      "it is neither confirmed nor cleared as a credential file. Do not retry it verbatim — paste " +
      "the path to the user to confirm, or use a normal short path.",
    applyPatchOpaque:
      "[sentinel] The targets of this apply_patch call cannot be checked completely: the patch " +
      "is empty, the official parser rejected its syntax, or it names more files than this gate's " +
      "per-target budget. Credential paths and read-before-edit evidence were not checked, so the " +
      "call is denied. Split the change into edit/write calls, or use valid `*** Begin Patch` " +
      "syntax with fewer files and retry.",
    writeTargetsOpaque:
      "[sentinel] This write call named no target this gate could check: the arguments carry no " +
      "path, or the path shape is not one this gate recognizes. Credential paths and read-before-" +
      "edit evidence were not checked, so the call is denied. Use the official tool argument shape " +
      "with an explicit file_path and retry.",
    declareTail:
      "Before editing, also declare: the public functions/types/exports affected, the tests/docs " +
      "that must be updated in lockstep, and the user's instruction quoted verbatim.\nRetry the " +
      "same edit once those are in place — the gate checks the session record and names exactly " +
      "what is still missing.",
    headNewFile:
      "[fact-gate] New files (nothing existing to read, but the reference surface still has to " +
      "be probed):",
    headFirst:
      "[fact-gate] Gather the facts before editing (strict: allowed only when complete, denied " +
      "while any item is missing):",
    confirmedLine: "✓ confirmed: {done}",
    needLabelRefs: "references",
    needLabelTest: "test layer",
    needLabelE2e: "e2e layer",
    needLabelDocs: "docs layer",
    listSeparator: ", ",
    clauseSeparator: "; ",
    hintWrap: " ({hint})",
    defaultTargetName: "the target file",
    defaultSearchPath: "the project root",
    probePattern:
      "point the path of {tools} at `{root}` (an ancestor directory) and put `{name}` in " +
      "pattern/include",
    probeStrict:
      "point the root of {tools} at `{root}` (an ancestor directory) and put `{name}` (or the " +
      "target's relative path) in query/fts/vector",
    probeStrictIndexed: " (a zg index exists for this workspace — prefer indexed search)",
    probeStrictNoIndex:
      " (no zg index in this workspace yet: search falls back to exhaustive lexical mode; " +
      "run zg_index first if indexed search is wanted)",
    gapRefsNever:
      "Reference probe (any one of these counts): {clauses} — then list every importer/" +
      'referrer; on zero hits, state "no references"',
    gapRefsToolsEmpty:
      "Reference probe: no search tool currently counts towards evidence — none of the search " +
      "plugins this deployment knows about are available. Install and enable one, then retry (or " +
      "ask the user what to do); a reference probe of {name} cannot be credited right now",
    countedToolsEmpty: "the search tools currently available",
    gapRefsNarrow:
      "Wrong scope: the searches you ran for {name} only landed on **the file itself or a " +
      "sibling directory** — that shows content, not who references it. Point the search root of " +
      "{tools} at an ancestor directory such as `{root}` and keep `{name}` in the signature{hint}",
    gapRefsFailed:
      "The reference probe failed (path does not exist? typo?): search for `{name}` under " +
      "`{root}` instead{hint}",
    gapTestBase:
      "Test-layer probe: search `{name}` inside the tests/|__tests__/|*.test.*|*.spec.* of " +
      '`{root}`; zero hits = confirm "no test touches it"{hint}',
    gapTestNarrow:
      "The test-layer probe landed in the wrong place: the search root has to point at the " +
      "tests/|__tests__/|*.test.*|*.spec.* under `{root}`, with `{name}` in the signature",
    gapE2e:
      "E2E/integration-layer probe: search `{name}` inside the e2e/|integration|cypress/|" +
      'playwright/ of `{root}`; zero hits = confirm "no such path"{hint}',
    gapDocs:
      "Docs-layer probe: search `{name}` inside the docs/|*.md|README|CHANGELOG of `{root}`; " +
      'zero hits = confirm "the docs never mention it"{hint}',
    gapNarrowScope:
      "Your earlier searches only covered {paths}, which cannot show the reference surface",
    gapLayerDir: "layer directory: {dir}",
    preflightAttach:
      "[fact-gate] The plugin has probed the reference surface for the file you just read and " +
      "attaches it to this result — you will not need to search for references again before " +
      "editing it.",
    preflightRefsHead:
      "[reference probe] root `{root}`, {scanned} file(s) scanned, {hits} hit(s) (matched " +
      "against the target's file name and stems):",
    preflightRefsNone:
      "[reference probe] root `{root}`, {scanned} file(s) scanned, zero hits — i.e. nothing " +
      "references the target.",
    preflightRefsNonePartial:
      "[reference probe] root `{root}`, the walk stopped at its {limit} budget after only " +
      "{scanned} file(s) and did not cover all of `{root}`; there were zero hits among what was " +
      "scanned — which does not mean nothing references the target.",
    preflightRefsLine: "· {file}:{line}: {text}",
    preflightRefsPartial:
      "Note: the walk stopped at its {limit} budget and did not cover all of `{root}` — the " +
      "above only describes what was scanned.",
    preflightRefsCapped:
      "Note: the hit list reached its {limit}-entry cap; the lines above are not all of them.",
    preflightRefsNoneQuarantined:
      "[reference probe] root `{root}`, {scanned} file(s) scanned; {count} credential-path " +
      "file(s) were deliberately not read, and there were zero hits among what was read — which " +
      "does not mean nothing references the target.",
    preflightRefsNoneUnread:
      "[reference probe] root `{root}`, {scanned} file(s) scanned; {count} file(s) were reached " +
      "but their text could not be read (too large / unreadable), and there were zero hits among " +
      "what was read — which does not mean nothing references the target.",
    preflightRefsQuarantined:
      "Note: this scan skipped {count} credential-path file(s) by design, so the surface above " +
      "may not list every reference.",
    preflightRefsUnread:
      "Note: {count} more file(s) were reached but their text could not be read (too large or " +
      "unreadable), so the surface above may not list every reference.",
    preflightSummary: "sentinel preflight: reference surface attached to this read result",
    noteReadOnly:
      '[mode] This is "read-only": the host\'s read-only sandbox refuses every file write, so this ' +
      "layer does not re-block writes. The rule above covers a face the sandbox cannot reach " +
      "(command shape, network / process, remote state), which is why this package still judges it.",
    noteWorkspaceWrite:
      '[mode] This is "workspace-write": the sandbox permits writing inside the workspace, but it ' +
      "is a path allow-list and provides **no atomicity** - a deletion that already happened is not " +
      "rolled back because a later part was refused outside the boundary. So a deletion that " +
      "encloses a writable root is stopped here first.",
    noteFullAccess:
      "[mode] This is full access: this mode's sandbox does not restrict file effects, so the " +
      "write surface has to be caught elsewhere. This layer keeps only a few deterministic hard " +
      "stops that have nothing to do with the sandbox (catastrophic deletion, " +
      "download-and-execute, bypassing git hooks); everything else is left to the downstream. " +
      "A catastrophic deletion is not atomic: removals already made are not rolled back when a " +
      "later part is refused outside the boundary.",
    noteFullAccessUnaskable:
      "[mode] This is full access and this profile cannot ask: the mode's sandbox does not " +
      "restrict file effects, and apart from the fixed git-hook bypass rule everything is let " +
      "through without an approval prompt. Switch to a mode that can ask to restore per-rule prompts.",
    noteUnknown:
      "[mode] The host's sandbox mode is unrecognised: this deployment has no confining executor, " +
      "the service shape differs, or the mode name is outside the set this package knows (the host " +
      "added one). The conservative column applies and no sandbox is assumed to be backing this " +
      "layer.",
    askBlockedGeneric:
      "[mode] This should have prompted the user, but the current preset does **not allow asking** " +
      "(the approval policy is never, so the host rejects before any answerer runs). If the text " +
      "above suggests confirming with the user, that route is unavailable here; only two remain: " +
      "rewrite the action into a form that needs no confirmation (see the guidance above for each " +
      "rule), or change the approval policy to one that asks (or switch to a preset that asks) " +
      "before running it - do not retry this kind of command verbatim.",
  },
};

/**
 * 一条 `Fix` 渲染成**单独一行**（宿主把它接在拒绝理由之后）。
 *
 * 「角色 → 用哪句模板」这张表收在中间这个模块里，而不是调用点（host）：角色集定义在
 * `lib/guard/fix.ts`（`danger-rules` 再导出），用 `Record<FixRole, …>` 写全之后，新增角色会在这里产生编译错误。
 *
 * `offending` 恒非空：lib 侧各产出点都在组装前判过长度（空名单交出的是
 * "没有 fix"，不是"有 fix 但没内容"）。
 */
const FIX_TEMPLATE_OF: Readonly<Record<FixRole, (messages: DangerGuardMessages) => string>> = {
  bypassFlag: (messages) => messages.fixBypassFlag,
  disasterTarget: (messages) => messages.fixDisasterTarget,
};

export function renderFix(fix: Fix, messages: DangerGuardMessages): string {
  return fillTemplate(FIX_TEMPLATE_OF[fix.role](messages), {
    values: fix.offending.join(messages.listSeparator),
  });
}
