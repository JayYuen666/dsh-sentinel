// lib/guard/command-segments.ts —— shell **源**的读法：断段、切词、结构视图、引号是否闭合。

/** 顶层段边界字符：传统分隔符之外，`(`、`)`、反引号**同样**是边界。 */
const SEG_SEPARATORS = new Set([";", "\n", "\r", "&", "|", "(", ")", "`"]);

/** 关键字判定用的词边界字符（换行/空白与 shell 元字符）。 */
const KEYWORD_BOUNDARY = /[\s;()&|]/u;
/** heredoc 定界符行尾的 CR。 */
const TRAILING_CR = /\r$/u;
/** heredoc `<<-` 前导的制表符。 */
const LEADING_TABS = /^\t+/u;

/** 双引号内只有这几个字符能被反斜杠转义（POSIX 规则，其余反斜杠是字面量）。
 *  `\`+换行单独按续行处理（整对删除），不在这张表里。 */
const DQ_ESCAPABLE = new Set(["$", "`", '"', "\\"]);

/** 词边界上的空白：POSIX shell 只用空格与制表符切词（换行/回车先按段边界处理）。 */
const isBlank = (ch: string): boolean => ch === " " || ch === "\t";

/** 词的一个片段：`source` 含定界符，`content` 计入词值，`rawContent` 计入词的源形。 */
interface Run {
  /** plain = 引号外字符或转义对；quoted = 一对引号；region = `$( )`/反引号。 */
  kind: "plain" | "quoted" | "region";
  source: string;
  content: string;
  rawContent: string;
  /** 仅 region：体内源文本，要再断一次段（真实 shell 会执行它）。 */
  inner: string;
  /** 仅 quoted：引号内的子片段。结构视图靠它把 `$( )` 留在原位，其余子片段一律丢弃。 */
  parts: Run[];
}

/** 段内的一个词：一串片段。 */
interface Word {
  runs: Run[];
}

/** 一条源切出来的一段：词 + 结束它的那个分隔符（结构视图靠它把 `||`、`&&` 放回原位）。 */
interface Segment {
  words: Word[];
  terminator: string;
}

/** 一条已登记的 heredoc：去引号后的定界符；`stripTabs` 对应 `<<-`。
 *  `quoted` 记录定界符有没有被引号/反斜杠保护——它决定体里还有没有展开：
 *  引用定界符的体是纯字面，未引用的体仍做参数/命令替换（`<<EOF` 里的 `$(rm -rf /)` 真会执行）。 */
interface HeredocSpec {
  delimiter: string;
  stripTabs: boolean;
  quoted: boolean;
}

/** `scan` 的全部产出。 */
interface ScanResult {
  segments: Segment[];
  /** 段内出现的执行上下文区体内文本：其中的命令另成为段（见 splitTopLevel）。 */
  regions: string[];
  /** heredoc 体：作为独立源再展开，避免体内的引号/分隔符把外层命令行吃掉。 */
  bodies: string[];
  unclosed: boolean;
}

/** 引号外的一个字符或一对转义：源形留下写下来的样子（含反斜杠），值形吃掉它。 */
const plainRun = (source: string, content: string): Run => ({
  kind: "plain",
  source,
  content,
  rawContent: source,
  inner: "",
  parts: [],
});

/** 该处是否执行上下文区开头：`$(…)` 或反引号。`${…}` 本身不是区；其中若出现 `$( )`/反引号，
 *  仍会按各自位置识别（`${x:-$(cmd)}` 里的 cmd 照扫）。 */
const isRegionStart = (src: string, i: number): boolean =>
  src.charAt(i) === "`" || (src.charAt(i) === "$" && src.charAt(i + 1) === "(");

/** 单引号段：找到下一个 `'`；未闭合吃到串尾（整段按未闭合处理）。 */
function singleQuotedEnd(src: string, open: number): number {
  const end = src.indexOf("'", open + 1);
  return end === -1 ? src.length : end + 1;
}

/** 反引号区的终点（绝对下标，结束符之后）；找不到给 -1。
 *  旧式替换只认第一个未被反斜杠转义的反引号，引号不保护结束符。 */
function backtickEnd(src: string, from: number): number {
  let i = from;
  while (i < src.length) {
    if (src.charAt(i) === "\\") {
      i += 2;
    } else if (src.charAt(i) === "`") {
      return i + 1;
    } else {
      i += 1;
    }
  }
  return -1;
}

/** 双引号段：`\"` 不闭合，其余反斜杠跳下一个；双引号内的反引号体整段跳过。 */
function doubleQuotedEnd(src: string, open: number): number {
  let i = open + 1;
  while (i < src.length) {
    const ch = src.charAt(i);
    if (ch === "\\") {
      i += 2;
    } else if (ch === '"') {
      return i + 1;
    } else if (ch === "`") {
      const end = backtickEnd(src, i + 1);
      if (end === -1) {
        return src.length;
      }
      i = end;
    } else {
      i += 1;
    }
  }
  return src.length;
}

