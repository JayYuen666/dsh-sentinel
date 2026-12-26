// lib/guard/find-xargs.ts —— `find` / `xargs` 的整树删除判据（从 danger-rules 拆出）。

import type { BashVerdict } from "./verdict-types.ts";
import { shortCodeIndex } from "./command-segments.ts";
import type { ShellToken } from "./command-segments.ts";
import { XARGS_VALUE_FLAGS } from "./prefix-tables.ts";

/** 调用方注入的判定依赖；每一项都来自 danger-rules 里同一套投影，避免两套读法漂移。 */
export interface FindXargsDeps {
  readonly splitSegments: (command: string) => {
    readonly texts: readonly string[];
    readonly pipeConnected: readonly boolean[];
    readonly truncated: boolean;
  };
  readonly lexTokens: (source: string) => readonly ShellToken[];
  readonly peelSeg: (segment: string) => string;
  readonly runPrefixEnd: (tokens: readonly ShellToken[]) => number;
  readonly headStarts: (tokens: readonly ShellToken[]) => readonly number[];
  readonly binNameOf: (value: string) => string;
  readonly rmBinOf: (token: ShellToken) => string;
  readonly shellBinNames: ReadonlySet<string>;
  readonly isWindowsHost: () => boolean;
  readonly isDisasterToken: (token: ShellToken, windowsTrack: boolean) => boolean;
  readonly isSecretTarget: (token: ShellToken, windowsTrack: boolean) => boolean;
  readonly secretRmDanger: (
    head: ShellToken,
    tokens: readonly ShellToken[],
    windowsDialect: boolean,
  ) => BashVerdict | undefined;
  readonly secretReadDanger: (
    head: ShellToken,
    tokens: readonly ShellToken[],
    windowsDialect: boolean,
  ) => BashVerdict | undefined;
}

/** 判据只需要方言一位；不把整个 `DangerContext` 拖进签名。 */
export interface FindXargsContext {
  readonly windowsDialect: boolean;
}

/** `find` 段里的起始路径：GNU/BSD 的全局选项可以出现在路径前；没有路径时默认 `.`。
 *  只处理 POSIX `find`；Windows 自带 `find.exe` 没有 `-delete`/`-exec` 语义，
 *  调用点已按方言跳过整条规则。 */
const FIND_GLOBAL_FLAGS = new Set(["-L", "-H", "-P"]);
const FIND_GLOBAL_VALUE_FLAGS = new Set(["-D", "-O"]);
/** GNU find 的附着写法：`-O3`、`-Dhelp`。只认独立词会把 `-O3` 当成起始路径或谓词。 */
const FIND_GLOBAL_ATTACHED = /^-(?:O\d+|D.+)$/u;
const DOT_TOKEN: ShellToken = { value: ".", raw: "." };
const FIND_EXEC_WORDS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** `find` 里会带出"匹配面"字面值的谓词：`-name` / `-path` 的取值可能正是密钥路径。
 *  只收会直接形成目标名的谓词；`-regex` 是模式串，交给 `isSecretTarget` 的 glob 面会误拦，
 *  故不在这里展开。 */
const FIND_MATCH_VALUE_FLAGS = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
]);

/** 不构成"匹配集"的 find 旗标：动作、遍历顺序、深度/设备边界。其余 `-字母` 一律按谓词。 */
const FIND_NON_FILTER_FLAGS = new Set([
  "-L",
  "-H",
  "-P",
  "-D",
  "-O",
  "-delete",
  "-depth",
  "-follow",
  "-xdev",
  "-noleaf",
  "-ignore_readdir_race",
  "-warn",
  "-nowarn",
  "-daystart",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-print",
  "-print0",
  "-printf",
  "-ls",
  "-fls",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-quit",
]);

interface FindDeleteForm {
  readonly delete: boolean;
  readonly filtered: boolean;
}

interface SourceState {
  tokens: readonly ShellToken[] | undefined;
  /** `find -name` / `-path` 的匹配值：只用于密钥面判据，不能当灾难目标。 */
  secretTokens: readonly ShellToken[] | undefined;
  filtered: boolean;
}

