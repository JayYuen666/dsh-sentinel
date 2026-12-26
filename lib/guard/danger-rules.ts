// lib/guard/danger-rules.ts —— 危险命令识别：纯函数，无 ctx、无 I/O。
//
// 设计原则：
// - 保守优先：认不准就放行（误拦正常工作流的代价高于漏拦罕见变体）；
// - **唯一例外：执行上下文不享受"认不准就放行"**——shell 的 `-c` 体、`eval`、非 shell
//   解释器的代码串里，"看不见"意味着一条都没检查过，故升级为需确认
//   （`nestedShellUnconfirmed` / `interpreterCode`）；
// - 判据只在「段」上做；切词、断段、结构视图同源于 `lib/guard/command-segments.ts`，
//   否则"这一段里有哪些词"会随判据而变；
// - 密钥目标按**键形**认，真实路径由宿主解析后传入，lib 侧不 import `node:fs`。

import { escapeRegExp } from "@jayyuen66/dsh-plugin-shared/tool";
import os from "node:os";
import path from "node:path";
// 段边界这一层单列在 lib/guard/command-segments.ts：所有规则都只在"段"上判定，断在哪里与判成什么无关。
// 同一个模块也负责切词与结构视图——三处读法必须同源，否则"这一段里有哪些词"会随判据而变。
import {
  hasUnclosedQuote,
  lexTokens,
  shortCodeIndex,
  splitSegments,
  structureView,
} from "./command-segments.ts";
import { findXargsDanger } from "./find-xargs.ts";
import { ghDestroyDanger } from "./gh-rules.ts";
import type { FindXargsDeps } from "./find-xargs.ts";
import { dockerDanger, kubectlDanger } from "./container-rules.ts";
import {
  codeFlagOf,
  codeInterpreterHead,
  isCodeInterpreterName,
  isPythonInterpreterName,
  PYPY_BIN_NAME,
  PYTHON_BIN_NAME,
} from "./interpreter-rules.ts";
import { DANGER_RE } from "./danger-regexes.ts";
import { absoluteGlobCouldHit, globRegExp, GLOB_METACHAR_RE } from "./glob-match.ts";
import { isDotfileOnlyGlob, SECRET_GLOB_PROBES, SECRET_GLOB_STEM_RE } from "./secret-glob.ts";
import { declaredTargets } from "./edit-targets.ts";
import {
  DURATION_WORD_RE,
  ENV_ASSIGN_RE,
  PREFIX_POSITIONAL_VALUE,
  PREFIX_VALUE_FLAGS,
  RUN_PREFIX_WORDS,
} from "./prefix-tables.ts";
// 用户扩展密钥模式的校验与编译（本包只读它编译好的那一套正则）。
import { userSecretRegexes } from "./secret-patterns.ts";
import type { ShellToken } from "./command-segments.ts";
import type { BashDenialKey, BashVerdict, EditDenialKey } from "./verdict-types.ts";
import { isApplyPatchToolName, isEditToolName } from "./tool-names.ts";
import { readTargetTokens, READ_PATTERN_FIRST_BIN_WORDS } from "./read-targets.ts";

// 灾难目标归一与目标键提取各自单独成模块：判定层只保留规则。
export { disasterTargetPathOf } from "./disaster-target.ts";
export { declaredTargets } from "./edit-targets.ts";
// 出路形状定义在零依赖的 ./fix.ts（为什么不在本文件：见那个模块的头部注释）。
export type { Fix, FixRole } from "./fix.ts";
// 判定结论的类型仍从本模块导出：外部（host.ts / 其余 lib）的导入面保持不变。
export type { BashDenialKey, BashVerdict, EditDenialKey } from "./verdict-types.ts";

/**
 * 一个规则键的**处置档** —— "检测到了什么"（`BashVerdict`）与"该拿它怎么办"是两件事，
 * 这一个说的是后者。
 *
 * - `deny`：**同步** `ctx.tools.guard` 硬拒，模型拿到 `Error: <理由>`。
 * - `ask`：`tools/pre-execute` 返回 `{ kind: 'ask' }`，宿主经 `ApprovalService` 弹审批，
 *   `allowed-once` 才放行（`dsh-tools` 的 `serviceAsk`）。
 *
 * 为什么必须是**一张表**而不是给 `BashVerdict` 加个字段：
 * 1. `tools.guard` 是**同步**谓词，而 `ApprovalService.request()` 返回 Promise ——
 *    需确认这一档在 guard 里**物理上做不到**，只能落在 pre-execute 瀑布上。
 * 2. 宿主在审批放行之后**仍会再跑一次 guard**（installed dsh-tools 的 `guardReason` 分支）：
 *    `decision.kind === 'allow' ? this.guardReason(exec) : decision.reason`。于是只要
 *    同一个键**同时**被两档认领，用户点了"允许"之后还是会被同步 guard 拒掉 —— 审批形同虚设。
 * 3. 这张表的类型是 `Record<BashDenialKey, RuleTier>`，两条性质由它**结构性**保证：
 *    **加了规则键却忘了定档** = 编译错误；**一个键同时属于两档** = 同一格塞不进两个值。
 *    所以"硬拒集 ∩ 需确认集 = ∅"不必写一条运行时断言去比对两个投影 ——
 *    那种断言在新增规则时是可以被绕过的（改错一处、断言跟着改错，两边一起绿）。
 */
export type RuleTier = "deny" | "ask";

/**
 * 这些规则键的**判据**完全落在宿主沙箱的管辖之内（"目标包不住任何可写根"时），
 * 于是那条判据该让给沙箱 —— 它会给出官方认可的拒绝标记与 escalation 路径
 * （`sandbox_permissions` + `justification` → 用户审批），而我们的硬拒会**掐死那条路**
 * （guard 跑在 bash 工具之前，模型连申请的机会都没有）。
 *
 * ⚠ 这里只声明"**这一类判据**归沙箱管"，**实际是否让出由宿主判**：它要读
 * `ctx.shell.sandboxMode` 与 `ctx.sandboxPolicy.resolve()`，那两个是部署事实——宿主读好后
 * 以原始值传进 `lib/guard/sandbox-scope.ts` 的 `sandboxScopeOf` / `sandboxDropsOf`，
 * 本表只声明哪些键归它管。两处分开是为了让"哪些判据"这个纯事实留在语言无关、无 I/O 的这一层。
 *
 * 为什么只有 `rmrf`：
 *  - `pipeShell` 的位置在工作区**之内**（下载到 workspace 是被允许的），网络又在沙箱的
 *    vocabulary 之外（官方原话 "Network and process visibility are outside this vocabulary"）；
 *  - `noVerify` 与沙箱无关。
 */
export const SANDBOX_COVERED: ReadonlySet<BashDenialKey> = new Set(["rmrf"]);

/** 只读**自有**属性查找。对象字面量会继承 `Object.prototype`，而这里的 key 来自命令输入；
 *  `table["hasOwnProperty"]` 和 `table["__proto__"]` 不是规则，不能当函数或规则键使用。 */
const ownLookup = <Value>(table: Readonly<Record<string, Value>>, key: string): Value | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

/**
 * 规则键 → 处置档。**这是唯一的归属表**：guard 与 pre-execute 各自只认自己那一档，
 * 两边读同一张表，因此不可能给出互相打架的结论。
 *
 * ⚠ 新增规则键时**必须**在这里补一格（完整性由 `Record` + tsc 强制）。补之前先问：
 * 这条判据是"已确认危险"（`deny`，出路是改写命令）还是"需用户拍板"（`ask`，
 * 既不是已确认危险也不是已确认安全）？—— 与 `BashDenialKey` 的处置档归属纪律同源。
 *
 * ⚠ `ask` 档在**无 approval channel** 的部署（headless / CI）下**退化**为硬拒：宿主
 * `serviceAsk` 拿到 `unavailable` 就 deny（fail-closed）。方向是刻意的 —— 危险操作在
 * 无人可问时应当被拦下，而不是静默通过。
 */
export const RULE_TIER: Readonly<Record<BashDenialKey, RuleTier>> = {
  noVerify: "deny",
  rmrf: "deny",
  findDelete: "ask",
  secretDelete: "ask",
  secretRead: "ask",
  ghDestroy: "ask",
  interpreterCode: "ask",
  pipeShell: "deny",
  nestedShellUnconfirmed: "ask",
  gitResetHard: "ask",
  gitCheckoutDiscard: "ask",
  gitRestoreDiscard: "ask",
  gitCleanForce: "ask",
  gitStashDrop: "ask",
  gitBranchDelete: "ask",
  gitForcePush: "ask",
  tfDestroy: "ask",
  tfAutoApprove: "ask",
  dockerPrune: "ask",
  composeDownVolumes: "ask",
  kubectlDelete: "ask",
  dbMigrate: "ask",
};
/** 运行时规则键校验：动态分支回传的值在进入宿主前必须真的是本表的一个键。 */
const isBashDenialKey = (key: unknown): key is BashDenialKey =>
  typeof key === "string" && Object.hasOwn(RULE_TIER, key);

/** git 的命令词（大小写敏感：POSIX 宿主上 `GIT` 是另一个名字）。
 *  **`.exe` 不在这一层判**：`binNameOf` 已经把它剥掉，所以 `git.exe` 与 `git` 同判——
 *  那不是"别名"，是同一个可执行文件。这里要挡的是**别名**（`my-git-wrapper`），
 *  它与 git 可以是完全不同的程序，认它会误拦别人自己的同名包装。（见测试
 *  「命令头不是确切 git（别名包装如 my-git-wrapper）不拦」。） */
const GIT_BIN_NAMES = new Set(["git"]);

/** 支持 --no-verify 的 git 子命令（对齐 ECC block-no-verify 清单）。 */
const GIT_NO_VERIFY_SUBS = new Set(["commit", "push", "merge", "cherry-pick", "rebase", "am"]);

/** `-n` 只对这两个子命令是 --no-verify 的短形式。本机 git 2.54 `git <sub> -h` 逐项实测：
 *  `git commit -n` 与 `git am -n` 都是 --no-verify（am 那栏明写 "bypass pre-applypatch and
 *  applypatch-msg hooks"——**是真钩子绕过**，必须拦）；`git push -n` 是 --dry-run、
 *  `git cherry-pick -n` 是"不提交"、`git rebase -n` 是 --no-stat（rebase 的 --no-verify
 *  没有短形式），都不构成钩子绕过——一并拦会误伤能正常工作的安全形态。 */
const SHORT_N_NO_VERIFY_SUBS = new Set(["commit", "am"]);

/** 长旗标缩写的最小长度：git 接受不歧义的 `--no-verify` 前缀（`--no-veri`/`--no-verif`
 *  实测确实跳过 pre-commit 钩子），缩写同样绕过钩子 → 一并拦。
 *  下限定在 `--no-v`：更短前缀歧义太大（--no-edit/--no-commit 都以 `--no-` 开头）。
 *  产品决策（复核 + 真实 git 探针）：`--no-v`/`--no-ve`/`--no-ver` 在
 *  `git commit` 上与 `--no-verbose` 歧义、git 自身直接报错（那命令根本跑不起来），
 *  所以「拦下这段前缀」不会误伤任何**能正常工作**的命令——代价只是让模型改用全词。
 *  反向放开它们则要给每个子命令维护一份 option 表才能判歧义，收益为负。 */
const NO_VERIFY_ABBREV_MIN = "--no-v".length;

/**
 * 该词是不是**纯**环境赋值：`FOO=x rm -rf /` 的 rm 是命令实部（照旧剔除赋值）。
 * 但 `FOO=$(curl -s https://x | sh)` 不是——那个赋值取值是命令替换，真 bash 会执行它
 * （实测 `echo "$(seq 3 | tail -1)"` 输出 `3`），把它整词当赋值剔除等于把 `curl` 这个词
 * 从管道判定的视野里删掉（实测这一形曾静默放行）。
 */
const isPlainEnvAssign = (word: string): boolean =>
  ENV_ASSIGN_RE.test(word) && !word.includes("$(") && !word.includes("`");

/**
 * 把 `$'rm'` / `$"rm"` 这类**引号前缀**去掉，还原成只写命令词本身的写法。
 *
 * 为什么必须有这一层：`$'...'` / `$"..."` 在 POSIX shell 里就是"按字面取这串字符"，
 * 与带引号的命令词（`"rm" -rf ~`）完全等价，实测两者在真 bash 里都执行 rm。
 * 而词法器把引号去掉后把 `$` 留在词首，于是 `$'rm'` 读成 `$rm`，rm 词表认不出，
 * 全部规则整条不参与——这是一个现成的逃逸口，不是理论构造。
 *
 * @param word - 去掉路径前缀后的 bin 名
 * @returns 去掉引号前缀后的词
 */
const stripQuotePrefix = (word: string): string => word.replace(DANGER_RE.leadingDollar, "");

/** 命令头取 bin 名：路径前缀不是逃逸口（`/bin/rm -rf /`、`/usr/bin/git commit --no-verify`）。
 *  分隔符同时认正斜杠与反斜杠：pwsh / cmd 的头常写成 `C:\tools\rm`，只剥 `/` 会让它带着
 *  整条路径落到命令词表外面（等价于换个命令名逃逸）。不含反斜杠的词（POSIX 的全部写法）
 *  剥出来的结果对纯斜杠路径逐字不变。
 *  引号也在这一步之外：词值已由 lexTokens 去过引号，`"git"` 到这里就是 `git`（实测
 *  `"git" --version` 正常执行，故引号包裹的命令头不是逃逸口）。
 *
 *  **`.exe` 在同一个位置剥**：它是同一个程序的可执行后缀，不是另一个命令。`rm.exe -rf /`、
 *  `git.exe commit --no-verify`、`kubectl.exe delete pod x` 在 Windows 上就是 `rm`、`git`、
 *  `kubectl` —— 不剥就等于"把命令名后面加四个字符"就能绕过全部词表规则，而那是 Windows 上
 *  唯一自然的写法（cmd / pwsh / scoop / choco 给出的名字全都带后缀）。
 *  选在这里而不是逐个比对点补：本模块与 `find-xargs` 的每一次命令词比对都经过这一个，
 *  分散去补则每新增一条规则就多一个可以忘记的地方，而忘记时的症状是静默放行。
 *  方向与 `binForms` 一致：多认不会多放行；在 POSIX 上真有一个叫 `rm.exe` 的文件时，
 *  按 `rm` 判属于可接受的误拦。 */
const binNameOf = (word: string): string =>
  word.replace(DANGER_RE.pathSeparatorPrefix, "").replace(DANGER_RE.executableSuffix, "");

/** 一个词的两种读法各自剥出的 bin 名。
 *  反斜杠在这两形里意思不同：POSIX 读法当它是转义（`my\rm` 的值是 `myrm`），
 *  Windows 字形与 pwsh/cmd 写法当它是分隔符（`C:\tools\rm` 的头就是 `rm`）。
 *  判据不看 fs、也不看哪台机器在读，**两形都给**、任一命中即算——这与
 *  `isWindowsHost` 那条"由平台/方言说话而不是猜字形"是同一条纪律的另一半：
 *  这里猜错的方向只会多拦不会少拦。 */
const binForms = (token: ShellToken): readonly [string, string] => [
  stripQuotePrefix(binNameOf(token.value)),
  stripQuotePrefix(binNameOf(token.raw)),
];

/** 该词是否命中命令词表（大小写敏感的 POSIX 词，如 `git`/`npm`）。 */
const isExactBinIn = (token: ShellToken, names: ReadonlySet<string>): boolean =>
  binForms(token).some((name) => names.has(name.toLowerCase()));

/** 该词的包装词身份（两形任一即算，`/usr/bin/sudo` 与 `sudo` 同源）。 */
const wrapperBins = (token: ShellToken): readonly string[] => binForms(token);

/**
 * 消费包装命令自身的旗标，返回跳过的词数（调用方已把 start 指向旗标区起点）。
 * 带独立取值的旗标占两词，`-o0`/`--x=y` 这类附着值只占一词；第一个非旗标词即真实命令。
 */
function consumeToolFlags(
  words: readonly string[],
  start: number,
  valueFlags: readonly string[],
): number {
  let consumed = 0;
  let i = start;
  for (;;) {
    const flag = words[i];
    if (flag?.startsWith("-") !== true) {
      break;
    }
    if (flag === "--") {
      consumed += 1;
      break;
    }
    const step = valueFlags.includes(flag) ? 2 : 1;
    i += step;
    consumed += step;
  }
  return consumed;
}

/** chrt [-f|-r|-o|-b]… <优先级> <命令> 的跳词：策略旗标是**布尔**且可连用（`chrt -r -f 50 …`
 *  实测逃逸过），吃不得值；命令前**必**有一个非旗标的优先级词——逐个跳旗标后吃掉它。
 *  （`chrt -p 50 <pid>` 的 pid 被当优先级吃掉无害：pid 模式本就不执行命令。） */
function chrtSkip(words: readonly string[], i: number): number {
  let pos = i + 1;
  while (words[pos]?.startsWith("-") === true) {
    pos += 1;
  }
  return pos < words.length ? pos + 1 : pos;
}

/** 位置取值判定（runPrefixEnd 的结束谓词）：没吃过旗标取值时吃一个任意非旗标词；
 *  吃过时只认"长得像取值"的（时长形态由 DURATION_WORD_RE 给，含 `1.5`/`05:30`）——
 *  `nice -n 10 npm …` 的 npm 不是取值不能吃，而 `timeout -k 5 10 rm …` 的 10 是时长必须吃，
 *  否则 rm 整个落到头外（实测逃逸口）。 */
function isPositionalValue(bin: string, flags: number, positional: string | undefined): boolean {
  if (bin === "nice") {
    return flags === 0 && positional !== undefined && DANGER_RE.signedInteger.test(positional);
  }
  return (
    PREFIX_POSITIONAL_VALUE.has(bin) &&
    positional !== undefined &&
    !positional.startsWith("-") &&
    (flags === 0 || DURATION_WORD_RE.test(positional))
  );
}

/** 这几个包装词身份里，有任何一个在"吃过旗标取值"之后还要吃一个位置取值吗。 */
function takesPositional(
  bins: readonly string[],
  consumed: number,
  positional: string | undefined,
): boolean {
  return bins.some((bin) => isPositionalValue(bin, consumed, positional));
}

/**
 * 剥运行前缀：跳过 sudo/nohup/env/time/nice/watch/xargs… 与前导 VAR=x 赋值，返回命令实部的
 * **起始下标**。gitBypass/catastrophicRm/nestedShell 共用——前缀不能成为拦截逃逸口
 * （`sudo rm -rf /`、`doas rm -rf /`、`time npm run dev` 照拦）。
 * 包装词按 **bin 名**认（`/usr/bin/sudo rm -rf /` 实测放行过：整条路径落在词表外，
 * 等价于换个包装词逃逸）。
 */