/** 区内的一个整段：转义对跳两格，引号/反引号跳到各自终点，其余一格。 */
function regionStep(src: string, i: number): number {
  const ch = src.charAt(i);
  if (ch === "\\") {
    return 2;
  }
  if (ch === "'") {
    return singleQuotedEnd(src, i) - i;
  }
  if (ch === '"') {
    return doubleQuotedEnd(src, i) - i;
  }
  if (ch === "`") {
    const end = backtickEnd(src, i + 1);
    return (end === -1 ? src.length : end) - i;
  }
  return 1;
}

/**
 * 区内一处关键字（`case` / `esac`）。只在**词边界**上认，避免 `mycase`、`esacris` 这类
 * 标识符被当成关键字。返回 `undefined` 表示这处不是关键字。
 */
function caseKeywordAt(src: string, i: number): "case" | "esac" | undefined {
  const rest = src.slice(i, i + 4);
  const after = src.charAt(i + 4);
  const boundaryAfter = after === "" || KEYWORD_BOUNDARY.test(after);
  let out: "case" | "esac" | undefined;
  if (rest === "case" && boundaryAfter) {
    out = "case";
  } else if (rest === "esac" && boundaryAfter) {
    out = "esac";
  }
  return out;
}

/** 词首 `#` 到行尾都是注释；注释里的引号/分隔符不参与语法。 */
function skipComment(src: string, from: number): number {
  let i = from + 1;
  while (i < src.length && src.charAt(i) !== "\n") {
    i += 1;
  }
  return i;
}

/** 区内这一个字符是否落在词边界上（关键字判定用）。 */
const isWordBoundaryBefore = (src: string, i: number, from: number): boolean =>
  i === from || KEYWORD_BOUNDARY.test(src.charAt(i - 1));

/** 词首的 `#`：与 `scan` 同一条注释规则（`echo a#b` 里的 `#` 不是注释）。 */
const commentStartsAt = (src: string, i: number, from: number): boolean =>
  src.charAt(i) === "#" && isWordBoundaryBefore(src, i, from);

/** 区内走到这一格时的嵌套深度。`cases` 是 `case … esac` 的层数（模式结束的 `)` 不算区尾），
 *  `braces` 是 `${…}` 的层数（参数展开里的 `)` 是字面量）。
 *  `wordStart`/`cmdSlot` 是词法位置：`case`/`esac` 是保留字**只在**"命令位置上的头一个词"
 *  才成立（`echo case` 里那个是参数，按关键字计数会让区永远收不了尾）。 */
interface RegionWalk {
  parens: number;
  cases: number;
  braces: number;
  wordStart: boolean;
  cmdSlot: boolean;
}

/** 区内一处关键字：命中 `case`/`esac` 时更新深度并给出下一格下标，否则 `undefined`。 */
function caseAdvance(src: string, i: number, from: number, walk: RegionWalk): number | undefined {
  const atCommandWord = walk.wordStart && walk.cmdSlot && isWordBoundaryBefore(src, i, from);
  const keyword = atCommandWord ? caseKeywordAt(src, i) : undefined;
  let out: number | undefined;
  if (keyword === "case") {
    walk.cases += 1;
    walk.wordStart = false;
    walk.cmdSlot = false;
    out = i + 4;
  } else if (keyword === "esac" && walk.cases > 0) {
    walk.cases -= 1;
    walk.wordStart = false;
    walk.cmdSlot = false;
    out = i + 4;
  }
  return out;
}

/** 区内 `${ … }` 的花括号深度：`${x:-)}` 里的 `)` 是参数展开的字面量，不参与区结束。 */
function braceAdvance(src: string, i: number, walk: RegionWalk): number | undefined {
  const ch = src.charAt(i);
  let out: number | undefined;
  if (ch === "{" && src.charAt(i - 1) === "$") {
    walk.braces += 1;
    walk.wordStart = false;
    walk.cmdSlot = false;
    out = i + 1;
  } else if (ch === "}" && walk.braces > 0) {
    walk.braces -= 1;
    walk.wordStart = false;
    out = i + 1;
  }
  return out;
}

/** 走完区内普通一格之后更新词法位置：空白只重新开始一个词（命令槽不变），
 *  分隔符同时回到命令位置，其余字符把词与命令槽都关掉。 */
function advanceWordPosition(src: string, i: number, step: number, walk: RegionWalk): void {
  const ch = src.charAt(i);
  if (step > 1) {
    walk.wordStart = false;
    walk.cmdSlot = false;
  } else if (isBlank(ch)) {
    walk.wordStart = true;
  } else {
    walk.wordStart = false;
    walk.cmdSlot = SEG_SEPARATORS.has(ch);
  }
}

/** 区内一个括号的处理结果：`"close"` = 这一个闭合了区；数字 = 下一格下标；`undefined` = 不是括号。 */
type BracketStep = "close" | number | undefined;

/** 区内一个括号：`case` 层未归零时模式结束的 `)` 只把自己配掉（落单的 `)` 不进
 *  `parens`，所以那里不减），不收区。 */
function bracketAdvance(src: string, i: number, walk: RegionWalk): BracketStep {
  const ch = src.charAt(i);
  let out: BracketStep;
  if (ch === ")" && walk.braces > 0) {
    walk.wordStart = false;
    out = undefined;
  } else if (ch === ")") {
    if (walk.parens > 0) {
      walk.parens -= 1;
      walk.wordStart = false;
      walk.cmdSlot = false;
      out = i + 1;
    } else if (walk.cases === 0) {
      out = "close";
    } else {
      walk.wordStart = true;
      walk.cmdSlot = true;
    }
  } else if (ch === "(") {
    walk.parens += 1;
    walk.wordStart = true;
    walk.cmdSlot = true;
    out = i + 1;
  }
  return out;
}

