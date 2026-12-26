// lib/guard/glob-match.ts —— 把 shell glob 模式编译成整串匹配的正则。

/** 目标里出现未展开的 glob 元字符：shell 会先展开它，判据该看展开后的那批路径。 */
export const GLOB_METACHAR_RE = /[*?[]/u;

/** 正则元字符：glob 模式的字面部分进 `new RegExp` 前必须转义。 */
const REGEX_METACHARS: ReadonlySet<string> = new Set(String.raw`\^$.|+()[]{}*?`);

/** 绝对路径尾斜杠不改变展开结果，但会让整串匹配的正则多要一格。 */
const TRAILING_SLASHES = /\/+$/u;

interface GlobPiece {
  readonly src: string;
  readonly next: number;
}

function starsOf(pattern: string, index: number): GlobPiece {
  return pattern.charAt(index + 2) === "/"
    ? { src: "(?:.*/)?", next: index + 3 }
    : { src: ".*", next: index + 2 };
}

function classOf(pattern: string, index: number): GlobPiece {
  const close = pattern.indexOf("]", index + 1);
  if (close === -1) {
    return { src: String.raw`\[`, next: index + 1 };
  }
  const body = pattern.slice(index + 1, close);
  const negated = body.startsWith("!") || body.startsWith("^");
  const inner = (negated ? body.slice(1) : body).replaceAll(/[\\[\]]/gu, (match) => `\\${match}`);
  return { src: `[${negated ? "^" : ""}${inner}]`, next: close + 1 };
}

function literalSource(pattern: string): string {
  let out = "";
  for (const ch of pattern) {
    out += REGEX_METACHARS.has(ch) ? `\\${ch}` : ch;
  }
  return out;
}

/** 把 glob 模式编译成**整串匹配**的正则（`^...$`）。
 *  `*`/`?` 不跨目录分隔符，`**` 跨；字符类保留内容（`[!a]` 转正则的 `[^a]`）。
 *  非法字符类（如逆序区间 `[z-a]`）退化为整串字面量：不能让畸形模式把同步守卫抛崩。
 */
export function globRegExp(pattern: string): RegExp {
  let src = "";
  let index = 0;
  while (index < pattern.length) {
    const ch = pattern.charAt(index);
    if (ch === "*" && pattern.charAt(index + 1) === "*") {
      const piece = starsOf(pattern, index);
      src += piece.src;
      index = piece.next;
    } else if (ch === "*") {
      src += "[^/]*";
      index += 1;
    } else if (ch === "?") {
      src += "[^/]";
      index += 1;
    } else if (ch === "[") {
      const piece = classOf(pattern, index);
      src += piece.src;
      index = piece.next;
    } else {
      src += REGEX_METACHARS.has(ch) ? `\\${ch}` : ch;
      index += 1;
    }
  }
  try {
    return new RegExp(`^${src}$`, "u");
  } catch {
    return new RegExp(`^${literalSource(pattern)}$`, "u");
  }
}

/**
 * 一个**绝对** glob 目标能否落到受保护探针上——探针各试"本身"与"其下一层"
 * （`/etc/*` 展开的是 `/etc/<项>`，不是 `/etc` 本身）。判"能否"而不是"会"：
 * 命中即拦，方向与 `rm` 那一族"宁可多拦"一致。
 *
 * 相对 glob 在这里一律不命中：`*` 展开的是当前目录里的条目，不是家目录。Windows 上
 * 家目录是反斜杠串，`*` 的 `[^/]*` 会整串命中它——不放这道门，`rm -rf *` 会被误判成
 * 家目录整树删除。
 */
export function absoluteGlobCouldHit(pattern: string, probes: readonly string[]): boolean {
  if (!pattern.startsWith("/")) {
    return false;
  }
  const body = pattern.replace(TRAILING_SLASHES, "");
  if (body.length === 0) {
    // `/` 展开就是根这一层本身；空模式会被编译成"只匹配空串"，反而一条探针都命中不到。
    return true;
  }
  const re = globRegExp(body);
  return probes.some((probe) => re.test(probe) || re.test(`${probe}/x`));
}