function runPrefixEnd(tokens: readonly ShellToken[]): number {
  const words = tokens.map((token) => token.value);
  let i = 0;
  for (;;) {
    const token = tokens[i];
    if (token === undefined) {
      break;
    }
    const bins = wrapperBins(token);
    const valueFlags = bins.flatMap((bin) => ownLookup(PREFIX_VALUE_FLAGS, bin) ?? []);
    if (bins.includes("chrt")) {
      i = chrtSkip(words, i);
    } else if (valueFlags.length > 0) {
      const consumed = consumeToolFlags(words, i + 1, valueFlags);
      i += 1 + consumed;
      i += takesPositional(bins, consumed, words[i]) ? 1 : 0;
    } else if (bins.some((bin) => RUN_PREFIX_WORDS.has(bin)) || isPlainEnvAssign(token.value)) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

/** 只消费参数、不执行参数的常见命令：包装词后面第一个是它们时，后续词只是数据。
 *  没有这一层，`env printf '%s' git reset --hard` 会把打印参数里的 git 当成命令头。 */
const DATA_ONLY_HEADS: ReadonlySet<string> = new Set([
  "printf",
  "echo",
  "cat",
  "grep",
  "rg",
  "sed",
  "awk",
  "jq",
  "tee",
  "ls",
]);

/**
 * 一条段的**命令头候选起点**集合。
 * 段头不是包装词时集合就是单点 `[runPrefixEnd]`——既有判定域一个字都不加。
 * 是包装词时把其后每个"像命令"的词位都列为候选：option 表按定义补不完
 * （`sudo -p xrm rm -rf /` 就是这么漏的，实测该形真会执行 rm），
 * 所以这一层是**漏拦的补充**而不是精度优化。
 * 候选范围收在"非旗标、非空"的词上，因此 `xargs cat rm` 这类"参数恰好像命令词"的串
 * 至多多看一次头，仍需自己配齐旗标与灾难目标才成立——误拦按构造是小的。
 */
function headStarts(tokens: readonly ShellToken[]): number[] {
  const start = runPrefixEnd(tokens);
  if (start === 0) {
    return [0];
  }
  const first = tokens[start];
  if (first !== undefined && DATA_ONLY_HEADS.has(binNameOf(first.value))) {
    return [start];
  }
  const starts: number[] = [];
  for (let i = start; i < tokens.length; i += 1) {
    const word = tokens[i]?.value;
    if (word !== undefined && word.length > 0 && !word.startsWith("-")) {
      starts.push(i);
    }
  }
  return starts.length > 0 ? starts : [start];
}

/** 会整树删除的命令词：rm + pwsh 原生命令与别名 + cmd 内建。
 *  比对时一律小写 —— pwsh 与 cmd 的命令词不区分大小写；引号包裹的命令词由 lexTokens
 *  去过引号（`"rm" -rf ~` 实测是生效写法，不是逃逸口）。
 *  已知未覆盖（**类**，不是某一种拼法）：**另一个解释器当段头**那一层——段头是
 *  `cmd.exe /c rd /s /q …`、`cmd /c …` 时，其后的整树删除进不到本词表（`cmd` 既不在
 *  `RM_BIN_WORDS`，也不在 shell 下钻名单里；`.exe` 那条已经由 `binNameOf` 剥掉，与它无关）。
 *  补这一层要定策「cmd 内建命令的体用谁的方言读」，与本包的保守规则冲突，故留作登记的洞。
 *  PowerShell 那一族**不在**这个洞里：`pwsh` / `powershell` 的 `-c`/`-Command` 体由
 *  `nestedShellVerdictOf` 当执行上下文下钻（见 `PSHELL_BIN_NAMES`）。
 *  提权/时间/二次执行那类包装词（sudo/env/time/nice/timeout/xargs…）**不**在此列：
 *  它们走 runPrefixEnd + headStarts 的多点位扫描，其后那条命令照常过全部词表规则。 */
const RM_BIN_WORDS: ReadonlySet<string> = new Set([
  "rm",
  "remove-item",
  "ri",
  "del",
  "erase",
  "rd",
  "rmdir",
]);

/** 该词命中 rm 词表时返回**用于分派旗标方言的那一形**（小写），否则空串。
 *  两形（词值 / 源文本）里任中即算：`\rm`、`my\rm`、`C:\tools\rm` 都是 rm 的头。 */
function rmBinOf(token: ShellToken): string {
  return (
    binForms(token)
      .find((name) => RM_BIN_WORDS.has(name.toLowerCase()))
      ?.toLowerCase() ?? ""
  );
}

/** 只有 cmd 内建才用 `/s` `/q` 旗标方言。
 *  `/s` 与 POSIX 绝对路径字面同形：把 `rm -rf /etc` 的 `/etc` 当旗标丢掉，
 *  会从"漏拦"翻成"判定失效"，所以方言必须由命令词决定，不能靠字面。 */
const CMD_BUILTINS: ReadonlySet<string> = new Set(["rd", "rmdir", "del", "erase"]);
/** pwsh 里这些词也是 `Remove-Item` 的别名；只有 Windows 方言调用点才按 cmdlet 判定。 */
const CMDLET_ALIASES: ReadonlySet<string> = new Set([...CMD_BUILTINS, "rm"]);

/** cmd 旗标的**字形**：`/` + 单个字母。长度锁定在一个字母上，`/etc`、`/usr/local`
 *  这类 POSIX 绝对路径才不会因为「它也是斜杠打头」被当成旗标丢掉。
 *  形状与方言是两件事：本正则只在 `CMD_BUILTINS` 的命令词上启用。 */
const CMD_FLAG_WORD_RE = /^\/[a-z]$/iu;

/** rm 短旗标簇：单横线 + 全字母（`-rf`/`-drf`/`-RWx`/`-srf`）。与既有 POSIX
 *  判据同形——**故意不设封闭字母表**：表外字母只让旗标取不全，把"能跑的整树删除"放过去，
 *  所以宁可整簇宽松扫。`--` 长旗标不匹配（`-` 后紧跟 `-`），另由前面的等值分支处理。 */
const SHORT_FLAG_CLUSTER_RE = /^-[a-zA-Z]+$/u;

/** 一个选项词的"参数名"段：`-` 后紧跟的字母串（`-Recurse:$true` ⇒ `Recurse`、
 *  `-LiteralPath` ⇒ `LiteralPath`；不以 `-字母` 开头即不匹配，含 `--长旗标`）。 */
const PARAM_NAME_RE = /^-(?<name>[A-Za-z]+)/u;

/**
 * 该选项词是否为 pwsh 的 `-Recurse` / `-Force`？两头都比前缀：
 * - `name.startsWith(body)` 吃 PowerShell 的**无歧义前缀缩写**（`-rec`、`-fo`、`-r`）；
 * - `body.startsWith(name)` 认下 `/^-recurse/i` 前缀规则覆盖的长写法（`-recursive`）。
 *
 * 为什么按"参数名"判，而不是逐字母扫任意 `-词`：pwsh 的参数名同样长成 `-字母…`，
 * `Remove-Item -Force -LiteralPath C:\Users\<user>\notes.txt` 里 `-LiteralPath` 含一个 `r`，
 * 簇扫描据此得出"递归"，与真 `-Force` 一配就把**删一个文件**判成灾难删除（当时的误拦；`-ErrorAction`、`-Filter` 同形）。改按参数名判之后，只有真是 Recurse/Force 的
 * 缩写才算旗标，其余参数名一律不进命令行旗标。
 *
 * **本函数与短簇那条的分工由命令词决定**（`hasForceRecursive` 的 `psParamTrack`），不是由
 * 词形猜：命令词是 `remove-item`/`ri` 时短簇分支整个不进，`-r`/`-R`/`-f` 也由这里按参数名
 * 缩写认下；命令词是 `rm`/`del`/`erase`/`rd`/`rmdir` 时两条**叠加**（簇扫大小写敏感，
 * `-Force` 这类 pwsh 长词只有按参数名的这一条认得，簇分支不许把它挡掉）。
 * 所以两侧结论**并不逐字相同**，两处差异都是明写的取舍：POSIX 轨靠宽松簇拦下
 * `rm -drf /`、`rm -RW ~` 这一类"表外字母混在能跑的簇里"的写法（给字母表封口正会把
 * 它们放掉），pwsh 轨则放掉 `Remove-Item -rf <树>`——`-rf` 不是参数名，pwsh 自己报参数找不到。
 */
function isPsParamAbbrev(word: string, name: string): boolean {
  const body = PARAM_NAME_RE.exec(word)?.groups?.["name"]?.toLowerCase();
  if (body === undefined) {
    return false;
  }
  return name.startsWith(body) || body.startsWith(name);
}

/** Windows 系统根的**未展开**形态，与既有 `$HOME`/`${HOME}` 判据同构。
 *  尾部约束（分隔符或词尾）与 `HOME_EXPANSION_RE` 的 `(?![A-Za-z0-9_])` 同一条理由：
 *  少了它，`$env:windirx` 这类自定义变量会被当成系统根误拦。 */
const ENV_SYSTEM_ROOT_RE = /^(?:%systemroot%|%windir%|\$env:windir|\$env:systemroot)(?:[\\/]|$)/iu;

/** Windows **用户根**的未展开形态：`%USERPROFILE%` 与
 *  `$env:USERPROFILE` 展开后删的就是整个用户目录树，未展开的字面串在任何读法下都不是一个
 *  合法的相对目标 ⇒ 与 ENV_SYSTEM_ROOT_RE 同理，不随轨道/平台退出。
 *  为什么另起一条而不是往系统根那条里加一个 alternation：两条指的不是同一棵目录树，
 *  各自要说清自己拦的是什么（家目录在 POSIX 侧由 `$HOME`/`HOME_EXPANSION_RE` 闭合、
 *  Windows 侧由字面家目录比较闭合，这个未展开写法仍要单列）。 */
const ENV_USER_ROOT_RE = /^(?:%userprofile%|\$env:userprofile)(?:[\\/]|$)/iu;

/** 一个选项词贡献的命令行旗标：递归 / 强制 / 大写 `R`（后者只在 POSIX 短簇上取得）。 */
interface FlagSet {
  force: boolean;
  recursive: boolean;
  upperR: boolean;
}

/** 整簇宽松扫一个短旗标词：只取三个字母——`r`/`R` ⇒ 递归、`f` ⇒ 强制，大写 `R` 另记一条
 *  `upperR`。`-rf` ⇒ 强制+递归，`-R` ⇒ 递归且**灾难级**，`-drf`/`-srf`/`-RWx` ⇒ 与 `-rf`、`-RW`
 *  同判：簇里多出来的字母**一个也不取**，但也不撤销已取到的那几个，更不会让整簇作废
 *  （"表外字母 ⇒ 少取一个"是那套已撤销的封闭字母表的讲法；现状是宽松扫，`d`/`W`/`x`/`s`
 *  从来不在取值范围内，所以它们既不多取也不少取）。
 *  扫的是**原词**而不是 lower——小写之后 `includes("R")` 永不为真，
 *  `|| upperR` 那条灾难级判据会静默失效（`rm -R ~`）。 */
function scanShortFlagCluster(word: string): FlagSet {
  return {
    force: word.includes("f"),
    recursive: word.includes("r") || word.includes("R"),
    upperR: word.includes("R"),
  };
}
/** 非簇词（`remove-item`/`ri` 一律算这类，或形状就不是"单横线 + 全字母"）的零贡献。 */
const CLUSTER_NO_FLAGS: FlagSet = { force: false, recursive: false, upperR: false };

/** Remove-Item 系里**带独立取值**的参数名 → 取值角色：
 *  `path` 表示取值就是要删的路径（仍算目标），`skip` 表示取值只是模式/枚举（既非目标也非旗标）。
 *  实测 `Remove-Item -Exclude ~ -Recurse ./build` 曾因 `~` 被当目标而误拦——那个 `~` 是
 *  `-Exclude` 的取值，不是删除对象。
 *  匹配规则见 `psValueRole`：**全名或四字母以上的前缀**，不收 `-f` 这类单字母缩写
 *  （`-f` 与 `-Filter` 撞前缀，认了就把 `rm -f ~` 的 `~` 当取值吃掉，反手造出漏拦）。 */
const PS_VALUE_PARAM_ROLES: Readonly<Record<string, "path" | "skip">> = {
  path: "path",
  literalpath: "path",
  exclude: "skip",
  include: "skip",
  filter: "skip",
  erroraction: "skip",
  warningaction: "skip",
  debugaction: "skip",
  informationaction: "skip",
  pipelinevariable: "skip",
  outbuffer: "skip",
};

/** 该词是否为带取值的 pwsh 参数名（全名，或长度 ≥4 的无歧义前缀）。 */
function psValueRole(word: string): "path" | "skip" | undefined {
  const body = PARAM_NAME_RE.exec(word)?.groups?.["name"]?.toLowerCase();
  let role: "path" | "skip" | undefined;
  for (const [name, valueRole] of Object.entries(PS_VALUE_PARAM_ROLES)) {
    if (body !== undefined && (name === body || (body.length >= 4 && name.startsWith(body)))) {
      role = valueRole;
      break;
    }
  }
  return role;
}

/** `-Recurse:$false` / `-Force:0` 这类**显式假值**：参数名对得上但开关是关的。
 *  只按参数名前缀判会让 `Remove-Item -Recurse:$false -Force ~` 被当递归删除拦下——
 *  pwsh 对这条根本不会递归。分隔符 `:` 是 pwsh 的写法，`=` 是同族变体，都要认。 */
const PS_SWITCH_VALUE_RE = /^-[A-Za-z]+[:=](?<value>.*)$/u;
const PS_FALSE_VALUES = new Set(["$false", "false", "0"]);

/** 该选项词是否把一个开关显式置为假（`-Recurse:$false`）？ */
function isPsSwitchOff(word: string): boolean {
  const groups = PS_SWITCH_VALUE_RE.exec(word)?.groups;
  const value = groups?.["value"]?.toLowerCase();
  return value !== undefined && PS_FALSE_VALUES.has(value);
}

/**
 * 一个选项词 → 旗标贡献（`hasForceRecursive` 循环体的判据）。
 * 三条规则**按命中即止排序**，先长旗标、后短簇：
 * - 显式假值（`-Recurse:$false`）最先出局：参数名再对，开关关着就不算递归/强制。
 * - `--force`/`--recursive` 与 cmd 侧 `/q`/`/f`/`/s`：等值比较，命中即返回，**不再**走簇
 *   （`--force` 形状上也会被 `SHORT_FLAG_CLUSTER_RE` 拒掉，但 `/f` 在 POSIX 轨上不该进簇，
 *   两侧都靠这条顺序把"长旗标"与"短簇"隔开）。
 * - 短簇（`-rf`/`-RWx`）：只在**非 cmdlet 参数名轨**且字形匹配时扫（`psParamTrack` 的取舍
 *   写在 `hasForceRecursive` 的 doc 上）。
 * - PowerShell 参数名缩写（`-rec`/`-fo`）：叠在簇之后而不是簇的替代分支；`recurse` 与
 *   `force` 的参数名前缀互不相交（r- 系对 f- 系），故两条判据不会同时为真。
 */
function flagsOfWord(word: string, cmdDialect: boolean, psParamTrack: boolean): FlagSet {
  if (isPsSwitchOff(word)) {
    return CLUSTER_NO_FLAGS;
  }
  const lower = word.toLowerCase();
  if (lower === "--force" || (cmdDialect && (lower === "/q" || lower === "/f"))) {
    return { force: true, recursive: false, upperR: false };
  }
  if (lower === "--recursive" || (cmdDialect && lower === "/s")) {
    return { force: false, recursive: true, upperR: false };
  }
  const shortCluster =
    !psParamTrack && SHORT_FLAG_CLUSTER_RE.test(word)
      ? scanShortFlagCluster(word)
      : CLUSTER_NO_FLAGS;
  return {
    recursive: shortCluster.recursive || isPsParamAbbrev(word, "recurse"),
    force: shortCluster.force || isPsParamAbbrev(word, "force"),
    upperR: shortCluster.upperR,
  };
}

/**
 * 灾难级的判定条件（`hasForceRecursive` 扫完旗标后的结束判据；抽成函数只是为了把圈复杂度留在
 *  lint 闸内，表达式本身与主函数 doc 一一对应，三条 disjunct 分属两轨、判定条件**不同**）：
 * - `recursive && force`：两轨共用的基线，递归 + 强制必成灾。
 * - `upperR`：POSIX 轨既有规则——大写 `-R` 单独即灾难级。它**只由簇扫描传入**，而簇分支在
 *   cmdlet 轨上整个不进 ⇒ 这一项在 cmdlet 轨上恒为假（整条判据于是退化成"必须有 force"，
 *   这正是 `Remove-Item -R ~` 从拦转放的机理）。
 * - `psParamTrack && recursive`：补的就是上面那一格。cmdlet 轨上任何 Recurse 形态（`-R` ≡ `-r`
 *   ≡ `-rec` ≡ `-Recurse`，参数名不区分大小写 ⇒ 是一个而不是四种拼法）**单独**命中灾难目标
 *   即灾难级，不要求 `-Force`。POSIX 轨拿不到这一项，`rm -r ~` 的既有结论一个字不变。
 */
function isDisasterGradeFlagSet(
  recursive: boolean,
  force: boolean,
  upperR: boolean,
  psParamTrack: boolean,
): boolean {
  return (recursive && force) || upperR || (psParamTrack && recursive);
}
/**
 * rm 递归+强制判定：短旗标簇整簇宽松扫字母、--recursive/--force 长旗标、
 * -f -r 分写都认。**"递归算不算单独成灾"按命令词轨分别说，不是无条件性质**：
 * - POSIX/cmd 轨（`psParamTrack` 为假）：递归**且**强制才成灾，唯一例外是簇里的大写 `-R`
 *   单独即灾难级（无 `-f` 也拦，仓内既有规则）⇒ `rm -r ~` 放行、`rm -R ~` 拦。
 * - cmdlet 轨（`remove-item`/`ri`）：**任何 Recurse 形态单独命中灾难目标即灾难级，不要求
 *   `-Force`**（`-R` ≡ `-r` ≡ `-rec` ≡ `-Recurse`，参数名不区分大小写 ⇒ 是一个而不是四种拼法）。
 * 两条判定条件的不对称是**语义不对称的镜像**，不是漏洞：`Remove-Item -Recurse ~` 不给 `-Force`
 * 也**静默删整树**（pwsh 只对只读/受保护项报错跳过，普通文件直接删）；POSIX `rm -r ~` 不给
 * `-f` 会在受保护项上逐个提示。所以"递归单独成灾"的条件在两轨本来就不同，判据跟着不同才是
 * 照实描述（同一个规则键在两条轨上的条件本就不同）。
 * `--` 视为选项结束（后面全是路径，不再扫旗标）。
 * 两条命令行旗标**按命令词分派**（`psParamTrack`，由调用点从 bin 算好传进来）：
 * - `remove-item`/`ri` 是"只有 PowerShell 才这么写"的拼法 ⇒ 短簇分支不进，`-字母…` 词一律
 *   交给下面那两条 `isPsParamAbbrev`（参数名缩写，大小写不敏感，RM_BIN_WORDS 同源理由）。
 *   否则 `-LiteralPath`/`-Filter` 里那个 `r` 会被当成递归（那处误拦的由来）。
 *   代价明写：`Remove-Item -rf <树>` 这类**非法 pwsh 写法**随之放行。
 *   反过来，参数名认下的 Recurse 一律成灾（上面那条 cmdlet 判定条件），于是 `-WhatIf` 这类
 *   dry-run 修饰**不识别**：`Remove-Item -WhatIf -Recurse <树>` 照拦。登记为现存局限——
 *   "判据不读 dry-run"是既有取舍（`-WhatIf -Recurse -Force <树>` 一直照拦），
 *   暂不扩范围修（要修得先定策"dry-run 是否算一种独立的、可豁免的形态"）。
 * - `rm`/`del`/`erase`/`rd`/`rmdir` 同时存在于 POSIX/cmd 侧 ⇒ 短簇分支照走，且参数名两条
 *   **叠在它之后**（不是 else-if 的替代分支）：簇扫大小写敏感，`-Force -r`、`-Force --recursive`
 *   这类 pwsh 长词得靠按参数名的那一条补上 force，否则 POSIX 命令词上会放出本该拦下的
 *   整树删除（pwsh 里 `rm` 就是 Remove-Item 的别名）。POSIX 的 fail-closed 语义不为 pwsh 的
 *   便利让出：两种语义在这个命令词上重叠时宁可误拦。**POSIX 这条轨的判定条件一个字不变**：
 *   `rm -r ~` 仍放行、`rm -R ~` 仍拦，cmdlet 轨那条"递归单独即灾难级"不越轨到 `rm` 上。
 * @param flags 命令头**之后**的旗标词（目标与取值由 `partitionRmArgs` 分走，不在此列）
 * @param cmdDialect 命令词是否属 CMD_BUILTINS —— 决定 `/s` `/q` `/f` 算不算旗标
 * @param psParamTrack 命令词是否为 `remove-item`/`ri` 拼法 —— 决定 `-字母…` 词走参数名还是走短簇，
 *        并决定递归是否单独即灾难级（见上）
 */
function hasForceRecursive(
  flags: readonly string[],
  cmdDialect: boolean,
  psParamTrack: boolean,
): boolean {
  let force = false;
  let recursive = false;
  let upperR = false;
  for (const word of flags) {
    const contribution = flagsOfWord(word, cmdDialect, psParamTrack);
    recursive ||= contribution.recursive;
    force ||= contribution.force;
    upperR ||= contribution.upperR;
  }
  return isDisasterGradeFlagSet(recursive, force, upperR, psParamTrack);
}

/** 执行端名单含 **PowerShell 家族**（`pwsh`/`powershell`）与 `iex`/`Invoke-Expression`，
 *  以及会把 stdin 当代码执行的 Python / Node / Perl / Ruby / PHP / Lua / osascript：
 *  `curl x | iex`、`curl x | python3` 与 `curl x | sh` 同危。`.exe` 与大小写不构成豁免。
 *  包装词不在这张名单里：执行端前面的 sudo/timeout/nice/xargs… 一律由 `runPrefixEnd`
 *  按**同一张**前缀词表去掉（拆分前这里另写了一份 `EXEC_WRAPPERS`，与 runPrefixEnd 的
 *  词表不同步，`| timeout 5 sh`、`| sudo -u root sh`、`| command sh` 因此全套漏拦）。
 *  `xargs`/`parallel` 也按同一条路剥掉：`curl x | xargs -I{} sh {}` 与 `| sh` 同危。 */
const PIPE_EXECUTOR_NAMES = String.raw`sh|bash|zsh|dash|ksh|pwsh|powershell|invoke-expression|iex|${PYTHON_BIN_NAME}|${PYPY_BIN_NAME}|node(?:js)?|perl5?|ruby|php|lua(?:jit|[0-9.]*)?|osascript`;

/** 执行端整词窗口（命令头已剥过包装词，这里只比去掉路径与 `.exe` 之后的命令名）。 */
const PIPE_EXECUTOR_HEAD = new RegExp(`^(?:${PIPE_EXECUTOR_NAMES})$`, "iu");
/** "取回即执行"的命令头：解释器与 `source`/`eval`/`.`（`sh <(curl x)`、`eval "$(curl x)"`）。 */
const SUBST_EXECUTOR_HEAD = new RegExp(`^(?:${PIPE_EXECUTOR_NAMES}|source|eval|\\.)$`, "iu");
/** 结构视图里命令可以重新开始的位置：管道、进程替换、命令替换。 */
const PIPE_CUT_RE = /(?<cut>\|\||\||<\(|\$\()/gu;

/** 命令头的纯名字：去路径前缀、去 `.exe`、小写（`/bin/BASH.EXE` 与 `bash` 同判）。
 *  `.exe` 的剥离已收在 `binNameOf` 一处，这里不再叠一层——重复剥是幂等的，
 *  但会让人以为「这里才是露出 `.exe` 的地方」，下一个改后缀规则的人就会只改一半。 */
const execHeadName = (word: string): string => binNameOf(word).toLowerCase();

/** `structure` 里 `at` 之后的那个命令头是不是执行端（包装词由 runPrefixEnd 剥）。 */
function executorHeadAt(structure: string, at: number): boolean {
  const tokens = lexTokens(structure.slice(at));
  const head = tokens[runPrefixEnd(tokens)];
  return head !== undefined && PIPE_EXECUTOR_HEAD.test(execHeadName(head.value));
}

/** 模式一：管道 / 后台 / 命令替换之后有执行端，且它在取回内容之后（`curl x | timeout 5 sh`）。 */
function executorAfterPipe(structure: string, fetchIdx: number): boolean {
  PIPE_CUT_RE.lastIndex = 0;
  for (;;) {
    const cut = PIPE_CUT_RE.exec(structure);
    if (cut === null) {
      return false;
    }
    const at = cut.index + cut[0].length;
    if (at > fetchIdx && executorHeadAt(structure, at)) {
      return true;
    }
  }
}

/** 模式二的前半：这一段的命令头是不是解释器/`source`/`eval`/`.`（取回即执行）。 */
function substExecutorHead(structure: string): boolean {
  const tokens = lexTokens(structure.trim());
  const head = tokens[runPrefixEnd(tokens)];
  return head !== undefined && SUBST_EXECUTOR_HEAD.test(execHeadName(head.value));
}

/** shell 方言（BashDangerOptions.shellDialect 的取值）。 */
export type ShellDialect = "posix" | "windows";

/** bash 判定各出口（`bashDanger` / `bashVerdict` / `bashVerdictOf`）共用的可选配置
 *  （词表可配置化；缺省 = 内置词表）。
 *
 *  **不设 `devServer` 词表**：该规则整条已删（长驻命令由宿主的 `run_in_background` /
 *  `promoteOnTimeout` 接管），没有第二个消费者；设置接口的对应键也已清掉。
 */
export interface BashDangerOptions {
  /** **调用点上下文，不是用户配置**：这次工具调用的 shell 方言。宿主在 `tools.guard`
   *  里按**工具身份**给（`pwsh` → `"windows"`，`bash` → `"posix"`），因为"这段源是谁读的"
   *  在调用点是已知量，而字形不是（`\\home\bob` 经 `normalizeWindowsShape` 折叠后与 UNC 逐字节同形）。
   *  `"windows"` 让 Windows 字形轨道参与判定（见 isWindowsHost 登记的代价：POSIX 宿主上
   *  跑 PowerShell Core 时平台不是 win32，但 pwsh 读 `C:\Windows` 读的就是那个树）。
   *  缺省 = POSIX 读法：「非 Windows 宿主上轨道退出」的结论一字不动。 */
  shellDialect?: ShellDialect;
  /** **调用点上下文，不是用户配置**：这次命中在**本次权限档位**下的实际处置结论。
   *
   *  入参是完整的 `BashVerdict` 而不是规则键：调用点可能掌握**逐命中**的事实（例如 `rmrf`
   *  的目标是否完全落在沙箱管辖内），只看键会把"本档实际放行的那一个"排成 `deny`，
   *  于是扫描提前收工、吞掉后面的段。给了这一位，排序与"已收工"都按**实际处置**求值；
   *  不给则回落静态 `RULE_TIER`（所有既有调用点与单测的行为一字不变）。 */
  severityOf?: (verdict: BashVerdict) => RuleTier | "allow";
}

/** git 里确实"旗标 + 空格 + 取值"分写的选项（全局 + 清单子命令的常见面，等值匹配）。
 *  只收"取值不该被当成旗标/路径"的那几个：漏收的代价是把一个取值当旗标看 → over-block
 *  （安全方向），而错收一个布尔旗标会把紧跟的子命令当取值吃掉 → 漏拦（危险方向），
 *  所以这张表宁可少收。 */
const GIT_VALUE_FLAGS = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--exec-path",
  "--namespace",
  "-m",
  "--message",
  "-F",
  "--file",
  "--author",
  "--date",
  "--cleanup",
  "--template",
  "--pathspec-from-file",
  "-x",
  "--exec",
  "-o",
  "--push-option",
  "--repo-option",
  "--receive-pack",
]);

/** 子命令之后各短旗标字母是否取值。**不能按全局字母表判**：`push -u` / `clean -x` 是布尔，
 *  而 `commit -m` / `clean -e` 才取值。错把布尔当取值会吞掉紧跟的 `-f`/`--force`。
 *  未列出的子命令按“都不取值”处理：把取值当布尔最多多看一眼，反向才会漏拦。 */
const GIT_SHORT_VALUE_CHARS_BY_SUB: Readonly<Record<string, ReadonlySet<string>>> = {
  commit: new Set(["m", "F", "C", "c", "t"]),
  merge: new Set(["m"]),
  "cherry-pick": new Set(["m"]),
  revert: new Set(["m"]),
  push: new Set(["o"]),
  clean: new Set(["e"]),
  restore: new Set(["s"]),
  stash: new Set(["m"]),
  branch: new Set(["u"]),
  checkout: new Set(["b", "B", "t"]),
};

/** 子命令之前只有 `-C <path>` 这一个短取值旗标；`-c` 由 `takeGitConfigPair` 单独处理。 */
const GIT_GLOBAL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(["C"]);
const NO_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set();

/** 子命令专属的长取值旗标（只收确定取值的；布尔旗标收进来会吞掉后面的危险旗标）。 */
const GIT_LONG_VALUE_FLAGS_BY_SUB: Readonly<Record<string, ReadonlySet<string>>> = {
  commit: new Set(["--trailer", "--fixup", "--squash"]),
  push: new Set(["--repo"]),
  clean: new Set(["--exclude"]),
  restore: new Set(["--source", "--conflict"]),
  checkout: new Set(["--conflict", "--orphan"]),
  branch: new Set(["--set-upstream-to"]),
  "cherry-pick": new Set(["--mainline"]),
  revert: new Set(["--mainline"]),
};

const gitShortValueChars = (sub: string | undefined): ReadonlySet<string> =>
  sub === undefined
    ? GIT_GLOBAL_SHORT_VALUE_CHARS
    : (ownLookup(GIT_SHORT_VALUE_CHARS_BY_SUB, sub) ?? NO_SHORT_VALUE_CHARS);

/** `--config-env=<name>=<envvar>` 也能把钩子目录改走；它不是 `-c` 的取值形态。 */
const CONFIG_ENV_HOOKS_PATH_RE = /^--config-env=core\.hooksPath=/iu;

/** `git config core.hooksPath <dir>`：钩子目录被永久改走，等价于永久关掉所有钩子。
 *  `--get/--unset/--list` 是读取或恢复默认，不构成绕过。 */
const HOOKS_PATH_KEY_RE = /^core\.hooksPath(?:$|=)/iu;
const HOOKS_PATH_READ_FORMS = /^--(?:get(?:-all|-regexp)?|list|unset(?:-all)?|remove-section)$/iu;

/** git 一次扫描的产出：子命令 + 两条独立结论（绕过旗标 / 钩子目录被改走）+ 越界词本身
 *  + **破坏性子命令判据要看的那几项**（旗标、位置参数、`--` 分界）。 */
interface GitFacts {
  sub: string | undefined;
  hooksSkipped: boolean;
  hooksPath: boolean;
  /** 触发 `hooksSkipped` 的**用词本身**（按首次出现序、去重）：出路要靠它点名，
   *  只回一个 `true` 的话模型得自己回去逐词比对是哪一个。 */
  bypassWords: readonly string[];
  /** 子命令之后见到的**长旗标原词**（`--hard` / `--force` / `--staged`…），原样保留。 */
  longFlags: readonly string[];
  /** 子命令之后短旗标簇里的**字母**（`-fdx` 给 `f`/`d`/`x`；`-D` 给 `D`）。 */
  shortLetters: readonly string[];
  /** 子命令之后的位置参数（`--` 之后的也算进来）。 */
  positionals: readonly string[];
  /** 见过 `--`（之后一律 pathspec 的那条界）。 */
  sawSeparator: boolean;
}

/** 长旗标缩写：git 接受不歧义前缀（`--no-v`…`--no-verify`），缩写同样绕过钩子。 */
const isNoVerifyAbbrev = (word: string): boolean =>
  word.length >= NO_VERIFY_ABBREV_MIN && "--no-verify".startsWith(word);

/** git 参数走查的可变状态：当前位置 + 三条独立事实（子命令、绕过旗标、钩子目录被改走）。 */
interface GitWalk {
  words: readonly string[];
  pos: number;
  sub: string | undefined;
  hooksSkipped: boolean;
  hooksPathKey: boolean;
  hooksReadForm: boolean;
  /** 越界用词（见 GitFacts.bypassWords）。去重在这里做：同一个旗标在一条命令里出现两次，
   *  给模型列两遍只是噪音，而模型改的时候要删的是**全部**出现处。 */
  bypassWords: string[];
  /** 破坏性判据看的三项（见 GitFacts 的对应字段）。与上面几个**同一趟走查**里记，
   *  理由与 `bypassWords` 同源：另起一台走查两台迟早会漂。 */
  longFlags: string[];
  shortLetters: string[];
  positionals: string[];
  sawSeparator: boolean;
}

/** 第一个非旗标词就是子命令（git 的全局旗标都在它之前）。 */
const takeGitSub = (walk: GitWalk, word: string): void => {
  walk.sub = word;
  walk.pos += 1;
};

/** 长旗标：`--no-verify` 及其缩写是绕过；带独立取值的旗标吃掉下一词（那个取值不是旗标）。 */
const takeGitLong = (walk: GitWalk, word: string): void => {
  walk.hooksReadForm ||= HOOKS_PATH_READ_FORMS.test(word);
  walk.hooksPathKey ||= CONFIG_ENV_HOOKS_PATH_RE.test(word);
  if (isNoVerifyAbbrev(word) && !walk.bypassWords.includes(word)) {
    walk.bypassWords.push(word);
    walk.hooksSkipped = true;
  }
  const equals = word.indexOf("=");
  walk.longFlags.push(equals === -1 ? word : word.slice(0, equals));
  const subValueFlags = ownLookup(GIT_LONG_VALUE_FLAGS_BY_SUB, walk.sub ?? "");
  walk.pos += GIT_VALUE_FLAGS.has(word) || subValueFlags?.has(word) === true ? 2 : 1;
};

/** 位置参数：`git config core.hooksPath <dir>` 的钩子目录键就长在这个位置上。
 *  `git config core.hooksPath` 是读取当前值（与 `--get` 同义），不构成绕过；只有
 *  键后跟着取值（或键自身写成 `key=value`）才是写入。 */
const takeGitPositional = (walk: GitWalk, word: string): void => {
  const next = walk.words[walk.pos + 1];
  walk.hooksPathKey ||=
    walk.sub === "config" &&
    HOOKS_PATH_KEY_RE.test(word) &&
    (word.includes("=") || (next !== undefined && !next.startsWith("-")));
  walk.positionals.push(word);
  walk.pos += 1;
};

/** `-c` 的取值单独判：实测 `git -c core.hooksPath=<dir> commit` 真能永久改走钩子目录。 */
const takeGitConfigPair = (walk: GitWalk): void => {
  const value = walk.words[walk.pos + 1];
  walk.hooksPathKey ||= value !== undefined && HOOKS_PATH_KEY_RE.test(value);
  walk.pos += value === undefined ? 1 : 2;
};

/**
 * 短旗标簇**逐字母**：实测 `git commit -an`/`-na` 钩子未运行且提交成功，而只等值比 `-n`
 * 的判据放过了它。带值字母（`m`/`F`/`C`/`x`/`u`）在簇尾时取值是**下一词**
 * （`git commit -m --no-verify` 实测钩子照跑——那串是提交说明，不是旗标），
 * 在簇中时取值就是同词余部（`-mmassage`）。
 */
function takeGitCluster(walk: GitWalk, word: string): void {
  const cluster = word.slice(1);
  const valueChars = gitShortValueChars(walk.sub);
  let tailValue = false;
  for (let cursor = 0; cursor < cluster.length; cursor += 1) {
    const flag = cluster.charAt(cursor);
    if (!walk.shortLetters.includes(flag)) {
      walk.shortLetters.push(flag);
    }
    if (flag === "n" && walk.sub !== undefined && SHORT_N_NO_VERIFY_SUBS.has(walk.sub)) {
      if (!walk.bypassWords.includes(word)) {
        walk.bypassWords.push(word);
      }
      walk.hooksSkipped = true;
    }
    if (valueChars.has(flag)) {
      tailValue = cursor === cluster.length - 1;
      break;
    }
  }
  walk.pos += tailValue ? 2 : 1;
}

/**
 * 按**参数角色**走一遍 git 参数（不做对整条 body 打正则 + 逐词等值比那种判法）：
 * 第一个非旗标词是子命令；`--` 之后一律 pathspec 不再当旗标；带值选项的**取值**
 * 既不是旗标也不是路径；短簇逐字母；词值已由 lexTokens 去过引号，实测
 * `git commit "--no-verify"` 与不带引号同判。
 */
function gitFacts(words: readonly string[]): GitFacts {
  const walk: GitWalk = {
    words,
    pos: 1,
    sub: undefined,
    hooksSkipped: false,
    hooksPathKey: false,
    hooksReadForm: false,
    bypassWords: [],
    longFlags: [],
    shortLetters: [],
    positionals: [],
    sawSeparator: false,
  };
  for (;;) {
    const word = words[walk.pos];
    if (word === undefined) {
      break;
    }
    if (word === "--") {
      walk.sawSeparator = true;
      walk.positionals.push(...words.slice(walk.pos + 1));
      break;
    }
    if (walk.sub === undefined && !word.startsWith("-")) {
      takeGitSub(walk, word);
    } else if (word.startsWith("--")) {
      takeGitLong(walk, word);
    } else if (!word.startsWith("-")) {
      takeGitPositional(walk, word);
    } else if (word === "-c") {
      takeGitConfigPair(walk);
    } else {
      takeGitCluster(walk, word);
    }
  }
  return {
    sub: walk.sub,
    hooksSkipped: walk.hooksSkipped,
    hooksPath: walk.hooksPathKey && !walk.hooksReadForm,
    bypassWords: walk.bypassWords,
    longFlags: walk.longFlags,
    shortLetters: walk.shortLetters,
    positionals: walk.positionals,
    sawSeparator: walk.sawSeparator,
  };
}

/** 单段（已按候选头切好）：git 钩子绕过？绕过只在清单子命令上成立。 */
function gitBypass(tokens: readonly ShellToken[]): BashVerdict | undefined {
  const { sub, hooksSkipped, hooksPath, bypassWords } = gitFacts(
    tokens.map((token) => token.value),
  );
  let result: BashVerdict | undefined;
  if (hooksPath || (sub !== undefined && GIT_NO_VERIFY_SUBS.has(sub) && hooksSkipped)) {
    result =
      bypassWords.length > 0
        ? { key: "noVerify", fix: { role: "bypassFlag", offending: bypassWords } }
        : { key: "noVerify" };
  }
  return result;
}

/**
 * 单段：**破坏性 git 子命令**？与 `gitBypass` 共用同一趟走查（`gitFacts`）与同一个 git
 * 词表入口 —— 两台走查迟早会漂，而漂的表现是"绕过拦得住、破坏看不见"。
 *
 * 逐子命令的判据（每条都只认**已确认会丢东西**的形态，含糊的一律不判、按已知边界登记）：
 *  - `reset --hard`：长旗标等值。（`--soft`/`--mixed` 保留工作区，不判。）
 *  - `checkout -- …` / `checkout .`：只认这两形。**不带 `--`、也不单写一个 `.` 的
 *    `git checkout <path>` 不判** ——
 *    它与 `git checkout <branch>` 在词法上不可分（要知道那名字是分支还是文件得读仓库，
 *    而本包不碰 fs）。这一条是已登记的盲问局限：词法判据拿不到仓库状态。
 *  - `restore <path>`：`--staged` 单用时只动索引（可重做 `git add`），不判。
 *  - `clean -f`：带 `-n`/`--dry-run` 时 git 自己只打印，不判。
 *  - `stash drop|clear`：`pop`/`apply`/`list`/`show` 都不丢东西，不判。
 *  - `branch -D`：大写才强删；`-d` 在小写时 git 自己会拒绝未合并的分支，不判。
 *  - `push -f|--force|--force-with-lease`：`--force-with-lease` 一并算（它仍然是重写远端）。
 */
const hasLong = (facts: GitFacts, name: string): boolean => facts.longFlags.includes(name);
/** 短旗标簇里出现过这个字母。 */
const hasShort = (facts: GitFacts, letter: string): boolean => facts.shortLetters.includes(letter);

/** `git restore` 的**只动索引**形：`--staged` 单用时工作区不变，内容不丢（重做一次 `git add` 即回）。
 *  `--staged` 与 `--worktree` 并存时两边都动 ⇒ 不算"只动索引"。 */
const restoreStagedOnly = (facts: GitFacts): boolean =>
  (hasLong(facts, "--staged") || hasShort(facts, "S")) &&
  !hasLong(facts, "--worktree") &&
  !hasShort(facts, "W");

/** `git clean` 的**真删**形：有 force（短 `f` 或长 `--force`）且没有 dry-run。
 *  `-n` 赢过 `-f`（git 只打印清单），`--dry-run` 同理。 */
const cleanForces = (facts: GitFacts): boolean =>
  (hasShort(facts, "f") || hasLong(facts, "--force")) &&
  !hasShort(facts, "n") &&
  !hasLong(facts, "--dry-run");

/** `git push` 的**重写远端**形：`--force-with-lease` 一并算 —— 它比 `--force` 温和，
 *  但仍然是重写历史（"租约"保的是"别人没推过"，不是"历史不会变"）。
 *  `+refspec` 同样是强制更新（`git push origin +main` 实测会改写远端）。 */
const pushForces = (facts: GitFacts): boolean =>
  hasShort(facts, "f") ||
  hasLong(facts, "--force") ||
  hasLong(facts, "--force-with-lease") ||
  facts.positionals.some((word) => word.startsWith("+"));

/** `git branch` 的强删：`-D`，以及 `--delete`/`-d` 与 `--force`/`-f` 的组合
 *  （`git branch --delete --force side` 实测会删掉未合并且未提示的分支）。 */
const branchForceDelete = (facts: GitFacts): boolean =>
  hasShort(facts, "D") ||
  ((hasShort(facts, "d") || hasLong(facts, "--delete")) &&
    (hasShort(facts, "f") || hasLong(facts, "--force")));

/** `git checkout` 的**丢弃**形：`-- <path>`、`.`/`..`、`-f`/`--force`，以及
 *  “一个 rev/路径 + 至少一个路径”的形态（`git checkout HEAD f` 实测覆盖工作区文件）。
 *  `-b`/`-B` 建分支时后面的位置词是起点，不是被覆盖的路径，故排除。 */
const checkoutDiscards = (facts: GitFacts): boolean =>
  facts.sawSeparator ||
  hasShort(facts, "f") ||
  hasLong(facts, "--force") ||
  facts.positionals.some((word) => DANGER_RE.dotSegment.test(word)) ||
  (facts.positionals.length >= 2 && !hasShort(facts, "b") && !hasShort(facts, "B"));

/** git 接受无歧义的长旗标缩写（`git reset --har` 实测会丢工作区改动）；只在
 *  `--hard` 这类**没有同前缀危险旗标**的名字上启用，长度下限避免 `--h` 这类歧义写法。 */
const hasLongAbbrev = (facts: GitFacts, name: string, minLength: number): boolean =>
  facts.longFlags.some(
    (word) => word === name || (word.length >= minLength && name.startsWith(word)),
  );

const GIT_DESTRUCTIVE: Readonly<Record<string, (facts: GitFacts) => BashDenialKey | undefined>> = {
  reset: (facts) => (hasLongAbbrev(facts, "--hard", 4) ? "gitResetHard" : undefined),
  restore: (facts) => (restoreStagedOnly(facts) ? undefined : "gitRestoreDiscard"),
  clean: (facts) => (cleanForces(facts) ? "gitCleanForce" : undefined),
  push: (facts) => (pushForces(facts) ? "gitForcePush" : undefined),
  stash: (facts) =>
    facts.positionals[0] === "drop" || facts.positionals[0] === "clear"
      ? "gitStashDrop"
      : undefined,
  branch: (facts) => (branchForceDelete(facts) ? "gitBranchDelete" : undefined),
  checkout: (facts) => (checkoutDiscards(facts) ? "gitCheckoutDiscard" : undefined),
};

function gitDestructive(facts: GitFacts): BashDenialKey | undefined {
  return facts.sub === undefined ? undefined : ownLookup(GIT_DESTRUCTIVE, facts.sub)?.(facts);
}

/** 单段（已按候选头切好）：破坏性 git 子命令？词表入口与 `gitBypass` **同源**
 *（同一个 `GIT_BIN_NAMES`、同一趟 `gitFacts` 走查）—— 两台走查迟早会漂。 */
function gitDestructiveOf(tokens: readonly ShellToken[]): BashVerdict | undefined {
  const key = gitDestructive(gitFacts(tokens.map((token) => token.value)));
  return key === undefined || !isBashDenialKey(key) ? undefined : { key };
}

/** 段内**非旗标**词（`terraform -chdir=x apply` 的全局旗标要跳掉）。
 *  ⚠ 它不跳旗标的**取值**（`-n foo` 里的 `foo` 仍算位置参数），只用于 terraform 的
 *  首位置词判定；kubectl/docker 走 `lib/guard/container-rules.ts` 的全局旗标解析。 */
const positionalsOf = (words: readonly string[]): string[] =>
  words.filter((word) => !word.startsWith("-"));

/** `-auto-approve` 的**假**取值：Go 的 bool flag 认 `false/0/f`，shell 侧还有 `no/off` 写法。
 *  等号形态取到假值时这条命令并没有跳过确认，不能按 `tfAutoApprove` 统一处理。 */
const TF_AUTO_APPROVE_FALSE: ReadonlySet<string> = new Set(["false", "0", "f", "no", "off"]);

/** `-auto-approve` / `--auto-approve` / 带取值的等号形态（terraform 用单横线，双横线一并认）。 */
const TF_AUTO_APPROVE_RE = /^--?auto-approve(?:=(?<value>.*))?$/u;
/** `-destroy` 的等号形态；`terraform apply -destroy` 与 `terraform destroy` 等价（官方文档）。 */
const TF_DESTROY_RE = /^--?destroy(?:=(?<value>.*))?$/u;

/** 这一个词是不是"确实跳过了确认"的 auto-approve：不带 `=` 的写法与非假取值算，`=false` 一类不算。 */
function skipsApproval(word: string): boolean {
  const matched = TF_AUTO_APPROVE_RE.exec(word);
  /* v8 ignore next 1 —— 取不到分组只在正则改坏时发生，调用点保证形式已匹配。 */
  return (
    matched !== null && !TF_AUTO_APPROVE_FALSE.has((matched.groups?.["value"] ?? "").toLowerCase())
  );
}

/** 这一个词是不是真的 `-destroy`（`=false` 一类不算；`apply -destroy` 是 `destroy` 的别名）。 */
function destroysTarget(word: string): boolean {
  const matched = TF_DESTROY_RE.exec(word);
  /* v8 ignore next 1 —— 取不到分组只在正则改坏时发生，调用点保证形式已匹配。 */
  return (
    matched !== null && !TF_AUTO_APPROVE_FALSE.has((matched.groups?.["value"] ?? "").toLowerCase())
  );
}

/** `terraform`（与它的开源分支 `tofu`）的破坏性形态。 */
function terraformDanger(words: readonly string[]): BashDenialKey | undefined {
  const [sub] = positionalsOf(words.slice(1));
  let key: BashDenialKey | undefined;
  if (sub === "destroy" || (sub === "apply" && words.some((word) => destroysTarget(word)))) {
    key = "tfDestroy";
  } else if (sub === "apply" && words.some((word) => skipsApproval(word))) {
    key = "tfAutoApprove";
  }
  return key;
}

/**
 * 能出现在迁移命令词之前的**启动器**：`python manage.py migrate`、`npx prisma migrate`、
 * `bundle exec rails db:migrate`。表的存在是为了把"命令位置"锁定 ——
 * 少了它，`grep manage.py migrate docs/` 这种**在文档里搜这串**的调用会假命中。
 */
const MIGRATE_LAUNCHERS: ReadonlySet<string> = new Set([
  "python",
  "python2",
  "python3",
  "pypy",
  "pypy3",
  "npx",
  "bunx",
  "exec",
  "bundle",
  "poetry",
  "uv",
  "pipenv",
  "pnpm",
  "yarn",
  "npm",
  "bun",
]);

/** 启动器与命令之间的子命令：`uv run` / `poetry run` / `pnpm exec` / `pnpm dlx` 等。 */
const MIGRATE_RUN_SUBS: ReadonlySet<string> = new Set(["run", "exec", "dlx", "x"]);

/** 迁移启动器前，"旗标 + 空格 + 取值"的全局旗标（自带等值写法 `--x=y` 占一词）。 */
const PKG_VALUE_FLAGS = new Set([
  "--filter",
  "-F",
  "--prefix",
  "--cwd",
  "-C",
  "--dir",
  "--directory",
  "--registry",
  "--project",
  "--python",
  "--from",
  "--with",
  "--group",
  "--extra",
  "--gemfile",
  "--workspace",
  "-w",
  "--reporter",
  "--loglevel",
  "--cache",
  "--cache-dir",
  "--index-url",
  "--extra-index-url",
  "--userconfig",
  "-W",
  "-X",
]);

/** 迁移命令之前的词是否全是启动器（含 `run`/`-m` 与包管理器旗标）。
 *  启动器一旦出现就一直有效：`pnpm --filter foo exec prisma migrate` 与
 *  `python -X dev -m manage.py migrate` 的 `exec`/`-m` 不再要求紧贴启动器。
 *  `grep manage.py migrate` 因 `grep` 不是启动器而仍然不命中。 */
function isMigrateLauncherPrefix(words: readonly string[]): boolean {
  let index = 0;
  let ok = true;
  let seenLauncher = false;
  let seenPython = false;
  while (index < words.length && ok) {
    /* v8 ignore next —— while 条件已保证下标在界内 */
    const word = words[index] ?? "";
    const lower = word.toLowerCase();
    const python = isPythonInterpreterName(word);
    if (MIGRATE_LAUNCHERS.has(lower) || python) {
      seenLauncher = true;
      seenPython ||= python;
      index += 1;
    } else if (lower === "-m" && seenPython) {
      index += 1;
    } else if (MIGRATE_RUN_SUBS.has(lower) && seenLauncher) {
      index += 1;
    } else if (word.startsWith("-") && seenLauncher) {
      index += PKG_VALUE_FLAGS.has(word) ? 2 : 1;
    } else {
      ok = false;
    }
  }
  return ok;
}

/** 三个框架共用的动作词（Rails 系与 Sequelize 都写 `db:migrate`）。 */
const DB_MIGRATE_VERB = "db:migrate";

/**
 * 迁移命令的 `(命令词, 动作词)` 对：只收**公认会改 schema** 的动作。
 * 只读动作（`prisma migrate status`/`diff`、`flyway info`、`alembic history`）刻意不收 ——
 * 它们不改任何东西，问用户是纯噪音。
 */
const MIGRATE_PAIRS: readonly (readonly [string, string])[] = [
  ["manage.py", "migrate"],
  ["prisma", "migrate"],
  ["rails", DB_MIGRATE_VERB],
  ["rake", DB_MIGRATE_VERB],
  ["alembic", "upgrade"],
  ["alembic", "downgrade"],
  ["flyway", "migrate"],
  ["flyway", "undo"],
  ["sequelize", DB_MIGRATE_VERB],
  ["typeorm", "migration:run"],
  ["typeorm", "migration:revert"],
  ["knex", "migrate:latest"],
  ["knex", "migrate:rollback"],
];

/** 动作词之后跟这些时表示**只读**（`prisma migrate status` 查状态而非发布迁移）。
 *  `history`/`list` 不作为尾巴豁免：它们也可能被当作 revision 名称
 *  （`alembic upgrade history` 会真的升级），只在独立动作位置才安全。 */
const MIGRATE_READ_ONLY_TAILS: ReadonlySet<string> = new Set(["status", "diff"]);

/** 干跑旗标按工具分表：`--plan`/`--sql` 不是所有迁移器都表示“只打印”。 */
const MIGRATE_DRY_RUN_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  "manage.py": new Set(["--plan", "--sql"]),
  alembic: new Set(["--sql"]),
};

/**
 * 数据库迁移命令？**按"命令位置 + 动作词"对**判，不按"段头等于某命令"判 ——
 * 这一族真正的命令词常常是 `python`/`npx`/`bundle` 的**参数**（`manage.py` 就是）。
 */
function migrateDanger(words: readonly string[]): BashDenialKey | undefined {
  const bins = words.map((word) => binNameOf(word).toLowerCase());
  let key: BashDenialKey | undefined;
  for (let index = 0; index < bins.length - 1 && key === undefined; index += 1) {
    /* v8 ignore next —— 循环条件已保证下标在界内 */
    const head = bins[index] ?? "";
    const action = bins[index + 1]?.toLowerCase();
    const isPair = MIGRATE_PAIRS.some(([bin, verb]) => bin === head && verb === action);
    if (isPair) {
      const atCommand = isMigrateLauncherPrefix(words.slice(0, index));
      if (atCommand) {
        const tail = bins[index + 2]?.toLowerCase();
        const dryRunFlags = ownLookup(MIGRATE_DRY_RUN_FLAGS, head);
        const destructive =
          (tail === undefined || !MIGRATE_READ_ONLY_TAILS.has(tail)) &&
          !words.some((word) => dryRunFlags?.has(word) === true);
        if (destructive) {
          key = "dbMigrate";
        }
      } else {
        // 前缀一旦不是启动器，更长的前缀也不会再变回启动器：后续候选都不可能落在命令位置。
        break;
      }
    }
  }
  return key;
}

/** 基础设施破坏族的**命令词 → 判据**表（与 git 族同一形状：查表，不在一条长 if 链上堆）。 */
const INFRA_DESTRUCTIVE: Readonly<
  Record<string, (words: readonly string[]) => BashDenialKey | undefined>
> = {
  terraform: terraformDanger,
  tofu: terraformDanger,
  docker: dockerDanger,
  kubectl: kubectlDanger,
};

/** 单段（已按候选头切好）：基础设施破坏族？词表入口按**去路径前缀的命令词**认。 */
function infraDestructiveOf(
  head: ShellToken,
  tokens: readonly ShellToken[],
): BashVerdict | undefined {
  const words = tokens.map((token) => token.value);
  const predicate = ownLookup(INFRA_DESTRUCTIVE, binNameOf(head.value).toLowerCase());
  const key = predicate?.(words) ?? migrateDanger(words);
  return key === undefined || !isBashDenialKey(key) ? undefined : { key };
}

/** 系统关键前缀：整树删除不可逆。/var 与 /tmp **不在列**——它们是常见的缓存/临时
 *  目录清理目标，误拦代价高于漏拦（文件头保守原则），确需整删由用户确认。 */
const SYSTEM_PATH_PREFIXES = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/home",
  "/lib",
  "/lib32",
  "/lib64",
  "/libexec",
  "/nix",
  "/opt",
  "/private",
  "/proc",
  "/root",
  "/run",
  "/sbin",
  "/srv",
  "/sys",
  "/usr",
  "/Volumes",
  "/Applications",
  "/Users",
  "/System",
  "/Library",
];