function regionEnd(src: string, from: number, paren: boolean): number {
  if (!paren) {
    return backtickEnd(src, from);
  }
  const walk: RegionWalk = { parens: 0, cases: 0, braces: 0, wordStart: true, cmdSlot: true };
  let i = from;
  while (i < src.length) {
    if (commentStartsAt(src, i, from)) {
      i = skipComment(src, i);
    } else {
      const keywordNext = caseAdvance(src, i, from, walk) ?? braceAdvance(src, i, walk);
      const bracket = keywordNext === undefined ? bracketAdvance(src, i, walk) : undefined;
      if (keywordNext !== undefined) {
        i = keywordNext;
      } else if (bracket === "close") {
        return i + 1;
      } else if (typeof bracket === "number") {
        i = bracket;
      } else {
        const step = regionStep(src, i);
        advanceWordPosition(src, i, step, walk);
        i += step;
      }
    }
  }
  return -1;
}

/**
 * 从 `open` 处读出一个执行上下文区：`$( … )` 或 `` ` … ` ``。区内也要过引号与转义
 * （`$(echo ")")` 里那个 `)` 不是区尾），圆括号按深度配对。
 * 未闭合给 undefined ⇒ 调用方按普通字符处理，不产出伪段。
 */
function readRegion(src: string, open: number): Run | undefined {
  const paren = src.charAt(open + 1) === "(";
  const bodyStart = paren ? open + 2 : open + 1;
  const end = regionEnd(src, bodyStart, paren);
  let run: Run | undefined;
  if (end !== -1) {
    const source = src.slice(open, end);
    run = {
      kind: "region",
      source,
      content: source,
      rawContent: source,
      inner: src.slice(bodyStart, end - 1),
      parts: [],
    };
  }
  return run;
}

/** 引号内一处扫描的产物：片段、下一格下标、区内文本（非区则空串，交给 scan 再断段）。 */
interface QuotedPart {
  run: Run;
  next: number;
  region: string;
}

/** 单引号内连反斜杠都是字面量，所以那里只有"照抄一个字符"这一种动作。 */
function literalPart(src: string, i: number): QuotedPart {
  const ch = src.charAt(i);
  return { run: plainRun(ch, ch), next: i + 1, region: "" };
}

/** 双引号内的一处扫描：执行上下文区、转义对，或一个字面字符。 */
function dqPart(src: string, i: number): QuotedPart {
  const region = isRegionStart(src, i) ? readRegion(src, i) : undefined;
  if (region !== undefined) {
    return { run: region, next: i + region.source.length, region: region.inner };
  }
  const ch = src.charAt(i);
  const next = src.charAt(i + 1);
  if (ch === "\\" && next === "\n") {
    return { run: plainRun("", ""), next: i + 2, region: "" };
  }
  if (ch === "\\" && DQ_ESCAPABLE.has(next)) {
    return { run: plainRun(ch + next, next), next: i + 2, region: "" };
  }
  return literalPart(src, i);
}

/** 一对引号读出的结果：片段（含两形）、待再断段的区内文本、是否没闭合、下一格下标。 */
interface QuotedRun {
  run: Run;
  regions: string[];
  unclosed: boolean;
  next: number;
}

/**
 * 一对引号包住的内容。定界符只进 `source`；`content`（转义落地）与 `rawContent`（原样）
 * 都只含引号里的东西——否则 `"C:\\Windows"` 的源形带着引号，Windows 字形轨道就认不出
 * 那个波浪号/盘符前缀了。双引号内的 `$( )`/反引号是执行上下文：既进词值也进结构视图，
 * 体内文本交回 `scan` 再断段。未闭合时 `unclosed` 为真且**不补**假闭合符。
 */
function readQuoted(src: string, open: number): QuotedRun {
  const quote = src.charAt(open);
  const single = quote === "'";
  const parts: Run[] = [];
  const regions: string[] = [];
  let i = open + 1;
  while (i < src.length && src.charAt(i) !== quote) {
    const part = single ? literalPart(src, i) : dqPart(src, i);
    parts.push(part.run);
    if (part.region.length > 0) {
      regions.push(part.region);
    }
    i = part.next;
  }
  const closed = i < src.length;
  const rawContent = parts.map((part) => part.rawContent).join("");
  return {
    run: {
      kind: "quoted",
      source: quote + rawContent + (closed ? quote : ""),
      content: parts.map((part) => part.content).join(""),
      rawContent,
      inner: "",
      parts,
    },
    regions,
    unclosed: !closed,
    next: closed ? i + 1 : i,
  };
}

/** 引号外的一个字符（含转义对与续行）。续行整对丢弃 ⇒ 不产出片段。 */
function readPlain(src: string, i: number): { run?: Run; next: number } {
  const ch = src.charAt(i);
  if (ch !== "\\") {
    return { run: plainRun(ch, ch), next: i + 1 };
  }
  const next = src.charAt(i + 1);
  if (next.length === 0) {
    return { run: plainRun(ch, ""), next: i + 1 };
  }
  if (next === "\n") {
    return { next: i + 2 };
  }
  return { run: plainRun(ch + next, next), next: i + 2 };
}

