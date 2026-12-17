// lib/guard/secret-glob.ts —— 密钥面 glob 的词干与 dotfile-only 判据。

/** 含这些字面片段、且带 glob 元字符的目标有命中凭据面的可能。
 *  只做「词干命中」筛选，具体能否展开到凭据路径仍由判定层的 glob 探针确认；
 *  `.gitignore*` 这类 `\.git` 后接普通字母的写法不会命中，避免把普通 dotfile 通配误拦。
 *  词干必须覆盖探针清单里的密钥扩展名族（pem/key/p12/pfx/keystore/jks 与 .envrc），否则
 *  `*.pem` 这类 glob 在这道筛选就被丢掉，判定层根本没有机会跑探针。 */
export const SECRET_GLOB_STEM_RE =
  /(?:\.envrc|\.env|\.git|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.npmrc|\.pypirc|\.netrc|\.pgpass|\.git-credentials|\.(?:pem|key|p12|pfx|keystore|jks)|id_rsa|id_ed25519|id_ecdsa|credentials|service-account|token\.json|secrets?)(?=$|[^A-Z0-9])/iu;

/** 点之后只由通配元字符组成的那一段。 */
const DOTFILE_WILDCARD_RE = /^(?:\*|\?|\[[^\]]*\])+$/u;

/** `.*` / `.??*` 这类只由点与 glob 元字符组成的模式：它没有词干，但会匹配 `.env`/`.git`。 */
export function isDotfileOnlyGlob(form: string): boolean {
  const base = form.slice(Math.max(form.lastIndexOf("/"), form.lastIndexOf("\\")) + 1);
  if (!base.startsWith(".")) {
    return false;
  }
  const rest = base.slice(1);
  if (rest.length === 0) {
    return false;
  }
  return DOTFILE_WILDCARD_RE.test(rest);
}

/** glob 能否落到凭据面：用一组代表路径反查，而不是枚举目录内容（纯函数、无 fs 访问）。
 *  `~` 与家目录形态都试，覆盖 `~/.ssh/*` 与家目录下的绝对 `.env*`。 */
export const SECRET_GLOB_PROBES: readonly string[] = [
  ".env",
  ".env.local",
  ".env.production",
  ".git",
  ".git/config",
  ".ssh",
  ".ssh/id_rsa",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".pgpass",
  ".git-credentials",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials.json",
  "service-account.json",
  "token.json",
  "secrets.yaml",
  "secrets.yml",
  "secrets.json",
  "server.pem",
  "server.key",
  "server.p12",
  "server.pfx",
  "server.keystore",
  "server.jks",
];