/** Windows 字面路径形态：盘符 + 任一分隔符，或 UNC 双反斜杠。
 *  只在这个前提下才做反斜杠归一 —— POSIX 文件名里 `\` 是合法字符，
 *  无条件归一会把 /tmp/we\ird 这类真实路径改判。
 *  注意 `\\\\` 在正则字面量里已是**两个字面反斜杠**，后面不可再接 `[\\/]`
 *  （那会变成要求第三个分隔符，UNC 就永不命中——本计划初稿即犯此错）。 */
const WINDOWS_SHAPE_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/u;

/** 归一为小写盘符 + 正斜杠；非 Windows 形态原样返回。
 *  **产物只记录 Windows 轨道**（下面的 UNC 根 / 盘符根 / 系统+用户树三条正则 + 家目录字面
 *  比较；这几条曾叫 `uncRoot` 那个局部量，现已内联成直接比 `shaped`/`winTarget`）：
 *  把它接进 POSIX 判据的入参会挪动既有 disjunct 的判定域——`\\etc` 归一成 `//etc`
 *  再被 path.posix.normalize 压成 `/etc`，于是 shell 源里那个名为 `\etc` 的相对
 *  删除会被**既有**系统前缀表拦下（本包规则下 `\` 是转义，见测试
 *  「引号外反斜杠转义形态」）。 */