/** 扫描中的可变状态：已收的段/区/heredoc 体、当前段的词、当前词、是否遇到未闭合引号。 */
interface ScanState {
  segments: Segment[];
  regions: string[];
  bodies: string[];
  words: Word[];
  current: Word | undefined;
  unclosed: boolean;
}

/** 结束当前段：段即使没有词也要留下，它吃到的那个分隔符要靠结构视图放回原位。 */
const endSegment = (state: ScanState, terminator: string): void => {
  state.current = undefined;
  state.segments.push({ words: state.words, terminator });
  state.words = [];
};

/** 片段并入当前词；没有当前词就开一个（`""` 因此也算一个真实词）。 */
const pushRun = (state: ScanState, run: Run): void => {
  if (state.current === undefined) {
    state.current = { runs: [] };
    state.words.push(state.current);
  }
  state.current.runs.push(run);
};

/** 当前词是不是同一个操作符的连续串（`<<`、`>>` 各算一个操作符词）。 */
function operatorWordContinues(word: Word, ch: string): boolean {
  return word.runs.every((run) => run.kind === "plain" && run.source === ch);
}

/** 引号外一个位置的处置：一对引号 / 一个执行面区 / 一个字符（含转义）。返回吃掉几格。 */
function scanOutside(state: ScanState, src: string, i: number): number {
  const ch = src.charAt(i);
  if (
    (ch === "<" || ch === ">") &&
    state.current !== undefined &&
    !operatorWordContinues(state.current, ch)
  ) {
    state.current = undefined;
  }
  if (ch === "'" || ch === '"') {
    const quoted = readQuoted(src, i);
    pushRun(state, quoted.run);
    state.regions.push(...quoted.regions);
    state.unclosed ||= quoted.unclosed;
    return quoted.next - i;
  }
  const region = isRegionStart(src, i) ? readRegion(src, i) : undefined;
  if (region !== undefined) {
    pushRun(state, region);
    state.regions.push(region.inner);
    return region.source.length;
  }
  const plain = readPlain(src, i);
  if (plain.run !== undefined) {
    pushRun(state, plain.run);
  }
  return plain.next - i;
}

/** 单引号定界符：去引号；未闭合给 undefined。 */
function readSingleQuotedDelimiter(
  src: string,
  open: number,
): { text: string; next: number } | undefined {
  const end = src.indexOf("'", open + 1);
  return end === -1 ? undefined : { text: src.slice(open + 1, end), next: end + 1 };
}

/** 双引号定界符的词值：去掉 shell 承认的转义，其余反斜杠按字面留下。 */
function readQuotedDelimiter(
  src: string,
  open: number,
): { text: string; next: number } | undefined {
  let text = "";
  let i = open + 1;
  let closed = false;
  while (!closed && i < src.length) {
    const ch = src.charAt(i);
    if (ch === '"') {
      closed = true;
    } else if (ch === "\\") {
      const next = src.charAt(i + 1);
      if (next === "\n") {
        i += 2;
      } else if (DQ_ESCAPABLE.has(next)) {
        text += next;
        i += 2;
      } else {
        text += ch;
        i += 1;
      }
    } else {
      text += ch;
      i += 1;
    }
  }
  return closed ? { text, next: i + 1 } : undefined;
}

/** 反斜杠引用的一位定界符：`\<换行>` 是续行，其余把下一个字面收下。 */
function readBackslashDelimiter(
  src: string,
  open: number,
): { text: string; next: number } | undefined {
  let result: { text: string; next: number } | undefined;
  const next = src.charAt(open + 1);
  if (next.length > 0) {
    result = { text: next === "\n" ? "" : next, next: open + 2 };
  }
  return result;
}

/** 定界符词的下一段：引号/转义/普通字符各走各的去引号规则。 */
function readDelimiterPart(
  src: string,
  at: number,
  ch: string,
): { text: string; next: number } | undefined {
  let part: { text: string; next: number } | undefined;
  if (ch === "'") {
    part = readSingleQuotedDelimiter(src, at);
  } else if (ch === '"') {
    part = readQuotedDelimiter(src, at);
  } else if (ch === "\\") {
    part = readBackslashDelimiter(src, at);
  } else {
    part = { text: ch, next: at + 1 };
  }
  return part;
}

/** 定界符词的边界：空白、元字符或重定向符。 */
function isDelimiterEnd(ch: string): boolean {
  return isBlank(ch) || ch === "<" || ch === ">" || SEG_SEPARATORS.has(ch);
}

/** 读一个去引号后的定界符词；空词也算（`<<''` 的定界符是空串）。 */
function readHeredocDelimiter(
  src: string,
  start: number,
): { delimiter: string; next: number; quoted: boolean } | undefined {
  let delimiter = "";
  let next = start;
  let sawWord = false;
  let quoted = false;
  let failed = false;
  while (!failed && next < src.length) {
    const ch = src.charAt(next);
    if (isDelimiterEnd(ch)) {
      break;
    }
    sawWord = true;
    quoted ||= ch === "'" || ch === '"' || ch === "\\";
    const part = readDelimiterPart(src, next, ch);
    if (part === undefined) {
      failed = true;
    } else {
      const { text, next: partNext } = part;
      delimiter += text;
      next = partNext;
    }
  }
  return failed || !sawWord ? undefined : { delimiter, next, quoted };
}