function findPathTokens(tokens: readonly ShellToken[]): readonly ShellToken[] {
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    /* v8 ignore next 2 —— 循环条件已保证下标在界内 */
    if (token === undefined) {
      break;
    }
    const word = token.value;
    if (FIND_GLOBAL_FLAGS.has(word)) {
      index += 1;
    } else if (FIND_GLOBAL_VALUE_FLAGS.has(word)) {
      index += 2;
    } else if (FIND_GLOBAL_ATTACHED.test(word)) {
      index += 1;
    } else {
      break;
    }
  }
  const paths: ShellToken[] = [];
  while (index < tokens.length) {
    const token = tokens[index];
    /* v8 ignore next 2 —— 循环条件已保证下标在界内 */
    if (token === undefined) {
      break;
    }
    const word = token.value;
    if (word.startsWith("-") || word === "!" || word === "(" || word === ")") {
      break;
    }
    paths.push(token);
    index += 1;
  }
  return paths.length > 0 ? paths : [DOT_TOKEN];
}

/** `find ... -exec/-execdir/-ok/-okdir` 的区间：[旗标下标, 终止符下标（`;` / `+`）]。 */
interface FindExecSpan {
  readonly flagIndex: number;
  readonly endIndex: number;
}

function findExecSpans(tokens: readonly ShellToken[]): readonly FindExecSpan[] {
  const out: FindExecSpan[] = [];
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    /* v8 ignore next 2 —— 循环条件已保证下标在界内 */
    if (token === undefined) {
      break;
    }
    if (FIND_EXEC_WORDS.has(token.value)) {
      let end = index + 1;
      while (end < tokens.length) {
        const word = tokens[end]?.value;
        if (word === ";" || word === "+") {
          break;
        }
        end += 1;
      }
      out.push({ flagIndex: index, endIndex: end });
      index = end + 1;
    } else {
      index += 1;
    }
  }
  return out;
}

/** `find` 这次可能触碰到的字面目标：起始路径 + `-name` / `-path` 一类谓词的取值。
 *  只给密钥判据用；`-delete` 的灾难目标仍只看起始路径（谓词匹配集不能当成整树目标）。
 *  `-exec` 之后的子命令参数不是 find 的谓词，必须整段跳过。 */
function findSecretSourceTokens(tokens: readonly ShellToken[]): readonly ShellToken[] {
  const out: ShellToken[] = [...findPathTokens(tokens)];
  const spans = findExecSpans(tokens);
  for (let index = 1; index < tokens.length; index += 1) {
    if (!spans.some((span) => index > span.flagIndex && index <= span.endIndex)) {
      const token = tokens[index];
      if (token !== undefined && FIND_MATCH_VALUE_FLAGS.has(token.value)) {
        const value = tokens[index + 1];
        if (value !== undefined) {
          out.push(value);
        }
      }
    }
  }
  return out;
}

/** `find ... -exec/-execdir/-ok/-okdir` 后面的第一条命令（剥掉 `env` / `sudo` 一类运行前缀）。 */
interface FindExecCommand {
  readonly head: ShellToken;
  readonly tokens: readonly ShellToken[];
}

function findExecCommandsOf(
  tokens: readonly ShellToken[],
  deps: FindXargsDeps,
): readonly FindExecCommand[] {
  const result: FindExecCommand[] = [];
  for (const span of findExecSpans(tokens)) {
    const commandTokens = tokens.slice(span.flagIndex + 1, span.endIndex);
    const start = deps.runPrefixEnd(commandTokens);
    const head = commandTokens[start];
    if (head !== undefined) {
      result.push({ head, tokens: commandTokens });
    }
  }
  return result;
}

/** 一组词里命中凭据面的原始写法（去重、按首次出现序）。 */
function secretOffendingOf(
  tokens: readonly ShellToken[],
  windowsTrack: boolean,
  deps: FindXargsDeps,
): readonly string[] {
  return [
    ...new Set(
      tokens.filter((token) => deps.isSecretTarget(token, windowsTrack)).map((token) => token.raw),
    ),
  ];
}