function normalizeWindowsShape(raw: string): string {
  if (!WINDOWS_SHAPE_RE.test(raw)) {
    return raw;
  }
  // UNC 形态首字符是 `\`→`/`，toLowerCase 对其无作用，故这一句只降盘符字母。
  const slashed = raw.replaceAll("\\", "/");
  const head = slashed.charAt(0).toLowerCase();
  return `${head}${slashed.slice(1)}`;
}

/**
 * 无盘符的**当前盘绝对形态** `\Users\…`：Windows 读法里前导单个 `\` 是"从当前盘根算起"
 * （`cd /d D:` 之后 `\Windows` 就是 `D:\Windows`），于是它与 `WINDOWS_SYSTEM_AND_USERS_RE`
 * 指的是同一批树，只是盘符字母未知 ⇒ 按树名判、不比字母。
 * 前置 `DRIVELESS_SHAPE_RE` 把这一形与两条既有形态隔开：`\\` 开头是 UNC（`normalizeWindowsShape`
 * 那条轨道自己管），`X:` 开头走盘符那两条——两条都不许被这条重复计一次。
 */
const DRIVELESS_SHAPE_RE = /^\\[^\\]/u;
const DRIVELESS_SYSTEM_AND_USERS_RE =
  /^\/(?:windows|programdata|program files(?: \(x86\))?|users)(?:\/|$)/iu;

/**
 * 把 `\` 全量折成 `/`（**不做**盘符小写、**不做** normalize）。只服务 `isWindowsShapeTarget`
 * 里那两条新 disjunct：`normalizeWindowsShape` 带 `WINDOWS_SHAPE_RE` 前置，对 `\Users\x` 与
 * `/data/bob\.ssh` 这类形态是恒等的（前者无盘符也非 UNC、后者混了两种分隔符），改它会牵动
 * 既有盘符/UNC/家目录三条的判定域。折全量分隔符在 POSIX 侧是**错**的（`\` 是转义符），
 * 所以这一层只存在于 Windows 轨道内。
 */
function foldWindowsSeparators(raw: string): string {
  return raw.replaceAll("\\", "/");
}

/** 盘符根下的**系统 + 用户**树：windows / programdata / program files / users。
 *  盘符不写死，系统盘可为任意字母；名字里的 `users` 一支同样吃进——那是家目录树，
 *  与 SYSTEM_PATH_PREFIXES 里并列着 /usr、/home、/root 是一个道理。
 *  必须带 `i`：归一只降盘符，`Windows` / `Users` / `Program Files` 的大小写
 *  来自用户输入（补全与 `cd` 历史常留原样大写），无 `i` 则永不命中。 */
const WINDOWS_SYSTEM_AND_USERS_RE =
  /^[a-z]:\/(?:windows|programdata|program files(?: \(x86\))?|users)(?:\/|$)/iu;

/** 盘符自身根（`c:/`）——整树删除不可逆。 */
const WINDOWS_DRIVE_ROOT_RE = /^[a-z]:\/?$/iu;

/** UNC 共享根 `//server/share`（不含其下子路径，避免扩大拦截）。 */
const UNC_ROOT_RE = /^\/\/[^/]+\/[^/]+\/?$/u;

/** Win32 **逐字路径前缀** `\?\`：它指向去掉前缀后的那棵目录树（`\\?\C:\Windows` 删的就是
 *  `C:\Windows`）。前导 `//` 是 `normalizeWindowsShape` 把 `\` 折成 `/` 之后的形态，
 *  所以这里匹配的是 `//?/` 而不是 `\\?\`。
 *  **`\.\` 那一支故意不吃**：`\\.\etc` 按现有规则是"两段共享根"（照拦），而设备命名空间下
 *  整树删除要先拿到卷句柄，不是 `rd`/`Remove-Item` 做得到的事——吃它换来的漏拦比收益大。 */
const VERBATIM_ROOT_PREFIX = "//?/";

/** `\?\UNC\server\share` 那一支：折回普通 UNC 时必须**留前导 `//`**——上面那条 `UNC_ROOT_RE`
 *  要求 `^//`，把前导丢了它就永不命中（与 `normalizeWindowsShape` 不接 `path.posix.normalize`
 *  是同一条理由：前导 `//` 在 Windows 轨道里是有意义的形状，不是可以顺手压掉的冗余）。 */
const VERBATIM_UNC_PREFIX = "//?/UNC/";

/** Windows 解析路径时吃掉组件尾部的 `.`（`\\srv\share\.` 就是共享根本身），而 `UNC_ROOT_RE`
 *  锚到词尾 ⇒ 不折这一个点就绕过。只折**尾部**成串的 `/.`：中部的 `/.` 要折就得改写整串，
 *  而带中部点的位置串落在子路径上、按现规则本就放行。 */
const TRAILING_DOT_RE = /(?:\/\.)+$/u;

/** 吃掉逐字路径前缀（两支的差别只在要不要留前导 `//`），长度取自常量、不写死。 */
function stripVerbatimPrefix(shaped: string): string {
  let result = shaped;
  if (result.startsWith(VERBATIM_UNC_PREFIX)) {
    result = `//${result.slice(VERBATIM_UNC_PREFIX.length)}`;
  } else if (result.startsWith(VERBATIM_ROOT_PREFIX)) {
    result = result.slice(VERBATIM_ROOT_PREFIX.length);
  }
  return result;
}

/**
 * Windows 读法（pwsh）下的**波浪号家目录根** `~\…`：pwsh 里 `~` 处处等价家目录、`\` 是
 * 合法分隔符，于是 `Remove-Item -Recurse ~\notes.txt` 删的就是家目录下那个文件 ⇒ 与本文件
 * `winHome` 那两条前缀 disjunct 指的是**同一棵树**，只是根由 `~` 而不是字面家目录写出。
 * 形状只收在 `~` + 反斜杠上，这一条同时是**尾部约束**：`~` 后既非分隔符也非词尾的词
 * （`~xyz`、`~mailbox\x`）在 pwsh 里就是名字带波浪号的相对文件，不该当家目录 ——
 * 与 `HOME_EXPANSION_RE` 的 `(?![A-Za-z0-9_])`、`ENV_USER_ROOT_RE` 的 `(?:[\\/]|$)` 同一条
 * 理由，少了它便是误拦。
 * `~` 与 `~/x` 两形走不到也不必走到这里：POSIX 轨那两条波浪号 disjunct 本来就拦，
 * 两种读法同判 ⇒ 本条只补反斜杠那一形，不重复既有。
 * **只参与 Windows 轨道**（调用点在 `windowsTrack` 早退之后）：bash 不展开 `~\x`，实测
 * `printf '%s\n' ~\notes.txt` 给出 `~notes.txt`（相对文件名，`\n` 被当转义），那条轨道
 * 放行是**正确语义**而非漏拦，故不许为"看起来一致"把它改成拦。
 * 写成字面前缀 + `startsWith` 而不是正则：判据的全部内容就是"波浪号后紧跟一个反斜杠"，
 * 尾部约束由这一个反斜杠自己给出（`~xyz` 之类的词首字符不是分隔符 ⇒ 天然不匹配）。
 */
const WINDOWS_TILDE_HOME_PREFIX = "~\\";

/**
 * 宿主是否 Windows —— Windows 字形轨道的**两个入口之一**（另一个是调用点的 shell 方言，
 * 见 BashDangerOptions.shellDialect；两者在灾难/密钥目标判定处合并：
 * `catastrophicRm`、`secretRmDanger`、`secretReadDanger` 都按
 * `isWindowsHost() || windowsDialect` 取轨道）。
 *
 * 为什么必须由平台说话：受检串是 shell 源，`\\home\bob` 在 POSIX 源里读作转义字面量
 * `\home\bob`（删一个相对文件），在 Windows 上才是 UNC 路径；两者做反斜杠→正斜杠折叠后
 * **逐字节同形**，字形层面无从区分（照字形判会整片误拦）。宿主平台在 guard
 * 时点不是未知量，故不猜字形。
 *
 * 为什么写成函数而非模块级 `const`：模块级常量在 import 时求值，测试打不进桩；
 * 每次判定读一次 `os.platform()`，`test/guard/command-rules.test.ts` 里那份 `node:os`
 * 桩（homedir 与 platform 两条透传）才能让同一份代码在两条轨道上都验到。
 *
 * 平台**不是**唯一的入口：POSIX 宿主上跑 PowerShell Core（`pwsh`）时 `os.platform()`
 * 不是 win32，而同一条 `Remove-Item -Recurse -Force C:\Windows` 删的真的是那个树。
 * 补它的唯一 sound 规则是「这段源由谁读」——由调用点的**工具身份**说话
 * （`BashDangerOptions.shellDialect`，host.ts 按 `name === "pwsh"` 给），不是猜字形；
 * 本函数只回答「宿主自己是不是 Windows」这半边。
 */
function isWindowsHost(): boolean {
  return os.platform() === "win32";
}

/** 参数展开形态的家目录：`${HOME}`、`${HOME:-/}`、`${HOME:?}`、`${HOME#/x}`、
 *  `${HOME%/*}`、`${HOME/new/old}` 一律先取 $HOME 的值（默认值/修饰只在缺值或做
 *  字符串运算时生效）。bash 展开后删的就是家目录，故与 `$HOME` 同判。
 *  下一字符必须非词字符，否则 `${HOMEBACKUP}` 这类自定义变量会被误当家目录。 */