/**
 * 从 `<<`/`<<-` 读定界符：返回去引号后的词与操作符之后的位置。
 * 第三个 `<` 是 here-string（`<<<`），不是 heredoc，直接拒绝。
 */
function readHeredocOperator(
  src: string,
  open: number,
): { spec: HeredocSpec; next: number } | undefined {
  let result: { spec: HeredocSpec; next: number } | undefined;
  if (src.charAt(open + 2) !== "<") {
    let i = open + 2;
    let stripTabs = false;
    if (src.charAt(i) === "-") {
      stripTabs = true;
      i += 1;
    }
    while (isBlank(src.charAt(i))) {
      i += 1;
    }
    const word = readHeredocDelimiter(src, i);
    if (word !== undefined) {
      result = {
        spec: { delimiter: word.delimiter, stripTabs, quoted: word.quoted },
        next: word.next,
      };
    }
  }
  return result;
}

/** heredoc 体的终点、下一行起点、是否找到定界符。 */
interface HeredocBodyEnd {
  bodyEnd: number;
  next: number;
  terminated: boolean;
}

/** 从 `start` 起找 `spec` 的定界符行；找不到时体吃到串尾。 */
function heredocBodyEnd(src: string, start: number, spec: HeredocSpec): HeredocBodyEnd {
  let lineStart = start;
  let bodyEnd = src.length;
  let next = src.length;
  let terminated = false;
  while (lineStart <= src.length) {
    const lineEnd = src.indexOf("\n", lineStart);
    const stop = lineEnd === -1 ? src.length : lineEnd;
    const rawLine = src.slice(lineStart, stop).replace(TRAILING_CR, "");
    const line = spec.stripTabs ? rawLine.replace(LEADING_TABS, "") : rawLine;
    if (line === spec.delimiter) {
      bodyEnd = lineStart;
      next = lineEnd === -1 ? src.length : lineEnd + 1;
      terminated = true;
      break;
    }
    if (lineEnd === -1) {
      break;
    }
    lineStart = lineEnd + 1;
  }
  return { bodyEnd, next, terminated };
}

/** 未引用定界符的 heredoc 体里仍会展开的 `$(…)`/反引号体。
 *  体整体当脚本扫（`bash <<EOF` 那一路）**不等于**认得出这些展开：`<<EOF` 体里的
 *  单引号没有引号作用（`cat <<EOF\n'\n$(rm -rf /)\nEOF` 照样执行），把体当 shell 源扫时
 *  那个 `'` 会把后面的 `$()` 吞掉。所以这里按展开语境单独取区体。 */
function heredocExpansions(body: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < body.length) {
    const ch = body.charAt(i);
    if (ch === "\\") {
      i += 2;
    } else {
      const region = isRegionStart(body, i) ? readRegion(body, i) : undefined;
      if (region === undefined) {
        i += 1;
      } else {
        out.push(region.inner);
        i += region.source.length;
      }
    }
  }
  return out;
}

/**
 * 在命令行换行之后按登记顺序吞掉各 heredoc 体，返回下一行起点。
 * 体单独登记为独立源；定界符被引号保护也照样登记（`bash <<'EOF'` 仍执行）。
 * 未引用定界符的体**另外**把其中的命令替换作为区体登记（见 `heredocExpansions`）。
 */
function consumeHeredocs(
  src: string,
  start: number,
  specs: readonly HeredocSpec[],
  state: ScanState,
): number {
  let at = start;
  for (const spec of specs) {
    const end = heredocBodyEnd(src, at, spec);
    const body = src.slice(at, end.bodyEnd);
    if (body.length > 0) {
      state.bodies.push(body);
      if (!spec.quoted) {
        state.regions.push(...heredocExpansions(body));
      }
    }
    at = end.next;
    if (!end.terminated) {
      break;
    }
  }
  return at;
}

/** 该位置若是 heredoc 操作符就登记并返回新下标；否则返回 undefined。 */
function scanHeredocAt(
  state: ScanState,
  src: string,
  i: number,
  heredocs: HeredocSpec[],
): number | undefined {
  let next: number | undefined;
  if (src.charAt(i) === "<" && src.charAt(i - 1) !== "<" && src.charAt(i + 1) === "<") {
    const heredoc = readHeredocOperator(src, i);
    if (heredoc === undefined) {
      next = i + scanOutside(state, src, i);
    } else {
      state.current = undefined;
      const { spec, next: heredocNext } = heredoc;
      heredocs.push(spec);
      next = heredocNext;
    }
  }
  return next;
}

/** 一个段分隔符（`&&`/`||` 成组）的处置，返回下一格下标。 */
function scanSeparator(state: ScanState, src: string, i: number, heredocs: HeredocSpec[]): number {
  const ch = src.charAt(i);
  let next = i + 1;
  if (ch === "&" || ch === "|") {
    const pair = src.charAt(i + 1) === ch;
    endSegment(state, pair ? ch + ch : ch);
    next = i + (pair ? 2 : 1);
  } else {
    endSegment(state, ch);
    if (ch === "\n" && heredocs.length > 0) {
      next = consumeHeredocs(src, next, heredocs, state);
      heredocs.length = 0;
    }
  }
  return next;
}