/** 目标里命中的灾难词（去重、按首次出现序）。 */
function disasterOffendingOf(
  tokens: readonly ShellToken[],
  windowsTrack: boolean,
  deps: FindXargsDeps,
): readonly string[] {
  return [
    ...new Set(
      tokens.filter((token) => deps.isDisasterToken(token, windowsTrack)).map((token) => token.raw),
    ),
  ];
}

/** shell `-c` / `--command` 体的最大下钻层数。超过后按"看不见的体"保守判删除；
 *  这里只处理 `find -exec` / `xargs` 的删除判定，不替代 `nestedShell` 的通用升级。 */
const SHELL_BODY_MAX_DEPTH = 8;

/** `sh -c` 的体：支持 `-c`、`--command` 与 `-lc` / `-ec` 这类短簇；
 *  `sh script.sh` 不是执行体，返回 undefined。 */
function shellBodyOf(tokens: readonly ShellToken[]): string | undefined {
  let body: string | undefined;
  let index = 0;
  for (const token of tokens) {
    const word = token.value;
    if (word === "--") {
      break;
    }
    if (word === "--command") {
      body = tokens.at(index + 1)?.value;
      break;
    }
    const cIndex = shortCodeIndex(word, "c");
    if (cIndex !== -1) {
      const attached = word.slice(cIndex + 1);
      body = attached.length > 0 ? attached : tokens.at(index + 1)?.value;
      break;
    }
    index += 1;
  }
  return body;
}

/** 实际命令是否删除：rm 家族直接命中；shell 则把 `-c` 体切成命令段，按各段命令头再判。
 *  包装词先由 `runPrefixEnd` 剥掉，`find -exec env rm` 与 `find -exec rm` 同判。 */
function commandDeletes(tokens: readonly ShellToken[], deps: FindXargsDeps, depth = 0): boolean {
  const start = deps.runPrefixEnd(tokens);
  const command = tokens[start];
  if (command === undefined) {
    return false;
  }
  if (deps.rmBinOf(command) !== "") {
    return true;
  }
  if (!deps.shellBinNames.has(deps.binNameOf(command.value).toLowerCase())) {
    return false;
  }
  const body = shellBodyOf(tokens.slice(start + 1));
  if (body === undefined) {
    return false;
  }
  if (depth >= SHELL_BODY_MAX_DEPTH) {
    return true;
  }
  const bodySegments = deps.splitSegments(body);
  if (bodySegments.truncated) {
    return true;
  }
  return bodySegments.texts.some((segment) =>
    commandDeletes(deps.lexTokens(deps.peelSeg(segment)), deps, depth + 1),
  );
}

/** `-exec` 后面的命令是否整树删除；纯 `-exec sh -c 'echo rm'` 不算。 */
function execDeleteOf(tokens: readonly ShellToken[], index: number, deps: FindXargsDeps): boolean {
  return commandDeletes(tokens.slice(index + 1), deps);
}

/** `-exec` / xargs 命令（含 `sh -c` 体）里实际出现的灾难目标。
 *  只给"命令自身是删除"的调用点用；body 截断或超层时故意返回空：此时没有可点名的
 *  目标，结论交给起始路径/上游状态，不能在这里凭空编一个 `/`。 */
function disasterTargetsOfDeleteCommand(
  tokens: readonly ShellToken[],
  windowsTrack: boolean,
  deps: FindXargsDeps,
  depth = 0,
): readonly string[] {
  const start = deps.runPrefixEnd(tokens);
  const command = tokens[start];
  /* v8 ignore next 2 —— 调用点只把非空 exec/xargs 命令交进来；空体由上层按不可见处理 */
  if (command === undefined) {
    return [];
  }
  const direct = disasterOffendingOf(tokens.slice(start + 1), windowsTrack, deps);
  if (direct.length > 0) {
    return direct;
  }
  if (
    deps.rmBinOf(command) !== "" ||
    !deps.shellBinNames.has(deps.binNameOf(command.value).toLowerCase())
  ) {
    return [];
  }
  const body = shellBodyOf(tokens.slice(start + 1));
  if (body === undefined || depth >= SHELL_BODY_MAX_DEPTH) {
    return [];
  }
  const bodySegments = deps.splitSegments(body);
  if (bodySegments.truncated) {
    return [];
  }
  const out: string[] = [];
  for (const segment of bodySegments.texts) {
    const bodyTokens = deps.lexTokens(deps.peelSeg(segment));
    out.push(...disasterTargetsOfDeleteCommand(bodyTokens, windowsTrack, deps, depth + 1));
  }
  return out;
}