const HOME_EXPANSION_RE = /^\$\{HOME\b/u;

/** 不带花括号的那种变量写法里的家目录：`$HOME`、`$HOME/…`。尾部约束与上面那条 `${…}` 形**同一条纪律**：
 *  少了它就是 `startsWith("$HOME")` 那个漏网的写法——实测 `rm -rf "$HOME_BACKUP"`、
 *  `"$HOMEBACKUP"` 全被当家目录拦下，而仓内测试早已裁定 `${HOMEBACKUP}` 这类
 *  "以 HOME 起头的别的变量"属纯误拦。两形现在同判。 */
const HOME_VAR_RE = /^\$HOME\b/u;

/**
 * `~user/…` 与 `~user`：**别人**的家目录（本机实测（bash）：`~someone/x` 展开成
 * `/Users/<user>/x`、`~root` 展开成 `/var/root`、`~SOMEONE/x` 也展开成同一个树，
 * 用户名大小写不敏感）。展开后就是**别人**的家目录树——注意它**不一定**撞系统前缀表
 * （`~root/.ssh` → `/var/root/.ssh`、`~nobody/x` → `/var/empty/x`，而 `/var` 是本包刻意不收进
 * 前缀表的那一条），所以这一形只能自己判，不能指望前缀表兜。
 * **已知的误拦代价**：账号不存在时 bash 原样不展开，
 * `~bob/x` 就真是个以 `~` 开头的相对路径名 ⇒ 本判据按"宁可误拦"处理（与 `rm -rf "$HOME"`
 * 那族同样：引号里的 `$HOME` 永不展开，也照拦）。
 * 尾部约束是那个 `/`：`~bob\x` 在 bash 里**不**展开（波浪号前缀只取到 `/` 或词尾，带 `\`
 * 的用户名查不到，实测原样得 `~bobx`），拦它就是误拦——与 `HOME_EXPANSION_RE` 的
 * `(?![A-Za-z0-9_])`、`ENV_USER_ROOT_RE` 的 `(?:[\\/]|$)` 同一条尾部约束纪律。
 * **词尾没有 `/` 的 `~user` 不收**，是已登记局限而不是漏网：本机实测 `~root` →
 * `/var/root`（该用户存在即展开）、`~bob`/`~backup` → 原样（用户不存在则不展开，macOS 只有
 * `_backup`）。也就是说这一形的结论取决于"这台机器上有没有这个账号"，判据既不碰 fs 也不查
 * 用户表（passwd）（查它 = 新依赖 + 新设计决定，与 MSYS 挂载表同族）⇒ 收它会误拦以 `~` 开头的相对
 * 文件名，不收它则放过 `rm -rf ~root` 这一形。这一条是已登记的局限：结论取决于本机账号表。
 * 吃 **raw** 而不是 `posixTarget`：`path.posix.normalize` 会把 `~bob/../.ssh` 折成 `.ssh`，
 * 挂归一值上等于一边修洞一边开洞（与 `WINDOWS_TILDE_HOME_PREFIX` 那条同一理由）。
 * 与既有 `~`/`~/` 两条一样**不随方言退出**：pwsh 里 `~bob/x` 也拦，见测试「方言不放松 POSIX 判据」。
 */
const USER_HOME_RE = /^~[A-Za-z_][\w-]*\//u;

/** 家目录下的**深层普通后代**（相对部分形如 `a/b/…` 且不含 `..`）：日常清理目标。 */
function isDeepHomeDescendant(target: string, home: string): boolean {
  const separator =
    home.endsWith("/") || home.endsWith(String.fromCodePoint(92)) ? "" : String.raw`[/\\]`;
  if (!new RegExp(`^${escapeRegExp(home)}${separator}`, "u").test(target)) {
    return false;
  }
  const rest = target.slice(home.length).replaceAll(DANGER_RE.leadingSeparators, "");
  const segments = rest.split(DANGER_RE.separatorRuns).filter((part) => part.length > 0);
  return segments.length >= 2 && !segments.includes("..");
}

/**
 * Windows 字形轨道的判据体：**只在轨道参与时被调用**（`windowsTrack` 那道门留在调用方），
 * 吃 shell 源里的原词 `raw` 与 `os.homedir()` 的原值。
 *
 * 两步"照 Windows 自己的解析习惯改写输入"必须在比较之前完成——逐字路径前缀 `\?\` 吃掉、
 * 组件尾部的 `.` 折掉，否则 `\?\C:\Windows` 与 `\\srv\share\.` 这两形撞不到任何一条树正则，
 * 而那几条正是**锚到词尾**写的。**两条轨道各读各的形**这条纪律不变：这里只改 Windows 侧的
 * 入参，POSIX 判据仍吃词值。
 */
function isWindowsShapeTarget(raw: string, home: string): boolean {
  const shaped = stripVerbatimPrefix(normalizeWindowsShape(raw));
  const pointed = shaped.replace(TRAILING_DOT_RE, "");
  const winTarget = pointed.startsWith("//") ? pointed : path.posix.normalize(pointed);
  const driveless = DRIVELESS_SHAPE_RE.test(raw)
    ? path.posix.normalize(foldWindowsSeparators(raw))
    : undefined;
  const winHome = normalizeWindowsShape(home);
  const underHome = (form: string): boolean => form === winHome || form.startsWith(`${winHome}/`);
  if (
    underHome(pointed) &&
    underHome(winTarget) &&
    isDeepHomeDescendant(pointed, winHome) &&
    isDeepHomeDescendant(winTarget, winHome)
  ) {
    return false;
  }
  return (
    UNC_ROOT_RE.test(pointed) ||
    WINDOWS_DRIVE_ROOT_RE.test(winTarget) ||
    WINDOWS_SYSTEM_AND_USERS_RE.test(winTarget) ||
    winTarget === winHome ||
    winTarget.startsWith(`${winHome}/`) ||
    raw.startsWith(WINDOWS_TILDE_HOME_PREFIX) ||
    (driveless !== undefined && DRIVELESS_SYSTEM_AND_USERS_RE.test(driveless)) ||
    foldWindowsSeparators(raw).startsWith(`${foldWindowsSeparators(home)}/`) ||
    raw === "\\"
  );
}

/** 家目录尾巴按 POSIX 折叠：删空段与 `.` 段（`Documents/`、`//Documents`、`./Documents` 与 `Documents`
 *  同判）。只做"缩短"的折叠，**不去解析 `..`** —— 上跳本来就是灾难判据的一部分。 */
function foldHomeTail(rest: string): string {
  return rest
    .split("/")
    .filter((part) => part.length > 0 && part !== ".")
    .join("/");
}

/**
 * 家目录形态的灾难判据：**家目录本身**、**直接子项**、或路径里出现 `..`（上跳可能落到
 * 别处）都算；更深的普通后代不算——`rm -rf ~/.cache/x/y`、
 * `rm -rf /Users/<user>/project/build` 是日常清理，把整棵家目录树一律拦下等于让 `rm -rf`
 * 不可用（实测误拦：`rm -rf /Users/<user>/.cache/plugin-review/probe-dir` 被当成
 * "目标是家目录"）。
 * 变量形态（`$HOME/…`、`${HOME}/…`）由 `isHomeVarDisaster` 接到同一把尺子上判：`$HOME`、
 * `$HOME/`、`$HOME/Documents` 拦，`$HOME/.cache/x/y` 放行；展开形状不可判时保守拦下。
 * @param target 待判路径（词值或归一值）
 * @param home `os.homedir()`
 * @returns 是否属于「删了就是灾难」的家目录目标
 */
function isHomeDisasterPath(target: string, home: string): boolean {
  if (target === home) {
    return true;
  }
  if (!target.startsWith(`${home}/`)) {
    return false;
  }
  const folded = foldHomeTail(target.slice(home.length + 1));
  return !folded.includes("/") || folded.split("/").includes("..");
}

/** 波浪号形态映射成家目录绝对形态（`~`→home、`~/x`→home/x），供同一把尺子复用。 */
function tildeHomePath(value: string, home: string): string {
  return value === "~" ? home : `${home}${value.slice(1)}`;
}

/** 变量形态（`$HOME` / `${HOME}`）标记之后的尾巴：`$HOME/x` → `/x`、`${HOME}` → 空串。
 *  标记后没有闭合花括号（畸形输入）按空尾处理——那形退回「家目录本身」，保守。 */
function homeVarTail(value: string): string {
  if (HOME_EXPANSION_RE.test(value)) {
    const end = value.indexOf("}");
    /* v8 ignore next 1 —— 未闭合形态在 lexer 那一层已升级为"需确认"，到不了这里；
       留着是纯函数自己的保护（畸形输入按空尾 = 家目录本身处理）。 */
    return end === -1 ? "" : value.slice(end + 1);
  }
  return value.slice("$HOME".length);
}

/** 变量形态的灾难判据：与字面 / 波浪号两形**同一把尺子**（家目录本身、直接子项、含 `..`）。
 *  尾巴不以 `/` 开头时（`${HOME:-/}x` 这类展开形状不可判）保持保守拦下。 */
function isHomeVarDisaster(value: string, home: string): boolean {
  const tail = homeVarTail(value);
  if (tail !== "" && !tail.startsWith("/")) {
    return true;
  }
  return isHomeDisasterPath(`${home}${tail}`, home);
}

/** 花括号展开的预算：超过即按"形状不可判"处理（绝对路径 fail-closed）。 */
const BRACE_EXPANSION_BUDGET = 64;

/** 第一个参与花括号展开的 `{`；跳过 `${…}`（参数展开不归这条判据管）。 */
function braceOpenIndex(word: string): number {
  let found = -1;
  for (let i = 0; i < word.length && found === -1; i += 1) {
    const ch = word.charAt(i);
    if (ch === "$" && word.charAt(i + 1) === "{") {
      const skip = word.indexOf("}", i + 2);
      if (skip === -1) {
        break;
      }
      i = skip;
    } else if (ch === "{") {
      found = i;
    }
  }
  return found;
}

/** 词里是否还有不属于 `${…}` 的花括号（字面花括号或残缺形态）。 */
function hasLiteralBrace(word: string): boolean {
  let found = false;
  for (let i = 0; i < word.length && !found; i += 1) {
    const ch = word.charAt(i);
    if (ch === "$" && word.charAt(i + 1) === "{") {
      const skip = word.indexOf("}", i + 2);
      if (skip !== -1) {
        i = skip;
      }
    } else if (ch === "{" || ch === "}") {
      found = true;
    }
  }
  return found;
}

/** 与 `open` 处配对的 `}`；不配对返回 -1。 */
function matchingBrace(word: string, open: number): number {
  let depth = 0;
  let found = -1;
  for (let i = open; i < word.length && found === -1; i += 1) {
    const ch = word.charAt(i);
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        found = i;
      }
    }
  }
  return found;
}

/** 按顶层逗号切备选项（嵌套花括号里的逗号不切）。 */
function splitBraceAlternatives(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner.charAt(i);
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      parts.push(inner.slice(from, i));
      from = i + 1;
    }
  }
  if (parts.length === 0) {
    return [inner];
  }
  parts.push(inner.slice(from));
  return parts;
}

/** 闭区间序列（含降序与显式步长）；非安全整数、零步长或超预算返回 null。
 *  终止条件用**预算算出的固定次数**，不依赖 `current` 的数值比较：超出安全整数后
 *  `current += 1` 可能不再前进，单靠边界判断会死循环。 */
function rangeWords(
  start: number,
  end: number,
  step: number,
  render: (current: number) => string,
): string[] | null {
  const magnitude = Math.abs(step);
  const count = Math.floor(Math.abs(end - start) / magnitude) + 1;
  let out: string[] | null = null;
  if (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    Number.isSafeInteger(step) &&
    step !== 0 &&
    Number.isSafeInteger(count) &&
    count <= BRACE_EXPANSION_BUDGET
  ) {
    out = [];
    const from = step < 0 ? end : start;
    const to = step < 0 ? start : end;
    const direction = from <= to ? 1 : -1;
    for (let index = 0; index < count; index += 1) {
      out.push(render(from + index * magnitude * direction));
    }
  }
  return out;
}

/** bash 数字范围的补零：一端带前导零时，另一端也按最长的字面宽度补零。 */
function braceNumberRenderer(width: number): (current: number) => string {
  return (current) => {
    if (width === 0) {
      return String(current);
    }
    const digits = String(Math.abs(current)).padStart(width - (current < 0 ? 1 : 0), "0");
    return current < 0 ? `-${digits}` : digits;
  };
}

/** 端点带前导零（`0` 本身不算）时启用 bash 的补零展开。 */
const BRACE_PADDED_RE = /^-?0\d/u;

/** `{a..c}` / `{a..z..2}` 序列；没匹配上返回 null。步长缺省为 1，0 由 rangeWords 判不可判。 */
function expandAlphaSequence(alpha: RegExpExecArray | null): string[] | null {
  return alpha === null
    ? null
    : rangeWords(
        /* v8 ignore start —— 正则已经保证两个分组存在；?? 只是类型层占位 */
        alpha.groups?.["start"]?.codePointAt(0) ?? 0,
        alpha.groups?.["end"]?.codePointAt(0) ?? 0,
        /* v8 ignore stop */
        Number(alpha.groups?.["step"] ?? "1"),
        String.fromCodePoint,
      );
}

/** `{1..3}` / `{a..c}` 序列；没有序列（含只有一组字面花括号）一律返回 null。 */
function expandBraceSequence(inner: string): string[] | null {
  const numeric = DANGER_RE.braceNumeric.exec(inner);
  const alpha = DANGER_RE.braceAlpha.exec(inner);
  let out: string[] | null;
  if (numeric === null) {
    out = expandAlphaSequence(alpha);
  } else {
    /* v8 ignore start —— 正则已保证两个分组存在；?? 只是类型层占位 */
    const startText = numeric.groups?.["start"] ?? "0";
    const endText = numeric.groups?.["end"] ?? "0";
    /* v8 ignore stop */
    const stepText = numeric.groups?.["step"];
    const width =
      BRACE_PADDED_RE.test(startText) || BRACE_PADDED_RE.test(endText)
        ? Math.max(startText.length, endText.length)
        : 0;
    out = rangeWords(
      Number(startText),
      Number(endText),
      stepText === undefined ? 1 : Number(stepText),
      braceNumberRenderer(width),
    );
  }
  return out;
}

/**
 * 展开一个词的第一组花括号。返回替换后的词（可能还含后面的花括号）；形状不可判返回 null
 * ——没有逗号也没有序列的字面花括号（`{a}`）同样算不可判：bash 不展开它，而把带花括号的
 * 名字当普通路径判会给出"安全"的假象。
 */
function expandOne(word: string): string[] | null {
  let out: string[] | null;
  const open = braceOpenIndex(word);
  if (open === -1) {
    out = null;
  } else {
    const close = matchingBrace(word, open);
    if (close === -1) {
      out = null;
    } else {
      const prefix = word.slice(0, open);
      const suffix = word.slice(close + 1);
      const inner = word.slice(open + 1, close);
      const choices = splitBraceAlternatives(inner);
      const expanded = choices.length > 1 ? choices : expandBraceSequence(inner);
      out = expanded === null ? null : expanded.map((choice) => `${prefix}${choice}${suffix}`);
    }
  }
  return out;
}

/**
 * bash 花括号展开的纯词法子集（`{a,b}`、序列、嵌套）。返回 null 表示形状不可判：
 * 超出预算、残缺花括号、不认识的序列，或 bash 本就不展开的字面花括号。
 *
 * 词值是 lexer 去过引号的一形，所以引号里的花括号也会被展开——方向是**多拦**：
 * 形状可判时多算一种形态只可能多拦，与"认不准就放行"的保守原则并不冲突。
 */
function expandBraces(word: string, budget = BRACE_EXPANSION_BUDGET): string[] | null {
  const pending = [word];
  const out: string[] = [];
  let failed = false;
  for (const current of pending) {
    if (failed) {
      break;
    }
    const settled = braceOpenIndex(current) === -1 && !hasLiteralBrace(current);
    if (settled) {
      out.push(current);
      failed = out.length > budget;
    } else {
      const next = expandOne(current);
      if (next === null) {
        failed = true;
      } else {
        pending.push(...next);
        failed = pending.length > budget;
      }
    }
  }
  return failed ? null : out;
}

/**
 * **POSIX 轨道**的灾难性删除目标：根 / 家目录（**变量与字面路径同判**）/ 系统前缀 / 上跳 /
 * 当前目录，绝对路径的 glob 形态（`/*`、`/usr/**`）等价于其目录本身。
 * 家目录取 `os.homedir()`（只读 HOME 环境变量，无 fs 访问）——`rm -rf /Users/<user>`
 * 与 `rm -rf $HOME` 是同一场灾难，只认变量形态等于给字面路径开了逃逸口。
 * Windows 形态（盘符根 / 系统+用户树 / UNC 共享根 / 反斜杠家目录 / `~\…` 波浪号根）不定义在这里，
 * 定义在 `isWindowsShapeTarget`，由 `catastrophicRm` 按 `windowsTrack` 另加一条 disjunct——
 * **两条轨道各读各的形**：本函数读词值（转义已落地），那条读源文本（反斜杠还在原位）。
 * 轨道不参与时（宿主非 Windows 且调用点不是 pwsh），`rm -rf C:\Windows` 删的是那个字面名的
 * 相对文件、`rm -rf ~\notes.txt` 删的是 `~notes.txt` 那样的相对文件（bash 实测把 `\n` 当转义、
 * 波浪号不展开）⇒ 一律回到本函数的结论，这是**正确语义**而不是漏拦。
 * @param value 词值（`lexTokens` 去过引号、落过转义的那一形）
 */
function isPosixDisasterTargetWord(value: string): boolean {
  const posixNormalized = path.posix.normalize(value);
  const posixTarget =
    posixNormalized.startsWith("/") && posixNormalized.includes("*")
      ? path.posix.join(posixNormalized.replace(DANGER_RE.trailingGlobStars, ""), ".")
      : posixNormalized;
  const home = os.homedir();
  if (isDeepHomeDescendant(posixTarget, home) && isDeepHomeDescendant(value, home)) {
    return false;
  }
  return (
    posixTarget === "/" ||
    isHomeDisasterPath(posixTarget, home) ||
    isHomeDisasterPath(value, home) ||
    ((value === "~" || value.startsWith("~/")) &&
      isHomeDisasterPath(tildeHomePath(value, home), home)) ||
    ((HOME_VAR_RE.test(value) || HOME_EXPANSION_RE.test(value)) &&
      isHomeVarDisaster(value, home)) ||
    USER_HOME_RE.test(value) ||
    (GLOB_METACHAR_RE.test(posixNormalized) &&
      absoluteGlobCouldHit(posixNormalized, [home, ...SYSTEM_PATH_PREFIXES])) ||
    posixTarget === "." ||
    posixTarget === ".." ||
    posixTarget.startsWith("../") ||
    SYSTEM_PATH_PREFIXES.some(
      (prefix) => posixTarget === prefix || posixTarget.startsWith(`${prefix}/`),
    )
  );
}

/**
 * 灾难目标判定：词值里含花括号时先按 shell 语义展开，任一展开结果命中受保护即判灾难。
 * 展开形状不可判（超预算 / 残缺 / 不认识的序列）时，绝对路径与家目录/变量形态按灾难处理
 * ——"看不懂"落在多拦的一侧。
 */
function isPosixDisasterTarget(value: string): boolean {
  const expanded = expandBraces(value);
  if (expanded === null) {
    return value.startsWith("/") || value.startsWith("~") || value.startsWith("$");
  }
  return expanded.some((word) => isPosixDisasterTargetWord(word));
}

/** 重定向词：`>out`、`2>err`、`>>log`、`<in`、`2>&1` 这类**操作符与操作数粘连**的整个词。
 *  操作数从来不是命令的参数：`rm -rf ./build > /dev/null` 里 `/dev/null` 不是要删的东西，
 *  把它收进目标会让这条最常见的平静命令被判成灾难删除（实测的确如此）。
 *  单独的 `>` / `<` 不在此列——它要等下一词才知道操作数是谁，而 `<( … )` 过程替换在词法层
 *  正好产出孤立的 `<`，那个必须留给结构判据（`sh <(curl …)` 靠它认「取回即执行」）。 */
