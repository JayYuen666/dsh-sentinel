// lib/guard/gh-rules.ts —— `gh` 的远端破坏判定（从 danger-rules 拆出）。

import { DANGER_RE } from "./danger-regexes.ts";
import type { BashVerdict } from "./verdict-types.ts";
import type { ShellToken } from "./command-segments.ts";

/** `gh` 的远端破坏子命令对（`repo delete`、`release delete`…）。 */
const GH_DESTRUCTIVE_PAIRS = new Set([
  "repo delete",
  "repo archive",
  "repo rename",
  "repo transfer",
  "release delete",
  "release delete-asset",
  "project delete",
  "codespace delete",
  "run delete",
  "cache delete",
  "secret delete",
  "variable delete",
  "label delete",
  "issue delete",
  "gist delete",
  "ssh-key delete",
  "gpg-key delete",
  "project item-delete",
  "project field-delete",
]);

const GRAPHQL_HIDDEN_LONG_RE = /^--(?:raw-field|field)=query=@/u;
const GRAPHQL_HIDDEN_SHORT_RE = /^-f/iu;

/** GraphQL 文档被藏在文件/标准输入里时，模型看不到是不是 mutation，按最坏情况处理。 */
function graphqlInputHidden(words: readonly string[]): boolean {
  return words.some(
    (word) =>
      word === "--input" ||
      word.startsWith("--input=") ||
      word.startsWith("query=@") ||
      GRAPHQL_HIDDEN_LONG_RE.test(word) ||
      (GRAPHQL_HIDDEN_SHORT_RE.test(word) && word.includes("query=@")),
  );
}

/** `gh api` 的 DELETE 写法：`-X DELETE` 的紧凑形都在这里。 */
const GH_API_DELETE_RE = /^(?:-X|--method)=?DELETE$/iu;
/** GraphQL 的 mutation 关键字（区分 `query` 与 `mutation`；`mutation` 也可能出现在变量名里，
 *  但真 GraphQL 文档里它作为操作类型出现时总是独立词，宁可多问一次也不静默放行写操作）。 */
const GRAPHQL_MUTATION_RE = /\bmutation\b/u;

/** `gh` 的取值旗标可以出现在子命令之间（`gh repo --repo o/r delete`），
 *  所以不能只跳过开头那一段：先把全局旗标的值摘掉，再看剩下的位置词。 */
const GH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-R",
  "--repo",
  "--hostname",
  "-H",
  "--config",
  "-X",
  "--method",
  "-f",
  "--raw-field",
  "-F",
  "--field",
  "-H",
  "--header",
  "--input",
  "--jq",
  "-q",
  "--template",
  "-t",
  "--limit",
  "-L",
  "--cache",
  "--interval",
  "--timeout",
  "--request",
]);

/** 去掉旗标与它们的取值后的位置词；`--` 之后整段都算位置词。 */
function positionalWords(tokens: readonly ShellToken[]): readonly string[] {
  const words: string[] = [];
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    /* v8 ignore next 2 —— 循环条件已保证下标在界内 */
    if (token === undefined) {
      break;
    }
    const word = token.value;
    if (word === "--") {
      for (const rest of tokens.slice(index + 1)) {
        words.push(rest.value);
      }
      break;
    }
    if (word.startsWith("-")) {
      index += GH_VALUE_FLAGS.has(word) ? 2 : 1;
    } else {
      words.push(word);
      index += 1;
    }
  }
  return words;
}

/** 只看命令头 basename 是否 `gh`；路径前缀与 `.exe` 后缀都不构成逃逸。
 *  `gh.exe repo delete` 在 Windows 上就是 `gh repo delete`，剥后缀与剥路径同一层做。
 *  保留原有的 `toLowerCase()`：Windows 的 `CMD` / PowerShell 命令名不区分大小写。 */
function isGhHead(head: ShellToken): boolean {
  const name = head.value
    .replace(DANGER_RE.pathSeparatorPrefix, "")
    .replace(DANGER_RE.executableSuffix, "");
  return name.toLowerCase() === "gh";
}

/** `gh` 的远端破坏：删仓库/发布/运行记录、绕过分支保护合并、`api -X DELETE`。 */
export function ghDestroyDanger(
  head: ShellToken,
  tokens: readonly ShellToken[],
): BashVerdict | undefined {
  let result: BashVerdict | undefined;
  if (isGhHead(head)) {
    const words = tokens.slice(1).map((token) => token.value);
    const positional = positionalWords(tokens);
    const pair = positional.length >= 2 ? `${positional[0]} ${positional[1]}` : "";
    const apiDelete =
      words.some(
        (word, index) =>
          (word === "-X" || word === "--method") && words[index + 1]?.toUpperCase() === "DELETE",
      ) || words.some((word) => GH_API_DELETE_RE.test(word));
    if (
      GH_DESTRUCTIVE_PAIRS.has(pair) ||
      (pair === "pr merge" &&
        words.some((word) => word === "--admin" || word === "--admin=true")) ||
      (positional[0] === "api" && apiDelete) ||
      (pair === "api graphql" &&
        (words.some((word) => GRAPHQL_MUTATION_RE.test(word)) || graphqlInputHidden(words)))
    ) {
      result = { key: "ghDestroy" };
    }
  }
  return result;
}