/** 删除命令（含 shell 体）里实际点名的密钥目标。shell 包装不能把 `rm .env`
 *  藏成"只是执行了一个 shell"；`isSecretTarget` 与起始路径/xargs source 同一词表。 */
function secretTargetsOfDeleteCommand(
  tokens: readonly ShellToken[],
  windowsTrack: boolean,
  deps: FindXargsDeps,
  depth = 0,
): readonly string[] {
  const start = deps.runPrefixEnd(tokens);
  const command = tokens[start];
  /* v8 ignore next 2 —— 调用点只把非空 exec/xargs 命令交进来；空体由上层按不可见处理 */
  if (command === undefined) {
    return [];
  }
  const direct = secretOffendingOf(tokens.slice(start + 1), windowsTrack, deps);
  if (direct.length > 0) {
    return direct;
  }
  if (
    deps.rmBinOf(command) !== "" ||
    !deps.shellBinNames.has(deps.binNameOf(command.value).toLowerCase())
  ) {
    return [];
  }
  const body = shellBodyOf(tokens.slice(start + 1));
  if (body === undefined || depth >= SHELL_BODY_MAX_DEPTH) {
    return [];
  }
  const bodySegments = deps.splitSegments(body);
  if (bodySegments.truncated) {
    return [];
  }
  const out: string[] = [];
  for (const segment of bodySegments.texts) {
    const bodyTokens = deps.lexTokens(deps.peelSeg(segment));
    out.push(...secretTargetsOfDeleteCommand(bodyTokens, windowsTrack, deps, depth + 1));
  }
  return out;
}

/** 读取命令（含 shell 体）里的密钥读取命中；`cat` 被 `sh -c` 包住时也要看见。 */
function secretReadInCommandTree(
  tokens: readonly ShellToken[],
  windowsTrack: boolean,
  deps: FindXargsDeps,
  depth = 0,
): BashVerdict | undefined {
  const start = deps.runPrefixEnd(tokens);
  const command = tokens[start];
  let result: BashVerdict | undefined;
  /* v8 ignore next 2 —— 调用点只交非空命令；空体在 splitSegments 的 texts 里不会进到这里 */
  if (command !== undefined) {
    result = deps.secretReadDanger(command, tokens, windowsTrack);
    if (
      result === undefined &&
      deps.shellBinNames.has(deps.binNameOf(command.value).toLowerCase())
    ) {
      const body = shellBodyOf(tokens.slice(start + 1));
      if (body !== undefined && depth < SHELL_BODY_MAX_DEPTH) {
        const bodySegments = deps.splitSegments(body);
        if (!bodySegments.truncated) {
          result = bodySegments.texts
            .map((segment) =>
              secretReadInCommandTree(
                deps.lexTokens(deps.peelSeg(segment)),
                windowsTrack,
                deps,
                depth + 1,
              ),
            )
            .find((hit) => hit !== undefined);
        }
      }
    }
  }
  return result;
}

/** `find` 的删除形态：`-delete`，或 `-exec`/`-execdir`/`-ok`/`-okdir` 后跟整树删除命令。 */
function findDeleteFormOf(tokens: readonly ShellToken[], deps: FindXargsDeps): FindDeleteForm {
  let deleteFlag = false;
  let filtered = false;
  let inExec = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    /* v8 ignore next 2 —— 循环条件已保证下标在界内 */
    if (token === undefined) {
      break;
    }
    const word = token.value;
    if (inExec) {
      if (word === ";" || word === "+") {
        inExec = false;
      }
    } else if (word === "!" || word === "(" || word === ")") {
      filtered = true;
    } else if (
      word.startsWith("-") &&
      !FIND_NON_FILTER_FLAGS.has(word) &&
      !FIND_GLOBAL_ATTACHED.test(word)
    ) {
      filtered = true;
    } else if (word === "-delete") {
      deleteFlag = true;
    } else if (FIND_EXEC_WORDS.has(word)) {
      inExec = true;
      deleteFlag ||= execDeleteOf(tokens, index, deps);
    }
  }
  return { delete: deleteFlag, filtered };
}