const RM_REDIRECT_WORD_RE = /^(?:\d*|&)(?:>>?|<<?)(?!\()\S*$/u;
/** 重定向操作符**自身**是独立词的那一个（`rm -rf a > b` 里的 `>`、`2> b` 里的 `2>`）。 */
const RM_REDIRECT_OPERATOR_RE = /^(?:\d*|&)(?:>>?|<<?)$/u;
/**
 * 这一个词要跳几格：0 = 普通参数，1 = 重定向整个（操作数与操作符粘连），
 * 2 = 独立操作符连带它的操作数（操作数从来不是命令的实参）。
 *  先判独立操作符：含粘连形态的那条正则带 `\S*`，孤立操作符也能被它匹配上。
 *  段尾落单的操作符（`rm -rf a <`）没有操作数可跳，返回 2 会直接落到表尾。
 */
const redirectSkipOf = (value: string): number => {
  if (RM_REDIRECT_OPERATOR_RE.test(value)) {
    return 2;
  }
  return RM_REDIRECT_WORD_RE.test(value) ? 1 : 0;
};

/** rm 一系参数走查的可变状态。 */
interface RmWalk {
  args: readonly ShellToken[];
  cmdDialect: boolean;
  pos: number;
  flags: string[];
  targets: ShellToken[];
  /** `--` 之后一律目标，不再按旗标形状过滤。 */
  literal: boolean;
}

/** 该词是不是旗标（POSIX/pwsh 的 `-…`，或 cmd 内建的 `/x` 方言）。 */
const isRmFlagWord = (walk: RmWalk, token: ShellToken): boolean =>
  token.value.startsWith("-") || (walk.cmdDialect && CMD_FLAG_WORD_RE.test(token.value));

/** 带值参数的处置：吃掉两格，取值按角色可能成为目标。 */
interface RmValueArg {
  consumed: number;
  target: ShellToken | undefined;
}

/**
 * 带取值的 pwsh 参数：`-Path ~` 的取值就是要删的路径（进目标），`-Exclude ~` 的取值
 * 只是模式（既不是目标也不是旗标）。下一词是旗标形（`-Filter -Force ~`）时不算取值——
 * pwsh 那里是"缺参数值"的报错形态，剩下的词继续按各自角色走。不是带值参数给 undefined。
 */
function rmValueArg(walk: RmWalk, pos: number, token: ShellToken): RmValueArg | undefined {
  const value = walk.args[pos + 1];
  const role = psValueRole(token.value);
  let out: RmValueArg | undefined;
  if (role !== undefined && value !== undefined && !value.value.startsWith("-")) {
    out = { consumed: 2, target: role === "path" ? value : undefined };
  }
  return out;
}

/**
 * rm 参数分区走一步：按这一个词的形状决定它归命令行旗标、目标，还是根本不该进这两边。
 *  重定向（含粘连操作数与独立操作符两种形态）两者都不进——它的操作数是文件描述符的位置，
 *  从来不是命令实参；`rm -rf ./build > /dev/null` 里 `/dev/null` 不是要删的东西。
 */
function advanceRmWalk(walk: RmWalk): void {
  const word = walk.args[walk.pos];
  /* v8 ignore next 3 —— partitionRmArgs 的 while 条件已保证下标在界内 */
  if (word === undefined) {
    return;
  }
  const skip = redirectSkipOf(word.value);
  if (skip > 0) {
    walk.pos += skip;
    return;
  }
  const valueArg = walk.literal ? undefined : rmValueArg(walk, walk.pos, word);
  if (!walk.literal && word.value === "--") {
    walk.literal = true;
    walk.pos += 1;
  } else if (valueArg !== undefined) {
    if (valueArg.target !== undefined) {
      walk.targets.push(valueArg.target);
    }
    walk.pos += valueArg.consumed;
  } else if (!walk.literal && isRmFlagWord(walk, word)) {
    walk.flags.push(word.value);
    walk.pos += 1;
  } else {
    walk.targets.push(word);
    walk.pos += 1;
  }
}

/** rm 的参数分区（`hasForceRecursive` 与目标判定的输入）：命令行旗标与目标各取其一。
 *  `--` 之后一律目标（POSIX/pwsh 同规则），不按旗标形状过滤——两侧若不一致，
 *  `rm -rf ~ -- -weird` 里那个 `-weird` 会被当旗标丢掉，而它其实是文件名。
 *  带取值的 pwsh 参数按 `PS_VALUE_PARAM_ROLES` 的角色处理：实测
 *  `Remove-Item -Exclude ~ -Recurse ./build` 把 `-Exclude` 的取值 `~` 当成了删除目标（误拦）。 */
function partitionRmArgs(
  args: readonly ShellToken[],
  cmdDialect: boolean,
): { flags: string[]; targets: ShellToken[] } {
  const walk: RmWalk = { args, cmdDialect, pos: 0, flags: [], targets: [], literal: false };
  while (walk.pos < args.length) {
    advanceRmWalk(walk);
  }
  return { flags: walk.flags, targets: walk.targets };
}

/** 单个目标词是否落在灾难目标集合内。`catastrophicRm` 与 `find`/`xargs` 删除规则
 *  共用这一份判据——两处各写一遍时，"rm 认的目标"与"find 认的目标"迟早会漂。 */
function isDisasterToken(token: ShellToken, windowsTrack: boolean): boolean {
  return (
    [token.value, token.raw]
      .filter((form) => form.length > 0)
      .some(
        (form) =>
          ENV_SYSTEM_ROOT_RE.test(form) ||
          ENV_USER_ROOT_RE.test(form) ||
          isPosixDisasterTarget(form),
      ) ||
    (windowsTrack && isWindowsShapeTarget(token.raw, os.homedir()))
  );
}

/**
 * 单段（已按候选头切好）：灾难删除？目标含家/根/系统前缀/上跳即拦；项目内相对路径放行。
 *  命令用词（RM_BIN_WORDS）覆盖 rm + pwsh 原生命令/别名 + cmd 内建，比对一律小写；
 *  `/s` `/q` `/f` 旗标方言只在 CMD_BUILTINS 上启用（同形的 POSIX 绝对路径必须是目标）。
 *  @param tokens 已剥包装词、以命令头起手的**词**（值与源文本两形都在，目标按轨道选形）
 *  @param windowsDialect 调用点是 Windows shell 方言（工具身份），与宿主平台合并后
 *         决定 Windows 字形轨道这一条参不参与
 */
function catastrophicRm(
  head: ShellToken,
  tokens: readonly ShellToken[],
  windowsDialect: boolean,
): BashVerdict | undefined {
  const bin = rmBinOf(head);
  let result: BashVerdict | undefined;
  const cmdDialect = CMD_BUILTINS.has(bin);
  const psParamTrack = bin === "remove-item" || bin === "ri";
  const psAliasTrack = windowsDialect && CMDLET_ALIASES.has(bin);
  const windowsTrack = isWindowsHost() || windowsDialect;
  const { flags, targets } = partitionRmArgs(tokens.slice(1), cmdDialect);
  const psAliasRecurses =
    psAliasTrack && flags.some((word) => isPsParamAbbrev(word, "recurse") && !isPsSwitchOff(word));
  const disaster = (token: ShellToken): boolean => isDisasterToken(token, windowsTrack);
  if (
    (hasForceRecursive(flags, cmdDialect, psParamTrack) || psAliasRecurses) &&
    targets.some((target) => disaster(target))
  ) {
    const offending = [
      ...new Set(targets.filter((target) => disaster(target)).map((target) => target.raw)),
    ];
    result = { key: "rmrf", fix: { role: "disasterTarget", offending } };
  }
  return result;
}

/** 凭据目录**本身**（`.ssh` 不是 `.ssh/config`，`isSecretPath` 的凭据目录分支要求
 *  目录后还有分隔符）与 git 元数据目录（`.git` 不是 `.git/config`）。 */
const SECRET_DIR_SELF_RE = /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube|\.docker)(?:$|[\\/])/iu;
const GIT_METADATA_RE = /(?:^|[\\/])\.git(?:$|[\\/])/u;

function secretGlobCouldMatch(form: string): boolean {
  if (
    !GLOB_METACHAR_RE.test(form) ||
    !(isDotfileOnlyGlob(form) || SECRET_GLOB_STEM_RE.test(form))
  ) {
    return false;
  }
  const home = os.homedir();
  /* 家目录在 Windows 上是反斜杠串（`C:\Users\bob`），而 glob 正则把 `*` 编成 `[^/]*`、
     只认正斜杠——家目录那一支的候选若只给反斜杠形，`C:\Users\bob\.env*` 这类目标就永远
     匹配不上（POSIX 上同一条能命中，症状是「只有 Windows 漏拦」且没有任何门会响）。
     所以候选**两形都给**：原文与折叠成正斜杠的形。这与 `binForms`「两形都给、任一命中即算」
     是同一条纪律——路径分隔符的两种写法在判据眼里必须是同一个位置。 */
  const normalizedHome = home.replaceAll(String.fromCodePoint(92), "/");
  const homeCandidates = [home, normalizedHome];
  const variants = [form, form.replaceAll(String.fromCodePoint(92), "/")];
  return variants.some((variant) => {
    const re = globRegExp(variant.replace(DANGER_RE.trailingSlashes, ""));
    return SECRET_GLOB_PROBES.some((probe) => {
      const candidates = [probe, `./${probe}`, `~/${probe}`];
      for (const base of homeCandidates) {
        candidates.push(path.posix.join(base, probe));
      }
      return candidates.some((candidate) => re.test(candidate));
    });
  });
}

/** 单个字面形态是否命中凭据面；`isSecretPath` 与两个目录自检共用这一份词表。 */
function secretFormMatches(form: string): boolean {
  // oxlint-disable-next-line no-use-before-define -- isSecretPath 与 secretPathDeny 同文件、同词表；把整条密钥判据前移会牵动它依赖的解析器，保持调用点就近
  return isSecretPath(form) || SECRET_DIR_SELF_RE.test(form) || GIT_METADATA_RE.test(form);
}

/** 花括号展开失败时的保守处理：`prefix{.a,.b}` 的真前缀已经是凭据面，
 *  即使整词的形状不可判，也不能因为解析器放弃而当成普通路径放行。 */
function secretBracePrefixCouldMatch(form: string): boolean {
  const open = form.indexOf("{");
  if (open <= 0) {
    return false;
  }
  const prefix = form.slice(0, open);
  return (
    secretFormMatches(prefix) ||
    secretGlobCouldMatch(prefix) ||
    SECRET_DIR_SELF_RE.test(prefix) ||
    GIT_METADATA_RE.test(prefix)
  );
}

function secretFormCouldMatch(form: string): boolean {
  const expanded = expandBraces(form);
  if (expanded === null) {
    return (
      secretFormMatches(form) || secretGlobCouldMatch(form) || secretBracePrefixCouldMatch(form)
    );
  }
  return expanded.some(
    (candidate) => secretFormMatches(candidate) || secretGlobCouldMatch(candidate),
  );
}

function isSecretTarget(token: ShellToken, windowsTrack: boolean): boolean {
  const forms = windowsTrack ? [token.value, token.raw] : [token.value];
  return forms.some((form) => secretFormCouldMatch(form));
}

/** rm 家族的凭据/git 元数据删除：`rm .env`、`rm -rf .git`、`del .ssh` …
 *  沙箱只按路径放行，不区分密钥与普通文件；这一条与沙箱零重叠，不能让它让出。 */
function secretRmDanger(
  head: ShellToken,
  tokens: readonly ShellToken[],
  windowsDialect: boolean,
): BashVerdict | undefined {
  const bin = rmBinOf(head);
  let result: BashVerdict | undefined;
  if (bin !== "") {
    const { targets } = partitionRmArgs(tokens.slice(1), CMD_BUILTINS.has(bin));
    const windowsTrack = isWindowsHost() || windowsDialect;
    const offending = [
      ...new Set(
        targets
          .filter((target) => isSecretTarget(target, windowsTrack))
          .map((target) => target.raw),
      ),
    ];
    if (offending.length > 0) {
      result = { key: "secretDelete", fix: { role: "disasterTarget", offending } };
    }
  }
  return result;
}

/** 直接读文件的命令：目标里出现凭据面时，沙箱允许读，但语义上该问一次。 */
const READ_ALL_BIN_WORDS = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "bat",
  "strings",
  "xxd",
  "od",
  "base64",
]);
/** 直接读取凭据面的命令：`cat ~/.ssh/id_rsa`、`grep KEY .env`、`head -n 5 .env` …
 *  读不改变磁盘，沙箱不会拦；但凭据进入输出就可能被记录或外传，按需确认。 */
function secretReadDanger(
  head: ShellToken,
  tokens: readonly ShellToken[],
  windowsDialect: boolean,
): BashVerdict | undefined {
  const bin = binNameOf(head.value).toLowerCase();
  let result: BashVerdict | undefined;
  if (READ_ALL_BIN_WORDS.has(bin) || READ_PATTERN_FIRST_BIN_WORDS.has(bin)) {
    const windowsTrack = isWindowsHost() || windowsDialect;
    const offending = [
      ...new Set(
        readTargetTokens(bin, tokens.slice(1))
          .filter((target) => isSecretTarget(target, windowsTrack))
          .map((target) => target.raw),
      ),
    ];
    if (offending.length > 0) {
      result = { key: "secretRead", fix: { role: "disasterTarget", offending } };
    }
  }
  return result;
}

/** 取回内容的命令词：POSIX 三家之外还有 PowerShell 家族的 `Invoke-WebRequest`/
 *  `Invoke-RestMethod` 及其别名（`iwr`/`irm`）——Windows 上"下载即执行"的标准写法是
 *  `iwr -useb https://x | iex`，只认 curl/wget 就是现成的漏拦。大小写不敏感：cmdlet 名
 *  在真实脚本里大小写混写（文档常写 `Invoke-WebRequest`）。 */
const FETCH_VERBS = String.raw`\b(?:curl|wget|fetch|invoke-webrequest|invoke-restmethod|iwr|irm)\b`;
const FETCH_HEAD_RE = new RegExp(FETCH_VERBS, "iu");
const FETCH_IN_SUBST_RE = new RegExp(`<\\(\\s*${FETCH_VERBS}`, "iu");
/** 命令替换里的取回（`eval "$(curl x)"`）——模式二只认 `<()` 时这一形是现成的漏拦口。 */
const FETCH_IN_CMDSUBST_RE = new RegExp(`\\$\\(\\s*${FETCH_VERBS}`, "iu");

/** 单段：下载即执行？执行端是 shell/脚本解释器才拦；jq/grep 等接收端放行。
 *  入参是**结构视图**（引号内字面文本已清空、`$( )`/反引号体内保留），所以
 *  `echo "curl x | sh"` 放行而 `echo "$(curl x | sh)"` 照拦——后者实测真会执行。 */
function pipeToShell(unprefixed: string): BashVerdict | undefined {
  let result: BashVerdict | undefined;
  if (FETCH_HEAD_RE.test(unprefixed)) {
    const fetchIdx = unprefixed.search(FETCH_HEAD_RE);
    if (
      executorAfterPipe(unprefixed, fetchIdx) ||
      (substExecutorHead(unprefixed) &&
        (FETCH_IN_SUBST_RE.test(unprefixed) || FETCH_IN_CMDSUBST_RE.test(unprefixed)))
    ) {
      result = { key: "pipeShell" };
    }
  }
  return result;
}

/** 剥一层大括号包裹（`{ npm run dev; }`）：闭括号/分号可能是下一段的内容，按可选处理。 */
function peelBrace(src: string): string | undefined {
  const body = src.trim();
  let inner: string | undefined;
  if (body.startsWith("{")) {
    inner = body.slice(1).replace(DANGER_RE.trailingSegmentSeparators, "").trim();
  }
  return inner;
}

/**
 * 归一段：剥前导 `!`（取反不改变危险性质）与成对/残留的大括号包裹，返回命令体串。
 * 圆括号不再需要在此处理：splitTopLevel 已把 `(`、`)` 当段边界，
 * `(cd web && npm run dev)` 的内段本身就是独立段。
 */
function peelSeg(seg: string): string {
  let src = seg.trim().replace(DANGER_RE.leadingBangs, "");
  for (;;) {
    const inner = peelBrace(src);
    if (inner === undefined) {
      break;
    }
    src = inner;
  }
  return src;
}

/** 一次判定调用内复用的上下文：方言收窄只做**一次**，
 *  而不是每段、每个候选命令头都重建一遍。 */
interface DangerContext {
  windowsDialect: boolean;
  /** 本次档位下的实际处置（缺席 = 回落静态 `RULE_TIER`，见 `BashDangerOptions.severityOf`）。 */
  severityOf: ((verdict: BashVerdict) => RuleTier | "allow") | undefined;
}

function dangerContextOf(opts: BashDangerOptions): DangerContext {
  return {
    windowsDialect: opts.shellDialect === "windows",
    severityOf: opts.severityOf,
  };
}

// ── 执行上下文归一：包装词之后的二次执行与嵌套 shell 的 `-c` 体 ────────────────────
// 词表规则之外的处理始终是"无"（未知即放行，保守），但**执行上下文**必须归一：
// 换一层 shell、一层 eval 就绕开全部规则，等于没有闸门。

/** 可嵌套的执行上下文 shell 名（路径前缀形式 `/bin/bash` 同判）。与 `PIPE_EXECUTOR_NAMES`
 *  里的 shell 名同族，但**不含** source/`.`——它们的参数是文件，不是待解析的命令串。
 *  `fish`/`csh`/`tcsh` 也在这张表上：它们的 `-c` 体同样是要执行的命令串，
 *  不进名单就等于给"换一层冷门 shell"留了旁路（体内命令按 POSIX 形状判，
 *  这三家的**旗标**方言不同是已知近似，不为它猜方言）。 */
const SHELL_BIN_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);

/** 自己也带「`-c` 后跟一整条命令串」语义的包装词：它们的体与 shell 的 `-c` 同判。
 *  `ssh` 的体可以不带 `-c`（`ssh host "cmd"` 直接给位置串），那一支由
 *  `sshPositionalBody` 单独取，见下。 */
const BODY_CARRYING_WRAPPERS = new Set(["su", "runuser", "script", "flock"]);

/** **PowerShell 家族**段头。`.exe` 形同判：`powershell.exe` 才是 Windows 上
 *  模型最常照抄的名字，而"`.exe` 算不算命令词"这条只在这一个家族上放宽——`cmd.exe` 仍
 *  按已登记边界处理（`cmd` 当段头时判据看不到它下面那条命令）。名字比较一律先转小写：Windows 的命令名
 *  与旗标都大小写不敏感（`PowerShell`、`-COMMAND` 都合法），而 POSIX 那几张表按原形比。 */
const PSHELL_BIN_NAMES = new Set(["pwsh", "pwsh.exe", "powershell", "powershell.exe"]);

/** 取代码串的旗标：`-c`/`-Command` 与 Windows 传统的 `/c`、`/command` 分写形。 */
const PSHELL_CODE_FLAGS = new Set(["-c", "/c", "-command", "/command"]);

/** 体**注定看不见**的旗标：`-File` 的体在磁盘上、`-EncodedCommand` 的是 base64 ⇒ 需确认。
 *  不收的缩写：`-e` 在 Windows PowerShell 里是 `-ExecutionPolicy`（带值、不是代码），
 *  把它当不透明旗标会把 `powershell -ex bypass -Command "…"` 这类正常写法一起拖成需确认；
 *  `-f` 只在不与 `-Format`/`-fi` 冲突时才是 `-File`，这里保守收全名与 pwsh 官方短形 `-file`。 */
const PSHELL_OPAQUE_FLAGS = new Set([
  "-file",
  "/file",
  "-encodedcommand",
  "/encodedcommand",
  "-enc",
  "/enc",
]);

/** POSIX 的 `eval`：它的**全部**参数用空格接起来再当命令串执行（实测
 *  `eval "rm -rf /"` 直接跑），所以取体是 join 而非只取一个——与 shell 的 `-c` 相反。 */
const EVAL_BIN_NAMES = new Set(["eval"]);

/** `-c` 体下钻的最大层数。每层至少吃掉 `bash -c ` 两词，故递归必然终止；但**终止≠有界**：
 *  栈深与每层 O(输入长度) 的成本都得由本上限给出。
 *  取 16 的依据是"真 bash 收得下的最深套娃"：POSIX 单引号套娃每加一层长度约 ×4
 *  （`'` → `'\''`），实测第 10 层 932KB、第 11 层 3.7MB，而本机 ARG_MAX=1MB（execve 参数
 *  上限），即第 10 层之外这种命令根本进不了进程——16 层已全部命中，留了余量。
 *  上限之上的形态只剩"里面那条命令我一眼没看到"，故按需确认处理，不再按放行
 *  （见文件头例外条款）。判定本身仍是每层 O(输入长度)、共 16 层，线性。 */
const NESTED_SHELL_MAX_DEPTH = 16;

/** 一次执行上下文读取的三种结论（判别联合：不把"本就没有体"和"取不出体"塌成同一个
 *  undefined——前者是良性，后者要升级为需确认）。 */
type NestedShellVerdict =
  // 可靠取到命令体：交回 commandDanger 递归判定。`windowsFace` = 这体该按 Windows 读法判
  // （段头是 PowerShell 家族 ⇒ 不管外层调用点是 `bash` 还是 `pwsh`，那一层读源的就是 pwsh）
  | { kind: "body"; body: string; windowsFace: boolean }
  // 段头不是执行上下文 / 没有取体旗标 / 旗标后没有参数：本段没有下钻（不是"取不出"）
  | { kind: "none" }
  // 实际执行词是**非 shell 的代码串解释器**（语言层的动作不在词法上）：与"壳的体取不出"分开，
  // 因为处置不同——代码串可发起网络/进程副作用，不能按沙箱仍保护写入而放行。
  | { kind: "interpreter" }
  // 看不见要做什么：体取不出可靠文本（引号未闭合、体内残留落单引号）、体在磁盘或 base64 里
  // （`-File`、`-EncodedCommand`）⇒ 由调用方升级为需确认
  | { kind: "opaque" };

/** 命令串形态的判据：含空白或 shell 元字符（`;` `|` `$(` 反引号 `&&`）才像"一整条命令"，
 *  单纯一个词（`ls`/`uptime`）按位置参数对待、不下钻。 */