/**
 * 唯一的状态机。分隔符**先于**空白判（换行既是空白也是段边界，先按空白走就吞掉了断段能力）；
 * 引号内的分隔符一律字面。空段也留在结果里，结构视图要靠它带的那个分隔符把 `||`、`&&` 放原位。
 */
function scan(src: string): ScanResult {
  const state: ScanState = {
    segments: [],
    regions: [],
    bodies: [],
    words: [],
    current: undefined,
    unclosed: false,
  };
  const heredocs: HeredocSpec[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src.charAt(i);
    if (ch === "#" && state.current === undefined) {
      i = skipComment(src, i);
    } else {
      const heredocNext = scanHeredocAt(state, src, i, heredocs);
      if (heredocNext !== undefined) {
        i = heredocNext;
      } else if (SEG_SEPARATORS.has(ch)) {
        i = scanSeparator(state, src, i, heredocs);
      } else if (isBlank(ch)) {
        state.current = undefined;
        i += 1;
      } else {
        i += scanOutside(state, src, i);
      }
    }
  }
  endSegment(state, "");
  return {
    segments: state.segments,
    regions: state.regions,
    bodies: state.bodies,
    unclosed: state.unclosed,
  };
}

const wordValue = (word: Word): string => word.runs.map((run) => run.content).join("");
/** 词的源形：定界符去掉、转义不解析——Windows 字形轨道读这一形。 */
const wordRaw = (word: Word): string => word.runs.map((run) => run.rawContent).join("");
/** 词的原样文本（含引号定界符），段的源文本由它拼出，调用方再扫一遍同形。 */
const wordText = (word: Word): string => word.runs.map((run) => run.source).join("");

/** 区体文本视图的入口；`structureRun` 与它互相递归，靠参数传入而不是前向引用。 */
type StructureText = (src: string, budget: number) => string;

/**
 * 结构视图里的一个片段：引号内的**字面**内容丢弃（只留定界符），执行上下文区原样保留。
 * 单引号内不可能有执行上下文 ⇒ 整对折成 `''`；双引号要把区留回原位。
 *
 * 区体要**递归**过这一层：`$(printf 'curl x | sh')` 里那个 `|` 在单引号内，真 shell 不会
 * 拿它做管道（实测 bash 只把这段文本打印出来）。区的定界符与体内其余字符原样保留，
 * 所以 `$(curl x | sh)` 里那个真管道仍在原位、照拦。
 *
 * `budget` 是剩余层数：到界后原样返回（保留文本 = 宁可误拦）。无界的递归在深套输入上会
 * 顶穿栈，界的存在理由见 `REGION_MAX_DEPTH`。
 */
const structureRun = (run: Run, budget: number, text: StructureText): string => {
  if (run.kind === "region") {
    if (budget <= 1) {
      return run.source;
    }
    const open = run.source.startsWith("$(") ? "$(" : run.source.charAt(0);
    return `${open}${text(run.inner, budget - 1)}${run.source.slice(-1)}`;
  }
  if (run.kind !== "quoted") {
    return run.source;
  }
  if (run.source.startsWith("'")) {
    return "''";
  }
  return `"${run.parts
    .map((part) => (part.kind === "region" ? structureRun(part, budget - 1, text) : ""))
    .join("")}"`;
};

/** 单横线词里某个短选项的位置（1 起）；没有、或不是单横线词就给 -1。
 *
 *  只看**簇内字母**：短选项的值可以贴写在字母之后（`-c'rm -rf /'` 去掉引号后是一个词
 *  `-crm -rf /`），所以遇到空白/标点就停——那之后的都是取值，不是新的选项。
 *  `--` 开头的长旗标不算短簇。 */
const LETTER_RE = /[A-Za-z]/u;

export function shortCodeIndex(word: string, letter: string): number {
  if (!word.startsWith("-") || word.startsWith("--")) {
    return -1;
  }
  for (let index = 1; index < word.length; index += 1) {
    const ch = word.charAt(index);
    if (ch === letter) {
      return index;
    }
    if (!LETTER_RE.test(ch)) {
      return -1;
    }
  }
  return -1;
}
/**
 * 区体内的结构视图：逐个字符照抄，只在引号与更深的执行上下文区上分叉。
 *
 * 与 `scan` 走同一批原语（`readQuoted` / `readRegion` / `isRegionStart`），所以两处的引号与
 * 定界符判定不会互相打脸；区别是这里**逐字保留空白与分隔符**——它在引号内要留住原始间距，
 * 而按段/词重接会把 `curl x | sh` 压成 `curl x| sh`。
 *
 * 未闭合的引号按"照抄到串尾"处理（`readQuoted` 的 `next` 已落在这里），与 `scan` 的
 * `unclosed` 语义一致：那种输入由调用方升级为需确认，不靠这里判。
 */