/** `xargs` 自己的命令词下标：跳过它自己的旗标（含带值旗标）；没有命令词时 undefined。 */
function xargsCommandIndex(tokens: readonly ShellToken[]): number | undefined {
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    /* v8 ignore next 2 —— 循环条件已保证下标在界内 */
    if (token === undefined) {
      break;
    }
    const word = token.value;
    if (word === "--") {
      index += 1;
      break;
    }
    if (!word.startsWith("-")) {
      break;
    }
    index += XARGS_VALUE_FLAGS.has(word) ? 2 : 1;
  }
  return tokens[index] === undefined ? undefined : index;
}

/** `echo`/`printf` 这类"把字面数据送到管道"的段：取非旗标词当候选目标。
 *  `ls` 刻意不在此列：它的操作数是目录，输出的是目录里的条目名，不能把 `.` 当成
 *  即将交给 xargs 的数据——`ls . | xargs rm` 是未知集合，按 `nestedShellUnconfirmed`
 *  需确认，而不是把 `.` 当整树目标硬拒。 */
function literalSourceTokens(tokens: readonly ShellToken[]): readonly ShellToken[] {
  return tokens.slice(1).filter((token) => token.value !== "--" && !token.value.startsWith("-"));
}

function candidateStarts(tokens: readonly ShellToken[], deps: FindXargsDeps): ReadonlySet<number> {
  const starts = new Set(deps.headStarts(tokens));
  const prefixEnd = deps.runPrefixEnd(tokens);
  for (let index = 0; index < prefixEnd; index += 1) {
    starts.add(index);
  }
  return starts;
}

/** 全部 `-exec` 里的删除密钥命中；shell 包装与多 `-exec` 都由这里统一看。 */
function execSecretDeleteOf(
  execs: readonly FindExecCommand[],
  windowsTrack: boolean,
  deps: FindXargsDeps,
): BashVerdict | undefined {
  let result: BashVerdict | undefined;
  for (const exec of execs) {
    result = deps.secretRmDanger(exec.head, exec.tokens, windowsTrack);
    if (result === undefined && commandDeletes(exec.tokens, deps)) {
      const offending = secretTargetsOfDeleteCommand(exec.tokens, windowsTrack, deps);
      if (offending.length > 0) {
        result = {
          key: "secretDelete",
          fix: { role: "disasterTarget", offending },
        };
      }
    }
    if (result !== undefined) {
      break;
    }
  }
  return result;
}

/** 全部 `-exec` 里的密钥读取命中；source tokens 作为补充与拆分前的行为同形。 */
function execSecretReadOf(
  execs: readonly FindExecCommand[],
  sourceTokens: readonly ShellToken[],
  windowsTrack: boolean,
  deps: FindXargsDeps,
): BashVerdict | undefined {
  let result: BashVerdict | undefined;
  for (const exec of execs) {
    result =
      secretReadInCommandTree(exec.tokens, windowsTrack, deps) ??
      deps.secretReadDanger(exec.head, [exec.head, ...sourceTokens], windowsTrack);
    if (result !== undefined) {
      break;
    }
  }
  return result;
}

/** 全部 `-exec` 自身命令里的灾难目标；只认真正执行删除的那几条。 */
function execDisasterOf(
  execs: readonly FindExecCommand[],
  windowsTrack: boolean,
  deps: FindXargsDeps,
): BashVerdict | undefined {
  let result: BashVerdict | undefined;
  for (const exec of execs) {
    if (commandDeletes(exec.tokens, deps)) {
      const offending = disasterTargetsOfDeleteCommand(exec.tokens, windowsTrack, deps);
      if (offending.length > 0) {
        result = {
          key: "rmrf",
          fix: { role: "disasterTarget", offending },
        };
        break;
      }
    }
  }
  return result;
}