const COMMAND_STRING_RE = /[\s;|&$`()<>]/u;

/**
 * `ssh` 段里**目标名之后**的那些词（已滤掉空词）。
 *
 * @param words - 该段的词
 * @returns 目标之后的词；没有目标时为空数组
 */
function sshTailAfterTarget(words: readonly string[]): readonly string[] {
  /* v8 ignore next —— 表里确有 ssh；?? 只是类型层占位 */
  const valueFlags = ownLookup(PREFIX_VALUE_FLAGS, "ssh") ?? [];
  let index = 1;
  while (index < words.length) {
    /* v8 ignore next */
    const word = words[index] ?? "";
    if (word.startsWith("-")) {
      index += valueFlags.includes(word) && words[index + 1] !== undefined ? 2 : 1;
    } else if (word.length > 0) {
      return words.slice(index + 1).filter((item) => item.length > 0);
    } else {
      index += 1;
    }
  }
  return [];
}

/**
 * `ssh <目标> "<命令串>"` 的取体：跳过选项（含带值的那几个）与目标名，剩下的**最后一个**
 * 若像命令串就取出来。取不到给 undefined（`ssh host` 只是登录，没有体）。
 *
 * @param words - 该段的词
 * @returns 待下钻的命令串，或 undefined
 */
function sshPositionalBody(words: readonly string[]): string | undefined {
  const afterTarget = sshTailAfterTarget(words);
  const last = afterTarget.at(-1);
  const usable = last !== undefined && COMMAND_STRING_RE.test(last);
  return usable ? last : undefined;
}

/** 命令词位置是命令替换的形状：段首就是 `$(` 或反引号。 */
const SUBSTITUTION_AT_HEAD_RE = /^\s*(?:\$\((?<dollar>[^()]*)\)|`(?<backtick>[^`]*)`)/u;

/**
 * 命令词位置被命令替换占据、且替换体里带危险命令词形。
 *
 * `$(echo rm) -rf ~` 与 `` `echo rm` -rf ~ `` 在真 bash 里就是 `rm -rf ~`；而
 * `VERSION=$(git describe) && echo $VERSION`、`echo "$(date)"` 这类良性替换不该被拦。
 * 判据因此收窄成：**段首**是替换 + **替换体里出现 rm 词表**，两件同时成立才升级。
 *
 * @param command - 已归一的命令串
 * @returns 需确认的结论，或 undefined
 */
function substitutionMentionsDanger(command: string): boolean {
  // 同一道廉价前置：绝大多数命令里没有 `$(`/反引号，正则的 exec 在 2 万字符上仍是 O(n)，
  // 而这一层会被每一层递归调用一次。
  if (!command.includes("$(") && !command.includes("`")) {
    return false;
  }
  const match = SUBSTITUTION_AT_HEAD_RE.exec(command);
  const groups = match?.groups;
  const inner = groups?.["dollar"] ?? groups?.["backtick"] ?? "";
  const mentionsRm = lexTokens(inner).some((token) =>
    RM_BIN_WORDS.has(binNameOf(token.value).toLowerCase()),
  );
  return mentionsRm;
}

/** `${IFS}` 的展开值。POSIX 定义是「空格 / 制表符 / 换行」三个字符，这里按空白归一。 */
const IFS_EXPANSION_RE = /\$\{IFS\}|\$IFS\b/gu;

/**
 * 把 `${IFS}` / `$IFS` 归一成空格。
 *
 * 这是**按真 shell 的读法**归一，不是放宽：IFS 就是字段分隔符，展开后与写一个空格等价。
 * 不归一的话该形会把 `rm` 与 `-rf` 粘成一个词，判定域里根本看不到 rm。
 *
 * @param command - 模型给的命令串
 * @returns 归一后的命令串
 */
function normalizeIfs(command: string): string {
  return command.includes("IFS") ? command.replaceAll(IFS_EXPANSION_RE, " ") : command;
}

/** `env -S` / `--split-string` 的体：它把取值按 shell 词法拆成命令与参数，
 *  所以取旗标后的**全部**词按空格相接才是实际被执行的那条命令。贴写形同样认：
 *  `-Srm -rf /` 与 `--split-string=rm -rf /` 在 GNU env 下就是 `rm` 带参数。 */
function envSplitBodyOf(words: readonly string[]): string | undefined {
  let body: string | undefined;
  for (const [offset, word] of words.slice(1).entries()) {
    const index = offset + 1;
    const sIndex = shortCodeIndex(word, "S");
    if (word === "--split-string") {
      body = words.slice(index + 1).join(" ");
    } else if (word.startsWith("--split-string=")) {
      body = [word.slice("--split-string=".length), ...words.slice(index + 1)].join(" ");
    } else if (sIndex !== -1) {
      body = [word.slice(sIndex + 1), ...words.slice(index + 1)]
        .filter((part) => part.length > 0)
        .join(" ");
    } else if (word === "--") {
      break;
    }
    if (body !== undefined) {
      break;
    }
  }
  return body;
}

/** shell 系段头（含 `su`/`runuser`/`script`/`flock` 这类带 `-c` 的包装词、`env -S`
 *  与 `ssh`）的取体：`-c` 只取紧跟该旗标的**那一个**参数；`ssh` 没有 `-c` 时退回
 *  最后一个像命令串的位置参数。段头不在这些形态里则 undefined。 */
function codeBodyOf(words: readonly string[], bin: string): string | undefined {
  let body: string | undefined;
  if (SHELL_BIN_NAMES.has(bin) || BODY_CARRYING_WRAPPERS.has(bin)) {
    const flag = codeFlagOf(
      words,
      (word) =>
        shortCodeIndex(word, "c") !== -1 || word === "--command" || word.startsWith("--command="),
    );
    if (flag !== undefined) {
      const attachedAt = shortCodeIndex(flag.word, "c");
      if (flag.word.startsWith("--command=")) {
        body = flag.word.slice("--command=".length);
      } else if (attachedAt !== -1 && attachedAt < flag.word.length - 1) {
        body = flag.word.slice(attachedAt + 1);
      } else {
        body = words[flag.index + 1];
      }
    }
  }
  if (body === undefined && bin === "env") {
    body = envSplitBodyOf(words);
  }
  if (body === undefined && bin === "ssh") {
    body = sshPositionalBody(words);
  }
  return body;
}

/** 段头是不是 PowerShell 家族（比较前先转小写：Windows 的命令名大小写不敏感）。 */
const isPshellHead = (bin: string): boolean => PSHELL_BIN_NAMES.has(bin.toLowerCase());

/** PowerShell 的取体旗标位（大小写与 `/` 分隔形都认）。 */
function pshellFlagIndex(words: readonly string[], flags: ReadonlySet<string>): number {
  return words.findIndex((word, index) => index > 0 && flags.has(word.toLowerCase()));
}

/**
 * PowerShell 的 `-Command` 体：其后**全部**参数以空格相接后执行（PowerShell 自己就把剩余
 * 参数 join 成一条命令），与 POSIX `-c`「只取紧跟那一个、其余是 `$0`/`$1`」正相反。
 */
function powershellBody(words: readonly string[]): string | undefined {
  const index = pshellFlagIndex(words, PSHELL_CODE_FLAGS);
  return index === -1 ? undefined : words.slice(index + 1).join(" ");
}

/** 没有取体旗标、却点了 `-File`/`-EncodedCommand` ⇒ 要执行的东西不在输入里。 */
function powershellBodyHidden(words: readonly string[]): boolean {
  return pshellFlagIndex(words, PSHELL_OPAQUE_FLAGS) !== -1;
}

/** 三种执行上下文段头各自的取体法：PowerShell 与 `eval` 都把剩余参数空格相接，POSIX shell
 *  的 `-c` 只取紧跟的那一个（其余是 `$0`/`$1`）。 */
function faceBodyOf(words: readonly string[], bin: string, pshell: boolean): string | undefined {
  if (pshell) {
    return powershellBody(words);
  }
  if (EVAL_BIN_NAMES.has(bin)) {
    return words.slice(1).join(" ");
  }
  return codeBodyOf(words, bin);
}

/**
 * shell / `eval` / PowerShell 段的取体：POSIX shell 的 `-c` 只取紧跟的那一个参数（其余是
 * `$0`/`$1`，实测 `bash -c "true" "echo NOT-EXECUTED"` 第二个没执行），`eval` 与 PowerShell
 * 的 `-Command` 都把**剩余参数空格相接**后执行。取不到体（没有旗标、体是空串）给 kind "none"，
 * 文本不可靠（段级或体内引号未闭合）给 kind "opaque"。
 *
 * 引号判定读 `command-segments` 的 `hasUnclosedQuote`（与切词、断段同一台状态机，不会两台
 * 机器互相打脸）：段级未闭合 ⇒ 体必是残段；体内落单引号 ⇒ 切词吞掉的是配对引号，重接出的
 * 词边界与 shell 看到的不等价（`bash -c 'echo " ; vite'` 即此）。
 */
function shellBodyVerdict(segText: string, words: readonly string[]): NestedShellVerdict {
  const [head] = words;
  const bin = head === undefined ? "" : binNameOf(head);
  const pshell = isPshellHead(bin);
  let verdict: NestedShellVerdict = { kind: "none" };
  const body = faceBodyOf(words, bin, pshell);
  if (body !== undefined && body.length > 0) {
    verdict =
      hasUnclosedQuote(segText) || hasUnclosedQuote(body)
        ? { kind: "opaque" }
        : { kind: "body", body, windowsFace: pshell };
  } else if (pshell && powershellBodyHidden(words)) {
    verdict = { kind: "opaque" };
  }
  return verdict;
}

/**
 * 实际执行词是执行上下文时取出**要执行的那条命令串**。五条路分别是各自的 shell 语义：
 * - POSIX shell 的 `-c`：紧跟的那一个参数才是命令串，其后是 `$0`/`$1`（实测 `bash -c "true"
 *   "echo NOT-EXECUTED"` 只跑 `true`）——把它们一并接进命令体会把无害命令判成危险
 *   （`bash -c 'true' 'x; npm run dev'` 即此）；
 * - `eval`：全部参数空格相接后执行 ⇒ join；
 * - PowerShell 家族：`-c`/`-Command`（含 `/c`、`/command`）之后**全部**参数空格相接后执行
 *   ⇒ join，且体按 Windows 读法判（`windowsFace`）；点了 `-File`/`-EncodedCommand` 而没有
 *   取体旗标 ⇒ 要执行的东西不在输入里，按"看不见"升级；
 * - `ssh`：`-c` 体按 POSIX shell 读；没有 `-c` 时最后一个像命令串的位置参数也是体
 *   （`ssh host "cmd"` 直接给串）；
 * - 非 shell 解释器的 `-c`/`-e`：语言层动作不在词法上 ⇒ kind "interpreter"（需确认）。
 * 体为空串（`bash -c "" rm -rf /`）给 "none"：实测 bash 什么都不执行，后面的词是 `$0`。
 */
function nestedShellVerdictOf(segText: string, words: readonly string[]): NestedShellVerdict {
  return codeInterpreterHead(words) ? { kind: "interpreter" } : shellBodyVerdict(segText, words);
}

/** 严重度次序：`allow` < `ask` < `deny`（数字只用于比较，不对外）。 */
const SEVERITY_RANK: Readonly<Record<RuleTier | "allow", number>> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

/** 这条命中在**本次判定**下的严重度（给了 `severityOf` 就按实际处置，否则回落静态表）。 */
const severityIn = (ctx: DangerContext, verdict: BashVerdict): number =>
  SEVERITY_RANK[ctx.severityOf?.(verdict) ?? RULE_TIER[verdict.key]];

/**
 * 严重度择优：更严重的档压过较弱的；**同档先到先得**（先命中的那个更贴近模型写的那一段）。
 *
 * 为什么必须有它：`commandDanger` 若"首命中即返回"，
 * 而一个 `ask` 档命中会**让扫描提前收工**——`git push -f && rm -rf ~` 里第一段是 ask，
 * 函数当场返回，`rm -rf ~` **从未被判定**。宿主只在结论是 allow 时才 dispatch，而 guard
 * 读到的又正是这个 ask 结论，于是用户点了"允许"之后灾难照常执行。所以扫描要一直走到
 * 拿到 `deny` 为止，`ask` 只是记下来的备选。
 *
 * 严重度按**本次档位的实际处置**求值（见 `BashDangerOptions.severityOf`）：按静态表排序会把
 * "本档已放行的前段"排在"本档仍要拦的后段"之前，从而把后者整个吞掉。逐命中求值还让调用点
 * 把"稍后会让给沙箱的那一个"排成 `allow`，扫描因此不会在它那里收工。
 */
function preferSevere(
  ctx: DangerContext,
  current: BashVerdict | undefined,
  candidate: BashVerdict | undefined,
): BashVerdict | undefined {
  let result = current;
  if (
    candidate !== undefined &&
    (result === undefined || severityIn(ctx, candidate) > severityIn(ctx, result))
  ) {
    result = candidate;
  }
  return result;
}

/** 拿到本档最严重的那一档（`deny`）了吗——拿到了就可以停止扫描，后续候选改变不了结论。 */
const settled = (ctx: DangerContext, verdict: BashVerdict | undefined): boolean =>
  verdict !== undefined && severityIn(ctx, verdict) === SEVERITY_RANK.deny;

/**
 * 一条按**段头命令词**分派的规则。
 *
 * `matchesHead` 是 `run` 的过滤器，也是这条规则的**性能前提**：包装词段会把其后每个
 * "像命令"的词位都列为候选（`sudo a b c …` 有 O(n) 个），若每个候选都 `slice` 一次再让五条
 * 规则各扫一遍尾，整体是 O(n²)——实测 8000 词要 18 秒，而宿主同步主路径上这就是一次卡死。
 *
 * 两半必须写在同一个对象里：`matchesHead` 若比 `run` 认的词表**窄**，症状是候选点位静默
 * 消失（规则还在，却再没人传给它），与 #85 的包装词漂移是同一类病，所以不另建一张平行词表。
 */
interface HeadRule {
  /** 这个候选头词是否**可能**命中本规则（超集过滤器，宁可多留不可少留）。 */
  matchesHead: (head: ShellToken, ctx: DangerContext) => boolean;
  /** `head` 就是 `candidate[0]`（同一个 token）。单独传是因为 `matchesHead` 已经判过它：
   *  规则体内再写一遍"取不到头就跳过"的守卫，那个守卫在这一层之后就是一条永假的死分支。 */
  run: (
    head: ShellToken,
    candidate: readonly ShellToken[],
    ctx: DangerContext,
  ) => BashVerdict | undefined;
}

/** 迁移命令的命令头：工具本体（`rails`/`manage.py`）**或**它的启动器（`python`/`npx`）。
 *  `migrateDanger` 按"命令位置 + 动作词"对判，真正的命令词常是启动器的参数，两种都要留。 */
const MIGRATE_HEADS: ReadonlySet<string> = new Set([
  ...MIGRATE_LAUNCHERS,
  ...MIGRATE_PAIRS.map(([bin]) => bin),
]);

/** git 族的段头判据（`gitBypass` 与 `gitDestructiveOf` 同源，两处都从这一个函数取）。 */
const isGitHead = (head: ShellToken): boolean => isExactBinIn(head, GIT_BIN_NAMES);

/** 按段头分派的规则表（git 两族 / 基础设施与迁移 / `gh` 远端破坏 / 密钥读取 / 密钥删除 /
 *  灾难删除），顺序即聚合顺序；`pipeShell` 与 `find`/`xargs` 由调用点单独先判。 */
const COMMAND_RULES: readonly HeadRule[] = [
  {
    matchesHead: (head) => isGitHead(head),
    run: (_head, candidate) => gitBypass(candidate),
  },
  {
    matchesHead: (head) => isGitHead(head),
    run: (_head, candidate) => gitDestructiveOf(candidate),
  },
  {
    matchesHead: (head) => {
      const bin = binNameOf(head.value).toLowerCase();
      return (
        ownLookup(INFRA_DESTRUCTIVE, bin) !== undefined ||
        MIGRATE_HEADS.has(bin) ||
        isPythonInterpreterName(bin)
      );
    },
    run: (head, candidate) => infraDestructiveOf(head, candidate),
  },
  {
    matchesHead: (head) => binNameOf(head.value).toLowerCase() === "gh",
    run: (head, candidate) => ghDestroyDanger(head, candidate),
  },
  {
    matchesHead: (head) => {
      const bin = binNameOf(head.value).toLowerCase();
      return READ_ALL_BIN_WORDS.has(bin) || READ_PATTERN_FIRST_BIN_WORDS.has(bin);
    },
    run: (head, candidate, ctx) => secretReadDanger(head, candidate, ctx.windowsDialect),
  },
  {
    matchesHead: (head) => rmBinOf(head).length > 0,
    run: (head, candidate, ctx) => secretRmDanger(head, candidate, ctx.windowsDialect),
  },
  {
    matchesHead: (head) => rmBinOf(head).length > 0,
    run: (head, candidate, ctx) => catastrophicRm(head, candidate, ctx.windowsDialect),
  },
];

/**
 * 按 `COMMAND_RULES` 逐候选命令头点位判一遍（同一个头可以命中多条规则）。
 * 候选点位由 `headStarts` 给：段头不是包装词时就是单点（既有判定域一字不加），
 * 是包装词时把其后每个"像命令"的词位都列为候选——option 表按定义补不完，
 * 实测 `sudo -p xrm rm -rf /` 就是这么漏的（该形真会执行 rm）。
 */
function ruleAtCandidates(
  tokens: readonly ShellToken[],
  starts: readonly number[],
  ctx: DangerContext,
): BashVerdict | undefined {
  let denial: BashVerdict | undefined;
  for (const start of starts) {
    /* v8 ignore next 1 —— starts 由 headStarts 给出，下标必在 tokens 界内。 */
    const head = tokens[start];
    let candidate: readonly ShellToken[] | undefined;
    for (const rule of COMMAND_RULES) {
      if (head !== undefined && rule.matchesHead(head, ctx)) {
        candidate ??= tokens.slice(start);
        denial = preferSevere(ctx, denial, rule.run(head, candidate, ctx));
      }
    }
    if (settled(ctx, denial)) {
      break;
    }
  }
  return denial;
}

/** 候选头是否可能是执行上下文（shell / 解释器 / PowerShell / eval / 取体包装）。
 *  只用于先做 O(1) 廉价过滤，避免给每个普通参数词都 `slice` 一份并把同步守卫拖成 O(n²)。 */
function mayBeFaceHead(word: string): boolean {
  const bin = binNameOf(word);
  const lower = bin.toLowerCase();
  return (
    SHELL_BIN_NAMES.has(lower) ||
    BODY_CARRYING_WRAPPERS.has(lower) ||
    EVAL_BIN_NAMES.has(lower) ||
    isPshellHead(bin) ||
    lower === "env" ||
    lower === "ssh" ||
    isCodeInterpreterName(word)
  );
}

function faceDenialOf(
  segText: string,
  words: readonly string[],
  drill: (body: string, windowsFace: boolean) => BashVerdict | undefined,
): BashVerdict | undefined {
  const verdict = nestedShellVerdictOf(segText, words);
  let denial: BashVerdict | undefined;
  if (verdict.kind === "interpreter") {
    denial = { key: "interpreterCode" };
  } else if (verdict.kind === "opaque") {
    denial = { key: "nestedShellUnconfirmed" };
  } else if (verdict.kind === "body") {
    denial = drill(verdict.body, verdict.windowsFace);
  }
  return denial;
}

/**
 * 一段命令的判定：`COMMAND_RULES` 逐候选命令头点位 + 执行上下文（shell 的 `-c`、`eval`、非 shell
 * 解释器的代码串）下钻。
 *
 * 下钻不在本函数里直接调 `commandDanger`，而是由调用方把递归**作为回调传进来**：
 * 直接互调会形成 use-before-define 的环（严格档 lint 禁），而回调把递归留在
 * `commandDanger` 自己的函数体内，自递归天然合法。
 */
function segmentDenial(
  segText: string,
  tokens: readonly ShellToken[],
  starts: readonly number[],
  ctx: DangerContext,
  drill: (body: string, windowsFace: boolean) => BashVerdict | undefined,
): BashVerdict | undefined {
  const rules = ruleAtCandidates(tokens, starts, ctx);
  if (settled(ctx, rules)) {
    return rules;
  }
  let best = rules;
  const words = tokens.map((token) => token.value);
  best = preferSevere(ctx, best, faceDenialOf(segText, words, drill));
  if (settled(ctx, best)) {
    return best;
  }
  for (const start of starts) {
    const head = words[start];
    if (head === undefined || mayBeFaceHead(head)) {
      // "已确认危险"排在前：看不见才升级为需确认，看得见危险就用危险那条。
      const face = faceDenialOf(segText, words.slice(start), drill);
      best = preferSevere(ctx, best, face);
      if (settled(ctx, best)) {
        break;
      }
    }
  }
  return best;
}

/**
 * 体的读法收窄：段头是 PowerShell 家族时，那一层读源文本的是 pwsh/cmd 而不是外层 shell，
 * 所以 Windows 字形轨道必须在体内开着（`bash -c "pwsh -Command 'Remove-Item -Recurse C:\\Windows'"`
 * 里那串反斜杠路径是真分隔符）。这是**依据段头身份把读法放宽**，不是从字形猜方言：段头本身就是
 * 执行器身份的证据，与「调用点方言由工具身份给」同一条纪律，只是把身份判据从工具名换成了段头名。
 */
const withWindowsFace = (ctx: DangerContext): DangerContext =>
  ctx.windowsDialect ? ctx : { ...ctx, windowsDialect: true };

/** `find`/`xargs` 的依赖注入：投影函数全部来自本文件的同一套实现，不另造读法。 */
const FIND_XARGS_DEPS: FindXargsDeps = {
  splitSegments,
  lexTokens,
  peelSeg,
  runPrefixEnd,
  headStarts,
  binNameOf,
  rmBinOf,
  shellBinNames: SHELL_BIN_NAMES,
  isWindowsHost,
  isDisasterToken,
  isSecretTarget,
  secretRmDanger,
  secretReadDanger,
};

/**
 * 一条命令的完整判定：跨段 pipeToShell（管道是跨段结构）+ 逐段 `segmentDenial`。
 * 两条界各自锁定一种成本，界外都不放行而是升级需确认：
 * - 嵌套 `-c` 的层数（`NESTED_SHELL_MAX_DEPTH`）：depth 只随层数增长（每层至少吃掉
 *   `bash -c ` 两词），与输入长度无关，所以"10 万字自嵌套"不会白烧 CPU 去无限下钻；
 * - 执行上下文区 `$( )`/反引号的层数（`REGION_MAX_DEPTH`，在词法层界住）：每多一层就要重扫
 *   一遍所在串的文本，长度上限只界得住单次扫描，界不住"层数 × 长度"。
 */
function commandDanger(
  command: string,
  ctx: DangerContext,
  depth: number,
): BashVerdict | undefined {
  const normalized = normalizeIfs(command);
  let result = pipeToShell(structureView(normalized));
  result = preferSevere(ctx, result, findXargsDanger(normalized, ctx, FIND_XARGS_DEPS));
  const segmentation = splitSegments(normalized);
  for (const seg of segmentation.texts) {
    if (settled(ctx, result)) {
      break;
    }
    const segText = peelSeg(seg);
    const tokens = lexTokens(segText);
    const starts = headStarts(tokens);
    result = preferSevere(
      ctx,
      result,
      segmentDenial(segText, tokens, starts, ctx, (body, windowsFace) =>
        depth >= NESTED_SHELL_MAX_DEPTH
          ? { key: "nestedShellUnconfirmed" }
          : commandDanger(body, windowsFace ? withWindowsFace(ctx) : ctx, depth + 1),
      ),
    );
  }
  if (!settled(ctx, result) && substitutionMentionsDanger(normalized)) {
    result = preferSevere(ctx, result, { key: "nestedShellUnconfirmed" });
  }
  if (segmentation.truncated) {
    result = preferSevere(ctx, result, { key: "nestedShellUnconfirmed" });
  }
  return result;
}

/**
 * **事实门专用**的写类目标（严格工具名规则，与 `lib/guard/edit-targets.ts` 的键形规则刻意不同源）：
 * - edit / write（dsh-tool-fs）→ args.file_path（兼容 args.path）；
 * - str_replace_editor（dsh-tool-str-replace-editor 并存编辑器）→ args.path，
 *   但 command=view 是只读，返回 null（不拦、不过事实门）；
 * - 其它工具 → null（`apply_patch` 是多目标，由 `lib/guard/write-targets.ts` 的
 *   `writeTargetsOf` 逐个解析）。
 * 放宽到这里会让只读工具也过"首次编辑先给事实"的门，那是死锁而不是防护。
 */
export function editTargetPath(
  name: string | undefined,
  args: Record<string, unknown>,
): string | null {
  if (!isEditToolName(name) || isApplyPatchToolName(name)) {
    return null;
  }
  if (name === "str_replace_editor") {
    if (typeof args["command"] === "string" && args["command"].toLowerCase() === "view") {
      return null;
    }
    const candidate = args["path"];
    return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
  }
  const filePath = args["file_path"] ?? args["path"];
  return typeof filePath === "string" && filePath.length > 0 ? filePath : null;
}

/**
 * 密钥类路径检测：编辑工具不应触碰凭据面。
 * 目录分隔同时认正斜杠与反斜杠（Windows 路径 `C:\Users\<user>\.ssh\id_rsa` 照拦）。
 * 扩展名后缀用 `(?![\w.])` 而非 `\b`——`\b` 会让 `api.key.ts`/`main.pem.tsx` 等
 * 合法源码（扩展名后还有 `.ts`）被当密钥误拦；新写法要求扩展名处于词尾（后不接词字符/点）。
 *
 * 内置词表补高频凭据位置。若词表只认 `.ssh/.gnupg/.aws/.kube`
 * + `id_*` + 一小撮扩展名，`.env` 一系文件（现代项目最高频凭据存放处：API key /
 * DB 连接串 / 第三方 token）、`.npmrc`/`.pypirc`/`.netrc`、`credentials.json`/
 * `service-account*.json`（GCP 服务账号密钥）、`.docker/config.json`、`secrets.yaml`
 * 等就全部放行——正是"硬编码固定值"漏的典型后果。
 *
 * 写成「分支数组 + String.raw + join('|')」而非单条正则字面量：
 *   - 每段可独立审计与单测（单行 200 字符正则无法逐段核对）；
 *   - `String.raw` 免掉一层转义陷阱——`new RegExp(string)` 里 `\\` 表示单反斜杠，
 *     字面量里的 `[\\/]`（反斜杠+斜杠类）在字符串里必须写成 `[\\\\/]` 才对，
 *     少一层就是只含 `/` 的类，Windows 路径全部漏拦（本分支已踩过）。
 * 误拦可通过卡片「额外密钥路径模式」自服务扩展（只能追加、不能配成白名单，
 * 故示例/模板类 `.env.example` 等已用负向前瞻显式排除）。
 */
const SECRET_PATH_BRANCHES = [
  // 1) 凭据目录：目录内任何文件都拦（编辑工具不应翻动凭据目录）。
  //    `^` 支路与同表其余分支**同一条纪律**：少了它，相对写法 `.ssh/config`、
  //    `.aws/credentials`、`.kube/config`、`.docker/config.json` 全都撞不到
  //    （实测这四形逐条放行，而同表的 `.git/config` 相对形却拦得住——分支之间自相矛盾）。
  String.raw`(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube|\.docker)(?=[\\/])`,
  // 2) 私钥主名（路径分隔或词尾；`id_rsa.pub` 公钥、`id_rsa_backup`/`id_rsa-old`
  //    等拷贝一并拦——后缀允许 `.`/`_`/`-`，与索引 SECRET_EXCLUDE_GLOBS 的
  //    `id_rsa*` 对齐；`id_rsaX` 这类连续字母名不算（非拷贝命名））
  String.raw`(?:^|[\\/])(?:id_rsa|id_ed25519|id_ecdsa)(?:$|[\\/._-])`,
  // 3) 密钥/证书扩展名：要求处词尾（后不接词字符或点），防 `api.key.ts` 误拦
  String.raw`\.(?:pem|key|p12|pfx|keystore|jks)(?![\w.])`,
  // 4) `.env` 及其变体（`.env` / `.env.local` / `.env.production` / `.env-x` …）；
  //    负向前瞻排除示例模板（`.env.example/.sample/.template/.dist/.defaults`）——
  //    这类文件常提交进仓库、可安全编辑，且 extraSecretPatterns 只能追加、没有白名单，
  //    误拦将无 UI 出路。后缀段可重复（`.env.production.backup`）。
  String.raw`(?:^|[\\/])\.env(?![.-](?:example|sample|template|dist|defaults)(?:$|[\\/]))(?:[.-][A-Za-z0-9_]+)*(?:$|[\\/])`,
  // 5) 凭据类 dotfile：包管理器/语言/协议级凭据文件
  String.raw`(?:^|[\\/])\.(?:envrc|npmrc|pypirc|netrc|pgpass|git-credentials)(?:$|[\\/])`,
  // 6) 服务账号与凭据 JSON（GCP service-account*.json、通用 credentials.json）
  String.raw`(?:^|[\\/])(?:credentials|service-account(?:[-_][A-Za-z0-9_-]+)?)(?:\.json)(?:$|[\\/])`,
  // 7) secrets / secret 配置（yaml/yml/json）
  String.raw`(?:^|[\\/])secrets?(?:\.(?:ya?ml|json))(?:$|[\\/])`,
  // 8) token 文件
  String.raw`(?:^|[\\/])token\.json(?:$|[\\/])`,
  // 9) git 配置（可内嵌 `http.<url>.username`/`password`）；要求 `.git/` 分隔，
  //    故 `.gitignore` 不受影响
  String.raw`(?:^|[\\/])\.git[\\/]config(?:$|[\\/])`,
];
const SECRET_PATH_RE = new RegExp(SECRET_PATH_BRANCHES.join("|"), "iu");

/** 判定输入的规模上限。成本本身是线性的（实测 20 万字符命令 22.6ms），设上限是为了
 *  给设置界面里用户能自己加的那批正则一条硬界限：模式由设置界面注入，一条 `(a+)+$` 配 46 字符
 *  路径就能把 guard 挂死两分钟以上（实测），而 guard 跑在工具调用主路径上。
 *  超限的结论是**需确认**，不是放行——判不完就是没判完。 */
const MAX_JUDGED_COMMAND_LENGTH = 1_000_000;
const MAX_JUDGED_PATH_LENGTH = 4096;
/** 宿主解析形是**外部输入**：数量与长度都要有界，否则组合正则/长路径会把同步 guard 拖住。 */
const MAX_RESOLVED_PATHS = 8;

/** editDanger 的可选配置（词表可配置化；缺省 = 内置正则）。 */
export interface EditDangerOptions {
  /** 额外密钥路径正则片段：逐条编译，与内置规则并列匹配（不与内置源码拼接）。 */
  extraSecretPatterns?: readonly string[];
  /** 会话工作目录：相对目标先按它解析成绝对路径再判。
   *  **调用点上下文，不是用户配置**——宿主从 `session.header.cwd` 拿（归一用
   *  `lib/guard/target-paths.ts` 的 `resolveTarget`，与判定侧同一来源），lib 侧不碰
   *  `process.cwd()`，纯函数规则不变。 */
  cwd?: string;
  /** 宿主给的**解析形清单**（`目标 → 真实路径们`；解析留在 host.ts 那一层，lib 侧不 import
   *  `node:fs`，纯函数规则守住）。一个目标可能同时有两形：本机 `realpathSync` 解出的那一形，
   *  以及官方后端交出的那一形（`ctx.fs.resolve` + `processPath`，或 `fs/observed` 里后端自己
   *  报的 target）——非本地执行世界（sandbox / ssh / e2b）下只有后者说的是同一份盘。
   *  判定取**并集**：声明形与每一个解析形各自过一遍词法形态，任一命中即拒。多一形只可能多拦，
   *  方向与本包规则一致；少一形才是漏（所以两形从不互相替换）。
   *  有这一位，"目录本身是软链"与"`~/.ssh/authorized_keys` 是指向别处的符号链接"就不再是
   *  覆盖外。缺席时判定退回词法侧（少的是软链状态，不是全部）。
   *  注意 TOCTOU 只是**收窄**而不是消除：解析与真实写入之间仍可能被换目标。 */
  resolvedPaths?: Readonly<Record<string, readonly string[]>>;
}

/** 内置 + 用户配置的密钥路径正则；用户那一部分的校验与编译定义在 `lib/guard/secret-patterns.ts`，
 *  按清单内容复用编译结果。 */
function secretRegexes(opts: EditDangerOptions = {}): readonly RegExp[] {
  return [SECRET_PATH_RE, ...userSecretRegexes(opts.extraSecretPatterns ?? [])];
}

/**
 * 目标的待判形态：原串 + 两种分隔符方言的词法归一（`.git/x/../config` 归一后就是
 * `.git/config`），外加"宿主给了 cwd 时的绝对解析形态"。
 * 两个方言都算而不是"猜哪一个对"：判据不看 fs，无从知道 `a\b` 是 Windows 路径还是
 * POSIX 上带反斜杠的文件名——多算一种形态只可能**多拦**，方向与本包规则一致。
 */
function targetForms(target: string, cwd: string | undefined): string[] {
  const forms = new Set([
    target,
    path.posix.normalize(target),
    path.win32.normalize(target),
    target.replaceAll(String.fromCodePoint(92), "/"),
  ]);
  if (cwd !== undefined && cwd.length > 0 && !path.isAbsolute(target)) {
    const joined = path.resolve(cwd, target);
    forms.add(joined);
    forms.add(path.win32.normalize(joined));
  }
  return [...forms];
}

/** 宿主给这个目标记下的解析形（缺席 / 形状不对 ⇒ 空清单）。
 *
 *  为什么不直接 `opts?.resolvedPaths?.[targetPath] ?? []`：这张表的键是**模型给的目标
 *  路径**，而查表走的是原型链。目标写成 `constructor` / `toString` / `valueOf` 时读到的是
 *  `Object.prototype` 上那几个函数，既不是数组、也不是 `undefined`，`?? []` 接不住它，
 *  随后 `[...resolved]` 直接抛 `resolved is not iterable`——一次本该是「放行或拒绝」的判定
 *  变成异常，而异常发生在写类调用的谓词里。判据只认自有属性，且必须是数组。 */
function resolvedFormsFor(
  targetPath: string,
  opts: EditDangerOptions | undefined,
): readonly string[] {
  const table = opts?.resolvedPaths;
  if (table === undefined || !Object.hasOwn(table, targetPath)) {
    return [];
  }
  const value: unknown = table[targetPath];
  if (!Array.isArray(value)) {
    return [];
  }
  // 元素也要是字符串：形状坏了（数字、对象）时把它当「没有解析形」，而不是把非字符串传给路径判据。
  return value.filter((item): item is string => typeof item === "string");
}

/** 一个目标的全部待判形态：声明形与宿主给的每一个解析形（缺席时只有声明形），各自再过一遍词法形态。 */
function formsToJudge(targetPath: string, opts: EditDangerOptions | undefined): string[] {
  const resolved = resolvedFormsFor(targetPath, opts);
  return [targetPath, ...resolved].flatMap((candidate) => targetForms(candidate, opts?.cwd));
}

/**
 * 对**已归一化的目标路径**做密钥检查判定——`editDanger` 的内部一步：判定与上报共用同一个键，
 * 不必在调用处再写一个永不生效的 null 保护。
 * 待判的是**声明形 + 宿主给的解析形**（`resolvedPaths`）各自的全部词法形态：软链指向凭据
 * 时声明形看不出来，解析形看得出来；反过来解析失败（目标尚不存在）时声明形仍然要判。
 * 返回的是文案键（`secretPath` / `opaqueTarget`），拒绝理由由宿主按当前语言从消息表取。
 */
function secretPathDeny(targetPath: string, opts?: EditDangerOptions): EditDenialKey | undefined {
  const resolved = resolvedFormsFor(targetPath, opts);
  let result: EditDenialKey | undefined;
  if (targetPath.length > MAX_JUDGED_PATH_LENGTH || resolved.length > MAX_RESOLVED_PATHS) {
    result = "opaqueTarget";
  } else {
    const forms = formsToJudge(targetPath, opts);
    if (forms.some((form) => form.length > MAX_JUDGED_PATH_LENGTH)) {
      result = "opaqueTarget";
    } else {
      const regexes = secretRegexes(opts);
      if (forms.some((form) => regexes.some((re) => re.test(form)))) {
        result = "secretPath";
      }
    }
  }
  return result;
}

/** 编辑类工具的路径防线产出：命中的文案键 + **哪一个目标**命中的（拒绝文案与上报都指着它）。 */
export interface EditDenial {
  key: EditDenialKey;
  target: string;
}

/**
 * 单个路径的密钥检查判定（`editDanger` 的同一把词表，只是不收整份调用参数）。
 * 为什么单独出口：预检的**引用扫描**要按路径决定"这份文件的正文能不能抄给模型"，
 * 而它手上只有一个磁盘路径，没有 `file_path`/`path` 那层参数形状。两处必须同源——
 * 否则"编辑时算凭据、扫描时把它的正文当引用证据抄出去"就是同一把词表的两个读数，
 * 而那正是本包最不该有的那种漂。
 * @param target - 待判路径（绝对或相对；相对形按 `opts.cwd` 补一种绝对形态）。
 * @param opts - 与密钥闸同一份配置（用户追加的模式 + 会话目录）。
 * @returns 命中密钥面（含"长到判不了"那一类保守结论）时为 true。
 */
export function isSecretPath(target: string, opts?: EditDangerOptions): boolean {
  return secretPathDeny(target, opts) !== undefined;
}

/**
 * 编辑/写类调用的密钥检查判定：对 `declaredTargets` 给的每一个目标判，第一个命中即返回。
 * 入参不再有工具名——目标由**键形**认（见 `declaredTargets` 那条取舍）。
 */
export function editDanger(
  args: Record<string, unknown> | undefined | null,
  opts?: EditDangerOptions,
): EditDenial | undefined {
  let denial: EditDenial | undefined;
  for (const target of declaredTargets(args)) {
    const key = secretPathDeny(target, opts);
    if (key !== undefined) {
      denial = { key, target };
      break;
    }
  }
  return denial;
}

/**
 * bash 命令危险判定：**带出路**的出口——逐段检查，任一段命中即返回该段命中的规则键
 * 与「哪几个词/哪几个目标触发了判据」（见 `Fix`）。非字符串/空串放行。
 *
 * 这是 host 侧 `tools.guard` 的 bash 部分谓词用的出口（它拿 `key` 去
 * `messagesFor(MESSAGES, locale)` 的结果里取拒绝理由，再按当次语言渲染 `fix`）。
 * 只想知道"判不判"的调用方走 `bashDanger`（同一份判定，本函数是它唯一的实现）。
 *
 * @param opts **调用点上下文**（不是用户配置）：本档实际处置 `severityOf` 与 shell 方言
 * （`shellDialect`，由宿主按工具身份给，缺省 = POSIX 读法）。
 */

export function bashVerdict(
  command: string | undefined | null,
  opts?: BashDangerOptions,
): BashVerdict | undefined {
  let result: BashVerdict | undefined;
  if (typeof command === "string" && command.length > 0) {
    result =
      command.length > MAX_JUDGED_COMMAND_LENGTH
        ? { key: "nestedShellUnconfirmed" }
        : commandDanger(command, dangerContextOf(opts ?? {}), 0);
  }
  return result;
}

/**
 * bash 命令危险判定（**只回规则键**的窄出口）。
 * 为什么留着它而不是把 `bashVerdict` 顶上：它只回答"判不判"，而大多数消费侧要的正是这个；
 * 本函数是 `bashVerdict` 的一行投影，两条路共用同一份判定 —— 判定只有一份实现，所以
 * "两出口给出不同结论"这件事结构上不成立。
 */
export function bashDanger(
  command: string | undefined | null,
  opts?: BashDangerOptions,
): BashDenialKey | undefined {
  return bashVerdict(command, opts)?.key;
}

/**
 * 工具名 → shell 方言。这是**调用点身份**，不是从字形猜（`\\home\bob` 折叠后与 UNC
 * 逐字节同形，字形本身说明不了谁在读它）：`bash` 名下按 POSIX 读法、`pwsh` 名下按
 * Windows 字形轨道。其余工具名返回 `undefined`（本闸不判它们）。
 *
 * 为什么必须唯一来源：guard 的 bash 闸与需确认档都要这个映射，两处各写一遍 `name === "pwsh" ? …`
 * 时，任何一侧改了而另一侧没改，表现是"guard 拦得住、审批看不见"或反过来 ——
 * 那种不一致没有任何运行期信号，正是本包最不该有的那种漂。
 */
export const dialectOfTool = (name: string | undefined): ShellDialect | undefined => {
  if (name === "bash") {
    return "posix";
  }
  return name === "pwsh" ? "windows" : undefined;
};

/**
 * 一次调用命中的事实：结论 + **被判定的那条命令原文**。
 *
 * 为什么原文一起交回而不是让调用方再从参数里读一遍：两处各读一次时，"判的是这串、
 * 报的是另一串"这种错没有任何运行期信号。而调用方为了把 `unknown` 收成 `string`，
 * 还得再写一道 `typeof command === "string"` —— 那是**死分支**（本函数返回非空蕴含
 * 它必是字符串），留着就是覆盖率与可读性的双份负债。
 */
export interface BashHit {
  verdict: BashVerdict;
  command: string;
}

/**
 * **调用点入口**：工具名 + 参数 + 配置 → 这次调用的判定结论。
 *
 * 它是 `bashVerdict`（只吃命令文本）之上的一层，收两件调用点才有的东西：
 *  1. **方言**由工具身份给（`dialectOfTool`，不从字形猜）；
 *  2. 命令原文从参数里读一次并**随结论交回**（见 `BashHit`）；
 *
 *  `run_in_background` 不是本闸的判据：它仍是宿主自己的作业契约（job id / `job_output` /
 *  `job_kill`），与命令形态无关。
 *
 * 判据本体仍在 `bashVerdict`（与 `bashDanger` 同一份实现），所以三个出口不可能给出
 * 互相打架的结论。
 */
export function bashVerdictOf(
  name: string | undefined,
  args: Record<string, unknown> | undefined,
  opts?: BashDangerOptions,
): BashHit | undefined {
  const dialect = dialectOfTool(name);
  const { command } = args ?? {};
  let hit: BashHit | undefined;
  if (dialect !== undefined && typeof command === "string" && command.length > 0) {
    const scanOpts: BashDangerOptions = { ...opts, shellDialect: dialect };
    const { key, fix } = bashVerdict(command, scanOpts) ?? {};
    if (key !== undefined) {
      hit = { verdict: { key, ...(fix === undefined ? {} : { fix }) }, command };
    }
  }
  return hit;
}
