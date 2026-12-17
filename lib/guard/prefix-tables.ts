// lib/guard/prefix-tables.ts —— 运行前缀（提权/包装命令）的**纯数据表**。

/** 运行前缀词：提权/包装命令，不改变命令实部（prefix 不能成为拦截逃逸口）。
 *  漏一个词就是一个逃逸口（`sudo rm -rf /`、`doas rm -rf /` 曾因此放行）。
 *  `xargs`/`parallel` 也在这张表上：`xargs -I{} git commit --no-verify` 里 git 是**被 xargs
 *  执行的那条命令**，全部词表规则对它同样成立——拆分前的实现只把它们放进"下载即执行"的正则，
 *  各规则的前缀剥离看不到，是一个现成的逃逸口。 */
export const RUN_PREFIX_WORDS = new Set([
  "sudo",
  "nohup",
  "command",
  "exec",
  "env",
  "time",
  "setsid",
  "pkexec",
  "doas",
  "noglob",
  "watch",
  "nice",
  "stdbuf",
  "timeout",
  "taskset",
  "chrt",
  "xargs",
  "parallel",
  "su",
  "runuser",
  "ssh",
  "busybox",
  "chroot",
  "unshare",
  "nsenter",
  "ionice",
  "flock",
  "strace",
  "ltrace",
  "gdb",
  "script",
  "systemd-run",
  "firejail",
  "bwrap",
  "proot",
  "torsocks",
  "proxychains",
  "proxychains4",
]);

/** `xargs` 的**必带值**旗标。`-e` / `-i` / `-l` 是可选参数（getopt 串 `e::` / `i::` / `l::`），
 *  只有贴写形（`-i{}`、`-l5`）才带值；单写时下一词就是**命令词**，登记成必带值会把它吞掉。
 *  本表是 find-xargs 的 xargs 命令词定位与前缀剥离共用的唯一一份。 */
const XARGS_VALUE_FLAG_LIST: readonly string[] = [
  "-a",
  "--arg-file",
  "-d",
  "--delimiter",
  "-E",
  "--eof",
  "-I",
  "--replace",
  "-J",
  "-L",
  "--max-lines",
  "-n",
  "--max-args",
  "-P",
  "--max-procs",
  "-s",
  "--max-chars",
  "-S",
];

/** 同一份 xargs 取值旗标的集合形，供按词查表的消费者使用。 */
export const XARGS_VALUE_FLAGS: ReadonlySet<string> = new Set(XARGS_VALUE_FLAG_LIST);

/** 吃旗标的包装词 → 其**带独立取值**的旗标（跳名不跳值会让取值挡在命令实部前 →
 *  头匹配失败，`nice -n 10 npm run dev` 即此）。分表而非共用一份：`sudo -n`（非交互，
 *  无值）与 `nice -n 10`（有值）字形相同语义相反，共用会把 `sudo -n rm -rf /` 的 rm
 *  当成取值吃掉，反手造出新的逃逸口。
 *  sudo 那一行按本机 /usr/bin/sudo 实测补全：`sudo -p xrm rm -rf /` 与 `sudo -C 3 rm -rf /`
 *  都真的把下一词当取值并继续执行 `rm`（实测走到密码提示 ⇒ 命令词已就位）；漏登这两形就等于放行。
 *  表**不声称完备**（`-h` 这类"报错退出"的旗标列进来反而会把命令词吃掉）：漏一个时由
 *  `headStarts` 的多点位扫描补上，不是这张表。 */
export const PREFIX_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  env: ["-u", "--unset", "--unset-var"],
  su: [
    "-c",
    "--command",
    "-s",
    "--shell",
    "-g",
    "--group",
    "-G",
    "--supp-group",
    "-w",
    "--whitelist-environment",
  ],
  runuser: [
    "-c",
    "--command",
    "-s",
    "--shell",
    "-g",
    "--group",
    "-G",
    "--supp-group",
    "-u",
    "--user",
  ],
  ssh: [
    "-p",
    "-i",
    "-o",
    "-l",
    "-F",
    "-J",
    "-L",
    "-R",
    "-D",
    "-W",
    "-b",
    "-c",
    "-e",
    "-m",
    "-O",
    "-Q",
    "-S",
    "-w",
  ],
  ionice: ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"],
  flock: ["-w", "--timeout", "-E", "--conflict-exit-code", "-c", "--command"],
  chroot: ["--userspec", "--groups"],
  nsenter: ["-t", "--target", "-S", "--setuid", "-G", "--setgid", "-w", "--wd"],
  "systemd-run": [
    "-u",
    "--unit",
    "-p",
    "--property",
    "-E",
    "--setenv",
    "--uid",
    "--gid",
    "--working-directory",
  ],
  script: [
    "-c",
    "--command",
    "-O",
    "--output-limit",
    "-I",
    "--log-in",
    "-B",
    "--log-io",
    "-T",
    "--log-timing",
  ],
  nice: ["-n", "--adjustment"],
  stdbuf: ["-i", "-o", "-e"],
  sudo: [
    "-u",
    "-g",
    "-p",
    "-r",
    "-c",
    "-C",
    "-D",
    "-T",
    "-a",
    "--user",
    "--group",
    "--prompt",
    "--role",
    "--login-class",
    "--close-from",
    "--chdir",
    "--timeout",
    "--auth-type",
  ],
  taskset: ["-c", "--cpu-list"],
  timeout: ["-k", "-s", "--kill-after", "--signal"],
  watch: ["-n", "--interval", "-q", "--equexit", "-s", "--signal"],
  xargs: XARGS_VALUE_FLAG_LIST,
  parallel: ["-a", "-j", "-n", "-s", "--jobs", "--arg-file", "--max-args", "--sshlogin"],
};

/** 旗标之外还吃一个**位置**取值的包装词（`nice 10 …` / `timeout 5 …` / `taskset 0-3 …`）。
 *  chrt 不在此表：它的策略旗标是布尔且可连用、命令前必有一个优先级词，走 runPrefixEnd
 *  里的专用分支。 */
export const PREFIX_POSITIONAL_VALUE = new Set([
  "nice",
  "timeout",
  "taskset",
  "su",
  "runuser",
  "ssh",
  "chroot",
  "flock",
]);

/** 时长词：`5` / `10s` / `5m` / `1h` / `2d`，以及 GNU timeout 承认的**小数与 MM:SS**
 *  形态（`timeout --signal TERM 1.5 npm run dev` 实测漏拦——只认整数就把 `1.5` 留成了命令头）。
 *  这一形只在"已经吃过旗标取值"时用于认位置取值，纯整数走 isPositionalValue 的另一支。 */
export const DURATION_WORD_RE = /^(?:\d+(?:\.\d+)?[smhd]?|\d+:[0-5]?\d(?:\.\d+)?)$/u;

/** 前导环境赋值（VAR=x），同样不改变命令实部。 */
export const ENV_ASSIGN_RE = /^[A-Za-z_]\w*=/u;
