// lib/guard/container-rules.ts —— docker / kubectl 子命令判定（纯函数，无 I/O）。

import type { BashDenialKey } from "./verdict-types.ts";

/** 选项终止符：之后的词一律按位置参数读，不再当旗标。 */
const OPTION_TERMINATOR = "--";

/** kubectl 的 dry-run 值：只有 `client`/`server` 是预演；`none`/缺失/未知都会执行。 */
const KUBECTL_DRY_RUN_FLAG = "--dry-run";
const KUBECTL_DRY_RUN_VALUES: ReadonlySet<string> = new Set(["client", "server"]);

/** kubectl / docker 的全局取值旗标：`--namespace prod` 与 `--namespace=prod` 都要跳。
 *  kubectl 的日志旗标与 `--kuberc` 同样取独立值：漏登记时取值会落进位置词，
 *  真删除会被读成「子命令 = 取值」而整条漏判。 */
const KUBECTL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-n",
  "--namespace",
  "--context",
  "--kubeconfig",
  "-s",
  "--server",
  "--token",
  "--user",
  "--cluster",
  "--as",
  "--as-group",
  "--as-uid",
  "-v",
  "--v",
  "--vmodule",
  "--username",
  "--password",
  "--profile",
  "--profile-output",
  "--log-flush-frequency",
  "--log-file",
  "--log-file-max-size",
  "--log-dir",
  "--stderrthreshold",
  "--log-backtrace-at",
  "--as-user-extra",
  "--request-timeout",
  "--cache-dir",
  "--certificate-authority",
  "--client-certificate",
  "--client-key",
  "--tls-server-name",
  "--kuberc",
]);
const DOCKER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-H",
  "--host",
  "--context",
  "-c",
  "--config",
  "-l",
  "--log-level",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
]);

/** kubectl 的一趟扫描：位置词（跳过全局旗标与取值）与 dry-run 读数同源，
 *  免得取值旗标表与 dry-run 解析各维护一份、新旗标只补一处。 */
interface KubectlScan {
  readonly words: string[];
  readonly dryRun: boolean;
}

function kubectlScan(words: readonly string[]): KubectlScan {
  const args = words.slice(1);
  const out: string[] = [];
  let dryRun = false;
  let skipValue = false;
  let afterTerminator = false;
  for (const [offset, word] of args.entries()) {
    if (afterTerminator) {
      out.push(word);
    } else if (skipValue) {
      skipValue = false;
    } else if (word === OPTION_TERMINATOR) {
      afterTerminator = true;
    } else if (word === KUBECTL_DRY_RUN_FLAG) {
      const value = args[offset + 1];
      dryRun = value !== undefined && KUBECTL_DRY_RUN_VALUES.has(value.toLowerCase());
      skipValue = true;
    } else if (word.startsWith(`${KUBECTL_DRY_RUN_FLAG}=`)) {
      dryRun = KUBECTL_DRY_RUN_VALUES.has(
        word.slice(KUBECTL_DRY_RUN_FLAG.length + 1).toLowerCase(),
      );
    } else if (word.startsWith("-")) {
      const equals = word.indexOf("=");
      skipValue = equals === -1 && KUBECTL_VALUE_FLAGS.has(word);
    } else {
      out.push(word);
    }
  }
  return { words: out, dryRun };
}

/** 命令词之后的第一个位置词：词本身与它在原词表里的下标一起返回。 */
interface PositionalTerm {
  readonly word: string;
  readonly index: number;
}

/**
 * 跳过全局旗标及其独立取值后的位置词（附着值 `--flag=value` 只占一词）。
 *
 * 约定：`words[0]` 是 docker/kubectl 命令词本身；包装词（`sudo`/`env`）与路径前缀
 * 由调用方先剥离，否则子命令会读成包装词，整族判定静默失效。
 * 返回下标是为了让调用方能从**真正的子命令位置**切出后续参数：按词值反查
 * （`words.indexOf("compose")`）会命中旗标取值里的同名串。
 */
function commandWordsOf(
  words: readonly string[],
  valueFlags: ReadonlySet<string>,
): PositionalTerm[] {
  const out: PositionalTerm[] = [];
  let skipValue = false;
  let afterTerminator = false;
  for (const [offset, word] of words.slice(1).entries()) {
    const index = offset + 1;
    if (afterTerminator) {
      out.push({ word, index });
    } else if (skipValue) {
      skipValue = false;
    } else if (word === OPTION_TERMINATOR) {
      afterTerminator = true;
    } else if (word.startsWith("-")) {
      const equals = word.indexOf("=");
      const flag = equals === -1 ? word : word.slice(0, equals);
      skipValue = equals === -1 && valueFlags.has(flag);
    } else {
      out.push({ word, index });
    }
  }
  return out;
}