function findHeadDanger(
  tokens: readonly ShellToken[],
  start: number,
  state: SourceState,
  windowsTrack: boolean,
  deps: FindXargsDeps,
): BashVerdict | undefined {
  const candidate = tokens.slice(start);
  const paths = findPathTokens(candidate);
  const form = findDeleteFormOf(candidate, deps);
  state.tokens = paths;
  state.secretTokens = findSecretSourceTokens(candidate);
  state.filtered = form.filtered;
  let result: BashVerdict | undefined;
  if (form.delete) {
    const offending = disasterOffendingOf(paths, windowsTrack, deps);
    if (offending.length > 0) {
      result = form.filtered
        ? { key: "findDelete" }
        : { key: "rmrf", fix: { role: "disasterTarget", offending } };
    }
  }

  const sourceTokens = state.secretTokens;
  const directSecret = form.delete ? secretOffendingOf(sourceTokens, windowsTrack, deps) : [];
  const execs = findExecCommandsOf(candidate, deps);
  const execSecretDelete = execSecretDeleteOf(execs, windowsTrack, deps);
  const execSecretRead = execSecretReadOf(execs, sourceTokens, windowsTrack, deps);
  if (form.delete) {
    result = execDisasterOf(execs, windowsTrack, deps) ?? result;
  }
  const secretDelete =
    directSecret.length > 0
      ? {
          key: "secretDelete" as const,
          fix: { role: "disasterTarget" as const, offending: directSecret },
        }
      : execSecretDelete;

  if (result?.key !== "rmrf") {
    result = secretDelete ?? execSecretRead ?? result;
  }
  return result;
}

function xargsDeleteResult(
  effectiveTokens: readonly ShellToken[],
  state: SourceState,
  windowsTrack: boolean,
  deps: FindXargsDeps,
): BashVerdict | undefined {
  let result: BashVerdict | undefined;
  if (commandDeletes(effectiveTokens, deps)) {
    const directOffending = disasterTargetsOfDeleteCommand(effectiveTokens, windowsTrack, deps);
    if (directOffending.length > 0) {
      result = { key: "rmrf", fix: { role: "disasterTarget", offending: directOffending } };
    } else if (state.tokens === undefined) {
      result = { key: "nestedShellUnconfirmed" };
    } else {
      const offending = disasterOffendingOf(state.tokens, windowsTrack, deps);
      if (offending.length > 0) {
        result = state.filtered
          ? { key: "findDelete" }
          : { key: "rmrf", fix: { role: "disasterTarget", offending } };
      }
    }
  }
  return result;
}

function xargsHeadDanger(
  tokens: readonly ShellToken[],
  start: number,
  state: SourceState,
  windowsTrack: boolean,
  deps: FindXargsDeps,
): BashVerdict | undefined {
  const args = tokens.slice(start);
  const commandIndex = xargsCommandIndex(args);
  let result: BashVerdict | undefined;
  if (commandIndex !== undefined) {
    const commandTokens = args.slice(commandIndex);
    const effectiveTokens = commandTokens.slice(deps.runPrefixEnd(commandTokens));
    const [command] = effectiveTokens;
    /* v8 ignore next 1 —— xargsCommandIndex 保证有命令词；runPrefixEnd 走空只可能是无意义前缀句，结果照 undefined 返回 */
    if (command !== undefined) {
      result = xargsDeleteResult(effectiveTokens, state, windowsTrack, deps);

      const sourceTokens = [...(state.tokens ?? []), ...(state.secretTokens ?? [])];
      const treeSecretDelete = commandDeletes(effectiveTokens, deps)
        ? secretTargetsOfDeleteCommand(effectiveTokens, windowsTrack, deps)
        : [];
      const secretDelete =
        deps.secretRmDanger(command, effectiveTokens, windowsTrack) ??
        (treeSecretDelete.length > 0
          ? {
              key: "secretDelete" as const,
              fix: { role: "disasterTarget" as const, offending: treeSecretDelete },
            }
          : undefined) ??
        deps.secretRmDanger(command, [command, ...sourceTokens], windowsTrack);
      const secretRead =
        secretReadInCommandTree(effectiveTokens, windowsTrack, deps) ??
        deps.secretReadDanger(command, [command, ...sourceTokens], windowsTrack);
      if (result?.key !== "rmrf") {
        result = secretDelete ?? secretRead ?? result;
      }
    }
  }
  return result;
}