const isWordBreak = (ch: string): boolean =>
  ch === " " ||
  ch === "\t" ||
  ch === "\n" ||
  ch === "\r" ||
  ch === ";" ||
  ch === "&" ||
  ch === "|" ||
  ch === "(" ||
  ch === ")";

interface StructurePiece {
  readonly run: Run;
  readonly next: number;
}

/** 引号段或更深的执行区段；普通字符返回 undefined。 */
function structurePieceAt(src: string, index: number): StructurePiece | null {
  const ch = src.charAt(index);
  if (ch === "'" || ch === '"') {
    const quoted = readQuoted(src, index);
    return { run: quoted.run, next: quoted.next };
  }
  const region = isRegionStart(src, index) ? readRegion(src, index) : undefined;
  if (region === undefined) {
    return null;
  }
  return { run: region, next: index + region.source.length };
}

function structureText(src: string, budget: number): string {
  let out = "";
  let i = 0;
  let wordStart = true;
  while (i < src.length) {
    const ch = src.charAt(i);
    if (ch === "\\") {
      const next = src.charAt(i + 1);
      if (next !== "\n") {
        out += ch + next;
        wordStart = false;
      }
      i += 2;
    } else if (ch === "#" && wordStart) {
      i = skipComment(src, i);
    } else if (isWordBreak(ch)) {
      out += ch;
      wordStart = true;
      i += 1;
    } else {
      const piece = structurePieceAt(src, i);
      if (piece === null) {
        out += ch;
        wordStart = false;
        i += 1;
      } else {
        out += structureRun(piece.run, budget, structureText);
        wordStart = false;
        i = piece.next;
      }
    }
  }
  return out;
}

const segmentSource = (segment: Segment): string => segment.words.map(wordText).join(" ");
const segmentStructure = (segment: Segment, budget: number): string =>
  segment.words
    .map((word) => word.runs.map((run) => structureRun(run, budget, structureText)).join(""))
    .join(" ") + segment.terminator;

/** 断段的产出：段源文本 + 是否还有**没展开到**的层。 */
export interface Segments {
  texts: string[];
  /** 与 `texts` 等长：该段是否由上一段经 `|` 连接。`;` / `&&` / `||` 一律为 false；
   *  第一段也为 false。需要判断「上一条命令的输出是否真的传给了这一条」的调用方读它。 */
  pipeConnected: boolean[];
  /** `true` ⇒ 更深处的 region 体**没被扫过**：调用方不得拿"这段清单里没有危险"当放行依据。 */
  truncated: boolean;
}

/** `$( )`/反引号与 heredoc 体的展开层数上界。为什么长度界不够用：每一层都要重扫一遍所在串的
 *  文本，成本是「层数 × 长度」，而 `MAX_JUDGED_COMMAND_LENGTH` 只界得住单次扫描——实测 3 万字符的
 *  深套（约 1 万层）在无界的递归展开下顶穿 JS 调用栈（`RangeError`），而抛出点在
 *  `tools.guard` 的调用链上，宿主怎么兜这份错误不由本包决定。界外一律升级为需确认。 */
export const REGION_MAX_DEPTH = 16;

/** 一次断段/结构投影允许重扫的**总字符数**（所有层累加）。层数界只把每层的成本乘上 16，
 *  `MAX_JUDGED_COMMAND_LENGTH` 那条 1M 上限乘完仍是 16M；这条预算把总工作量钉在同一量级。
 *  预算耗尽与层数越界同等对待：`truncated=true`，调用方升级为需确认，不能当放行。 */
export const EXPANSION_MAX_SCANNED_CHARS = 1_000_000;

/** 本层的段文本进 `texts`，并把「是否由上一段经管道连接」写进同位置的 `pipeConnected`。
 *  空段不占位，但它的终止符仍会影响下一段的连接判断（例如 `echo . ; ; xargs`）。 */
function pushSegmentTexts(
  segments: readonly Segment[],
  texts: string[],
  pipeConnected: boolean[],
): void {
  let previousTerminator = "";
  // 管道可以跨过空段：`cmd |` 后的换行是续行，`|&` 会被拆成 `|` + `&` 两个终止符，
  // 两者之间都夹着一个空段。空段不占位，但它必须把"上一段是管道"这件事带给下一段。
  let pipeOpen = false;
  for (const segment of segments) {
    const text = segmentSource(segment);
    const connected: boolean = pipeOpen || previousTerminator === "|";
    if (text.trim().length > 0) {
      texts.push(text);
      pipeConnected.push(connected);
      pipeOpen = false;
    } else {
      pipeOpen = connected;
    }
    previousTerminator = segment.terminator;
  }
}

/** 展开一层：本层的段进 `texts`，本层 region/heredoc 体留给下一层；返回是否被迫截断。
 *  每一个兄弟都展开，不因前一个截断而短路。递归深度由 `REGION_MAX_DEPTH` 界住
 *  （这才是栈安全的来源，不是"输入不会太长"）。 */
function expandOneLevel(
  src: string,
  budget: number,
  work: { remaining: number },
  texts: string[],
  pipeConnected: boolean[],
): boolean {
  work.remaining -= src.length;
  const result = scan(src);
  pushSegmentTexts(result.segments, texts, pipeConnected);
  const sources = [...result.regions, ...result.bodies].filter((source) => source.length > 0);
  if (sources.length === 0) {
    return false;
  }
  if (budget <= 1) {
    return true;
  }
  let truncated = false;
  for (const source of sources) {
    if (work.remaining <= 0) {
      truncated = true;
      break;
    }
    const childTruncated = expandOneLevel(source, budget - 1, work, texts, pipeConnected);
    if (childTruncated) {
      truncated = true;
    }
  }
  return truncated;
}