/** `docker <group> prune` / `docker prune`；资源名恰好叫 `prune` 不算。
 *  `buildx prune` 是真实的构建缓存清理（与 `builder prune` 同族）。 */
const DOCKER_PRUNE_GROUPS: ReadonlySet<string> = new Set([
  "system",
  "image",
  "container",
  "volume",
  "builder",
  "buildx",
  "network",
]);

/** `docker compose` 自己那层带取值的全局旗标：`-f compose.yml`、`--profile prod`。
 *  它们出现在 `compose` 与子命令之间，不跳取值会把 compose 文件名读成子命令。 */
const COMPOSE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-f",
  "--file",
  "-p",
  "--project-name",
  "--project-directory",
  "--env-file",
  "--profile",
  "--ansi",
  "--progress",
  "--parallel",
]);

/** 取一个词的旗标主名（`--volumes=true` 的 `=` 之前那一段）。 */
const flagNameOf = (word: string): string => {
  const equals = word.indexOf("=");
  return equals === -1 ? word : word.slice(0, equals);
};

/** 只有 down 之后的卷旗标才是删卷；显式 false 不删。 */
function volumeFlagDeletes(word: string, flag: string, equals: number): boolean {
  if (flag !== "-v" && flag !== "--volumes") {
    return false;
  }
  return equals === -1 || word.slice(equals + 1).toLowerCase() !== "false";
}

/** compose 的第一个位置词（跳过全局旗标与其取值）；没有位置词时返回 -1。 */
function composeSubcommandIndex(args: readonly string[]): number {
  let skipValue = false;
  let afterTerminator = false;
  for (const [index, word] of args.entries()) {
    if (skipValue) {
      skipValue = false;
    } else if (!afterTerminator && word === OPTION_TERMINATOR) {
      afterTerminator = true;
    } else if (!afterTerminator && word.startsWith("-")) {
      const flag = flagNameOf(word);
      skipValue = !word.includes("=") && COMPOSE_VALUE_FLAGS.has(flag);
    } else {
      return index;
    }
  }
  return -1;
}

/** compose 的全局 `--dry-run`（以及 `--dry-run=false` 的显式执行形）。 */
function composeDryRun(args: readonly string[]): boolean {
  return args.some(
    (word) =>
      word === "--dry-run" ||
      (word.startsWith("--dry-run=") && word.slice("--dry-run=".length).toLowerCase() !== "false"),
  );
}

/** `docker compose down -v/--volumes`：删掉 Compose 文件里声明的**命名卷**，数据不可撤销。
 *
 *  只认 `down` 子命令之后的 volume 旗标：`docker compose up -v` 不是删数据，
 *  `docker compose config --volumes` 也只是打印清单。`--volumes=false` 不删。
 *  `-v` 在 compose 的其它子命令里含义不同，所以位置必须钉在 `down` 之后——
 *  这是"按真实 CLI 语义判"而不是"见到 -v 就当删卷"。
 */

function composeVolumeFlagAfterDown(args: readonly string[]): boolean {
  const at = composeSubcommandIndex(args);
  if (at === -1 || args[at] !== "down" || composeDryRun(args)) {
    return false;
  }
  for (const word of args.slice(at + 1)) {
    if (word === OPTION_TERMINATOR) {
      break;
    }
    if (volumeFlagDeletes(word, flagNameOf(word), word.indexOf("="))) {
      return true;
    }
  }
  return false;
}

function composeDownVolumes(words: readonly string[]): boolean {
  const [first] = commandWordsOf(words, DOCKER_VALUE_FLAGS);
  if (first?.word !== "compose") {
    return false;
  }
  return composeVolumeFlagAfterDown(words.slice(first.index + 1));
}

export function dockerDanger(words: readonly string[]): BashDenialKey | undefined {
  const [sub, next] = commandWordsOf(words, DOCKER_VALUE_FLAGS);
  if (composeDownVolumes(words)) {
    return "composeDownVolumes";
  }
  return sub?.word === "prune" ||
    (sub !== undefined && DOCKER_PRUNE_GROUPS.has(sub.word) && next?.word === "prune")
    ? "dockerPrune"
    : undefined;
}

export function kubectlDanger(words: readonly string[]): BashDenialKey | undefined {
  const { words: positional, dryRun } = kubectlScan(words);
  return positional[0] === "delete" && !dryRun ? "kubectlDelete" : undefined;
}