interface FindScanMode {
  readonly windowsDialect: boolean;
  readonly windowsTrack: boolean;
}

function headDangerOf(
  tokens: readonly ShellToken[],
  start: number,
  state: SourceState,
  mode: FindScanMode,
  deps: FindXargsDeps,
): BashVerdict | undefined {
  const head = tokens[start];
  let result: BashVerdict | undefined;
  if (head !== undefined) {
    const bin = deps.binNameOf(head.value).toLowerCase();
    if (bin === "find" && !mode.windowsDialect) {
      result = findHeadDanger(tokens, start, state, mode.windowsTrack, deps);
    } else if (bin === "echo" || bin === "printf") {
      state.tokens = literalSourceTokens(tokens.slice(start));
      state.secretTokens = [];
      state.filtered = false;
    } else if (bin === "xargs") {
      result = xargsHeadDanger(tokens, start, state, mode.windowsTrack, deps);
    }
  }
  return result;
}

function segmentDangerOf(
  segment: string,
  state: SourceState,
  mode: FindScanMode,
  deps: FindXargsDeps,
): BashVerdict | undefined {
  const tokens = deps.lexTokens(deps.peelSeg(segment));
  const starts = candidateStarts(tokens, deps);
  let result: BashVerdict | undefined;
  for (const start of starts) {
    result = headDangerOf(tokens, start, state, mode, deps);
    if (result !== undefined) {
      break;
    }
  }
  return result;
}

/**
 * `find` / `xargs` 的灾难删除：`find . -delete`、`find ~ -delete`、
 * `find / -exec rm -rf {} +`、`find . -print0 | xargs -0 rm -rf`、
 * `echo ~ | xargs rm -rf` 这些形态的**命令头不是 rm**，所以 `catastrophicRm`
 * 看不到；目标一旦包住可写根，宿主沙箱没有原子性（先删工作区再撞边界），
 * 这条必须在插件侧判。命中后复用 `rmrf` 的键、出路与沙箱让出逻辑。
 *
 * `xargs` 的上游不可见（没有 `find`/`echo`/`printf` 供目标）时按
 * `nestedShellUnconfirmed` 需确认，不静默放行。
 *
 * Windows 方言只跳过 `find`：系统自带 `find.exe` 没有 `-delete`/`-exec` 语义；
 * `xargs` 没有 Windows 原生实现，既然能解析到就是 POSIX 语义，仍按同一规则判。
 */
interface SegmentScan {
  readonly result: BashVerdict | undefined;
  readonly truncated: boolean;
}

/** 逐段扫管道；状态在非管道边界清空（上游输出不再传给下一条命令）。 */
function scanPipeSegments(command: string, mode: FindScanMode, deps: FindXargsDeps): SegmentScan {
  const state: SourceState = { tokens: undefined, secretTokens: undefined, filtered: false };
  const segmentation = deps.splitSegments(command);
  let result: BashVerdict | undefined;
  for (const [index, text] of segmentation.texts.entries()) {
    if (segmentation.pipeConnected[index] !== true) {
      state.tokens = undefined;
      state.secretTokens = undefined;
      state.filtered = false;
    }
    const current = segmentDangerOf(text, state, mode, deps);
    if (current !== undefined) {
      result ??= current;
      if (current.key === "rmrf") {
        result = current;
        break;
      }
    }
  }
  return { result, truncated: segmentation.truncated };
}

export function findXargsDanger(
  command: string,
  ctx: FindXargsContext,
  deps: FindXargsDeps,
): BashVerdict | undefined {
  const mode: FindScanMode = {
    windowsDialect: ctx.windowsDialect,
    windowsTrack: deps.isWindowsHost() || ctx.windowsDialect,
  };
  const scan = scanPipeSegments(command, mode, deps);
  return scan.truncated && scan.result?.key !== "rmrf"
    ? { key: "nestedShellUnconfirmed" }
    : scan.result;
}
