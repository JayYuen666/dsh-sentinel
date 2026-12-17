# Security Policy / 安全策略

## Supported versions / 受支持的版本

Only the latest published version on npm receives security fixes; the host support window (`engines.dsh`) rolls with it. / 只有 npm 上的最新发布版会收到安全修复；`engines.dsh` 声明的宿主支持窗口随它滚动。

## Reporting a vulnerability / 报告漏洞

Please report security issues privately through GitHub's private vulnerability reporting for this repository (<https://github.com/JayYuen666/dsh-sentinel/security/advisories/new>) — do **not** open a public issue with exploit details. / 安全问题请通过本仓库的 GitHub 私密漏洞上报提交（勿带利用细节开公开 issue）。

We aim to acknowledge receipt within 7 days and coordinate disclosure within 90 days of the report. / 我们会在 7 天内确认收到，并在 90 天内协调披露。

Include: the dsh host version, the permission preset in effect, which sentinel section was involved (guard / gate / rescue / lessons), and a minimal reproduction. / 请附上：dsh 宿主版本、生效的权限预设、涉及哪个哨段（guard / gate / rescue / lessons），以及最小复现。

## Scope / 范围

- The intercept decision surface: the preset × rule matrix in `lib/guard/mode-policy.ts` and the facts it derives in `lib/guard/policy-facts.ts` (sandbox mode / ability to ask / auto-review). The matrix is pinned by independent expected values in `test/guard/mode-policy.test.ts` — a mismatch between preset and behavior is a defect.
- Audit behavior: the guard must not call `approval.request()` to decide whether it can ask; unexpected audit event pairs are in scope.
- Rule bypasses: a tool call that a preset's matrix says to deny but executes anyway.
- Gate lock-in: a turn that the gate reported as failing but which closed anyway.

## What is out of scope / 不在范围内

- Deployments running under the host's `danger-full-access` preset: the host itself binds that preset to `approval: never` — a preset the user (or deployment) selected is the deployment's statement.
- Host-side sandbox semantics: the official sandbox covers file effects only; network and process visibility are outside its vocabulary by design (the plugin documents which rules are therefore not covered by any preset).
- Features owned by the host and deliberately not reimplemented here: read gating (`fs-observation-policy`), request retry (`llm-retry`), and cross-process resume (`session-auto-resume`). Report defects in those to the host.

## Hardening notes / 加固说明

Denials under `approval: never` are decided by policy, not by a human click: an `approval/asked` and its `approval/decided` milliseconds apart with a constant `rejected` outcome is the replayable signature. / `approval: never` 下的拒绝来自策略而不是人点：`approval/asked` 与 `approval/decided` 毫秒级相邻且 outcome 恒为 `rejected`，是可复跑的判据。