/**
 * 把一条 shell 源切成段（带截断回报）。**DFS 前序**：本层段在前，再按顺序展开每个执行上下文区
 * 与 heredoc 体的体内段——与"先看到外层、再看到内层"的判定顺序一致，`commandDanger`
 * 靠它先报外层结论。
 */
export function splitSegments(command: string): Segments {
  const texts: string[] = [];
  const pipeConnected: boolean[] = [];
  return {
    texts,
    pipeConnected,
    truncated: expandOneLevel(
      command,
      REGION_MAX_DEPTH,
      { remaining: EXPANSION_MAX_SCANNED_CHARS },
      texts,
      pipeConnected,
    ),
  };
}

/**
 * 把一条 shell 源切成**顶层段**（源文本，引号原样保留，供调用方再切词）。
 * 边界 = `; && || | 换行 &` **加上** `(`、`)`、反引号：子 shell / 命令替换的**体内**命令
 * 必须成为独立段，否则 `echo $(rm -rf /)` 里的 rm 永远进不了任何一段的视野。
 * 双引号内的 `$( )`/反引号同样取体内（真实 shell 会执行它）。
 * 层数超过 `REGION_MAX_DEPTH` 时更深的体不在结果里——需要"是否被截断"的调用方用
 * `splitSegments`，不要靠本函数的长度推断。
 */
export function splitTopLevel(command: string): string[] {
  return splitSegments(command).texts;
}

/** 段内的一个词，两种读法同源。 */
export interface ShellToken {
  /** 本扫描器的词值：去掉引号定界符、处理支持的转义；不执行参数/通配/字段分割等 shell
   *  展开。命令头、旗标、POSIX 目标读它。 */
  value: string;
  /** 同一个词的**源形**：定界符去掉、转义不解析。
   *  Windows 字形轨道读这一形：`C:\\Windows` 的 `\\W` 在 POSIX 读法里是转义（解析成
   *  `C:Windows` 就不再是任何 Windows 形状），而宿主是 Windows 时那个串要按盘符树保护。
   *  两形一并给出、判据按轨道选形，就不必猜"哪一个是真的路径"。 */
  raw: string;
}

/**
 * 把一个**段**切成词（POSIX 引号/转义，与 `splitTopLevel` 同一套状态机）：
 * `bash -c "rm -rf /"` 的体内在 shell 眼里是**一个**词；`rm\\ -rf\\ /` 也是一个词；
 * `"--no-verify"` 的值是 `--no-verify`（引号不改变它是旗标这件事）。
 * `$( )` 不展开（词里原样留着）；顶层反引号是段边界，体内另成段（与 `splitTopLevel`
 * 一致）。heredoc 体不在这条投影里，由 `splitSegments`/`structureView` 单独展开。
 * 空词保留：`""` 是一个真实参数，与"根本没有这个参数"要分得开。
 */
export function lexTokens(src: string): ShellToken[] {
  return scan(src).segments.flatMap((segment) =>
    segment.words.map((word) => ({ value: wordValue(word), raw: wordRaw(word) })),
  );
}

/** 结构视图的递归体：heredoc 体也按结构视图展开（层数由 `REGION_MAX_DEPTH` 界住）。 */
function structureInto(
  src: string,
  budget: number,
  work: { remaining: number },
  out: string[],
): void {
  work.remaining -= src.length;
  const result = scan(src);
  out.push(...result.segments.map((segment) => segmentStructure(segment, budget)));
  if (budget <= 1) {
    return;
  }
  for (const body of result.bodies) {
    if (work.remaining <= 0) {
      return;
    }
    structureInto(body, budget - 1, work, out);
  }
}

/**
 * 结构视图：**清空引号内的字面文本**（保留引号字符本身），执行上下文区原样保留，
 * 段间分隔符放回原位（`|` 就是 pipeToShell 要看的那个结构字符）。
 * `echo "curl x | sh"` 里的 `|` 是字面文本 ⇒ 清空后不再误拦；
 * `echo "$(curl x | sh)"` 里的 `|` 在真实 shell 里执行 ⇒ 保留后照拦。
 * heredoc 体同样展开：`bash <<'EOF'` 里那个 `|` 仍会执行。
 */
export function structureView(src: string): string {
  const out: string[] = [];
  structureInto(src, REGION_MAX_DEPTH, { remaining: EXPANSION_MAX_SCANNED_CHARS }, out);
  return out.join(" ");
}

/**
 * 引号是否**未闭合**。与切词、断段同一台状态机（`scan`），所以两边不可能互相打脸。
 * 用途：段级未闭合 ⇒ shell 自己都解析不完，取出的体必是残段；体内落单引号 ⇒
 * 重接出的串与 shell 看到的词边界不等价。两种都由调用方升级为需确认。
 */
export function hasUnclosedQuote(src: string): boolean {
  return scan(src).unclosed;
}
