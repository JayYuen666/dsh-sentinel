# Changelog

All notable changes to this package are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version numbers follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The newest version is at the top.

Two deviations are deliberate. A version heading carries the version number only, never a release date: the date a version actually shipped is the npm registry's record (`npm view @jayyuen66/dsh-sentinel time`), and a date copied into this file goes stale the moment a publish is retried. And sections beyond the six standard ones (`Tests`, `Docs`, `Not changed, deliberately`) may appear where they say something the standard six cannot.

## 0.1.3

### Changed

- **Host support moves to `dsh ^0.4.0-alpha.2`.** `engines.dsh`, host peers and exact `devDependencies` follow the new host line; `@deepseek-ai/cordis` moves to `4.2.2-alpha.4`, `@deepseek-ai/cordis-plugin-timer` to `1.3.2-alpha.4` and `@deepseek-ai/schemastery` to `3.20.2-alpha.4`.
- **Timer service follows the Cordis `std:timer` key.** The plugin injects `std:timer`, reads `ctx.std.timer.timeout`, wires the lesson decay timer through `get("std:timer")`, and forwards `std` to segment hosts instead of reading `ctx.timer`; tests and the runtime injection list follow the same key.
- **The shared floor moves to `^0.3.9`.** The manifest catalog range, both READMEs, lockfile and gate baseline digest are updated for `@jayyuen66/dsh-plugin-shared@0.3.9`.

## 0.1.2

### Added

- **Lessons page manual rule actions.** Each rule row exposes the actions allowed by its status (arm, reject, demote, archive, revive, edit and two-step delete), submits them through `lessonAction`, shows host refusal codes or transport failures, reloads the stock after success, and refreshes manually or on a timer.
- **Overview persistent rule stock.** The overview reads `stats.lessons` alongside process counters and renders persisted armed, candidate, demoted, rejected and archived counts plus the lesson record count, so a restart no longer makes stored rules look empty.
- **Gate and rescue lesson signals.** Gate batch failures, rescue transient failures, max-tokens continues and unfinished turns report lesson signals through the shared reporter, and the lessons page reflects them after the store digest.
- **Client sections follow `remoteAccess` endpoint admission.** The overview, gate, lessons and plugin detail card register only while their endpoints are allowed; the shared reader and reconnect resume path are gated by `sentinel/state` and `sentinel/resume`. Guard and rescue settings remain available because they only use the settings form.
- **Rescue injection applies to root sessions only.** Error, idle and turn-stopping rescue paths skip subagent sessions (`delegationDepth > 0` or `origin: "subagent"`).
- **Manual gate runs report their latest outcome.** `sentinel.run` clears the session’s repair-chain quota before starting a manual batch and records the running, passed or failed result, including the first failed command or not-run problem, under `gate.lastManual`; the overview renders the latest result.

### Changed

- **The retry ladder yields to the official retry handler first.** `agent/request-finish` asks downstream before taking over, uses `isRequestRetryWorthy` only after the official handler declines, and aborts pending waits on plugin unload while distinguishing plugin disposal from turn cancellation.
- **Host contracts are aligned for tools, messages and skills.** `sentinel_status` and `sentinel_preview` declare `host: "independent"`; ask decisions carry only `reason` and `displayReason`; lesson digest requests use `createUserMessage` with the `sentinel-lessons-digest` purpose; the runtime skill is typed against `SkillRegistration`.
- **Confirmation and guard share one effective disposition.** Nested shell commands routed through MCP use the same sandbox-aware disposition as the guard; read-only `str_replace_editor view` calls are not sent to the write gate; MCP `move_file` / `copy_file` targets are read from `source` and `destination` for write targets, evidence and turn-end gates.
- **Danger rules cover Windows casing and launcher forms.** Infrastructure command names and migration binaries compare case-insensitively where the executable name is, migration launcher parsing accepts package-manager, `uv` and Python flag forms, and execution-context scanning filters non-execution words before slicing.
- **Readings follow real host shapes and runtime behavior.** `fs/observed` reads the session id from `agent.session.id`; unfinished counts read official `TodoItem.content`; a bare `tox.ini` without `[pytest]` no longer triggers `pytest -q`; locale preference cache resets when the setting row disappears or cannot be read; check flush failures are logged instead of silently swallowed; postflight computes inspection requests only for inspect calls and matches commands case-insensitively.
- **Yielded segments follow host services live.** Each segment decides whether to step aside from the same-named service exposed by another plugin; when the service is removed the segment tears down and re-wires, and when the service returns it yields again. Repeated service changes are reconciled serially, and segment-owned subscriptions, effects, injections and fibers are released before re-wiring.
- **Guard decisions compute shared facts once per tool call.** A per-call memo passes the same policy facts, effective disposition and command hit through the confirmation, preview and guard paths while keying sandbox-aware disposition by working directory and sandbox coverage.
- **Lesson digest reads session events incrementally.** Digest scans continue from the last sequence number, cache cursors for a bounded set of sessions, reset on session disposal and locale changes, and re-register the digest command when locale settings update.
- **Gate dependency preflight resolves registry context once per batch.** An explicit registry setting bypasses `.npmrc`; batch checks share one resolved registry context instead of re-reading it per package.

### Fixed

- **Overview lesson readings no longer masquerade as persistent stock.** The process snapshots are labelled as the last digest's armed and injected counts, while persisted rule stock comes from `stats.lessons`.
- **Guard dispatch stays wired when host services live on a Cordis prototype.** Segment hosts preserve the services exposed by the host context instead of copying only its own enumerable keys, so the guard hook attaches to the real `tools` service and dangerous calls are refused in a live profile.
- **`sentinel_status` reports the manual gate outcome under the declared output schema.** The status view and schema both include `gate.lastManual`, so the real host accepts the tool result once a manual gate run has completed.
- **Malformed glob patterns and read-only editor views no longer fail closed incorrectly.** Invalid generated regexes fall back to literal matching instead of throwing, and `str_replace_editor view` skips the write gate.
- **MCP multi-target file tools enter gate and evidence collection.** `move_file` / `copy_file` / `delete_file` paths from `source`, `destination` and `path` are collected for turn-end gates and evidence paths.
- **Windows command casing bypasses are closed** for Terraform, Tofu, Docker, Kubectl, Git and migration binaries.
- **Command and check edge cases are closed.** `docker compose down -v` is detected regardless of argument order; rescue-disabled paths return before subscribing and log `plugin-disabled`; gate and unfinished checks are flushed by their own kind; manual batches record the first failed or not-run check for display.
- **Cached host faces stop serving stale answers.** Tool presence is read without a stale cache, zvec index hits are kept in a bounded TTL cache cleared when the cache resets, and locale preference fallback expires after a refresh window.

### Tests

- Added regressions for client endpoint gating and reconnect resume, MCP nested-shell approval, MCP move/copy/delete targets, read-only view handling, malformed globs, migration launcher/casing variants, official todo content, bare `tox.ini`, subagent rescue filtering, locale cache reset, postflight request avoidance and check flush failures, plus prototype-host guard wiring and `sentinel_status` manual gate reporting. Updated retry, host-face and client rig coverage.

## 0.1.1

### Added

- **Model-facing read-only tools.** `sentinel_status` reports the plugin version, each segment's `active` / `disabled` / `yielded` state, the segment switches and counters. `sentinel_preview` evaluates a hypothetical tool call through the guard and approval rules without executing it or writing counters, lessons or denied-pattern records.
- **Runtime skill `dsh-sentinel`.** Registered when the host exposes the `skills` service; covers the four segments, denial handling, the preview tool's limits and `/lessons-digest`.
- **Final tool-result counters.** `sentinel_status`, `state`, `stats` and the overview page expose `results.total`, `results.succeeded` and `results.failed`, accumulated from the final outcomes the host reports on `tools/result`. An outcome with `isError: true` counts as failed; a refused pre-execute call is delivered as an error result and is counted. The counts stay process-local and do not attribute a failure to a segment.

### Changed

- **Host support moves to `dsh ^0.4.0-alpha.1`.** The manifest ranges and Cordis peer line follow the new host generation. The retry ladder now listens on `agent/request-finish` and preserves `beforeResend`; reask uses `wake()` when available; sandbox resolution carries the parent execution token; tool discovery uses `getRegistration` with the current Agent scope; and the client's Typert lookup uses the `remote:<namespace>` Cordis key, now built with shared `remoteServiceKey(namespace)` and pinned in tests as the literal `remote:sentinel`. This export lands in shared `0.3.8`; shared `0.3.8` is published and the umbrella catalog carries `^0.3.8`.
- **Published peers match the runtime graph.** `dsh-agent-loop`, `dsh-sandbox`, `dsh-session-projection`, and `dsh-settings` are type-only, test, or testkit-chain dependencies and remain pinned in `devDependencies` rather than `peerDependencies`. `dsh-fs-observation-policy` is supplied by the host meta package for the row `cordis.patch.yml` enables, so it is pinned in `devDependencies` rather than declared as a peer; `dsh-fs-patch` and `dsh-output-retention` remain through the shared tool-event and text modules that the built host actually loads.
- **Remote working directories skip local gate execution.** Automatic turn-end gates and manual gate runs report the remote host and skip execution instead of evaluating local paths.
- **The armed-rule digest avoids unnecessary session reads.** Turns with no armed rules skip the event read, an unreadable event stream warns and skips automatic injection (the manual `/lessons-digest` reports an explicit error), displayed dates use the host local timezone, and the injected count reports shown versus armed rules.
- **Dependency and CI toolchain updates.** `fast-check` 5.0.0→5.0.1; root catalog toolchain and overrides move to the latest registry releases; pnpm moves to 12.30.1, the CI Node matrix covers 24.22.3 and 26.15.1, and `engines.node` aligns with the host support range `^24.22.3 || >=26.13.1` (24.22.3+ in the 24.x line, or 26.13.1+); workflow `codeql-action` pins move to v4.39.7.

### Fixed

- **设置条目卸载竞态不再触发回落告警。** 条目卸载时宿主仍广播 `settings/document-updated`，衰减定时器的监听会在取值接口撤册后读取快照，打出误导性的「回落内置默认底座」告警；监听改为先探取值接口是否在线（`settingsReaderAvailable`），不在线时跳过，闸门判定与设置读取路径不变；宿主本身没有 `get`（残缺宿主或自定义 facade）时走同一短路，不在设置更新事件里读衰减间隔。

### Tests

- Host-upgrade tests cover `agent/request-finish` retry decisions and `beforeResend`, `wake()` reask and rollback, parent-aware sandbox scopes, Agent-scoped `getRegistration` and fallback registry calls, remote-host gate skipping, and lesson digest read failures and rule limits.
- Host assembly tests cover tool registration, preview leaving runtime state unchanged, status-only registration when the guard yields, skill registration, tool disposal and result counting while all four segments yield. Unit tests cover status shape, preview input validation, skill metadata, final result counting and the `state` / `stats` projections.

### Docs

- Both READMEs document the new host support window and the `agent/request-finish` retry hook.

## 0.1.0

The first version: four segments — guard, gate, rescue, lessons — behind one settings surface and one data namespace.

The host already covers three mechanisms this family of plugins used to build for itself: a file-read gate, request retry, and cross-process restart resume. Building them again would mean two sources of truth for one decision, so this package detects whether the official mechanism is present and reports it rather than competing with it. What is left is the surface the host does not cover at all.

### Added

- **Guard, before dispatch.** Dangerous command text (whole-tree recursive deletion, `--no-verify`, forced pushes, shell wrapped in interpreters, infrastructure teardown, database drops), secret and credential paths, and a first-edit evidence gate that asks for a prior read plus a reference search. One pure decision function over four permission-preset columns, with every cell pinned by a test.
- **Gate, at turn end.** The project's own declaration is tried first (a `check` script, a named safe script, a `check` target in a `Makefile` or `Rakefile`), then one of nine language families. A red gate does not close the turn quietly: the failure goes into this turn's pending checks and the turn closes asking for a fix.
- **Rescue, after an interruption.** Failure classification, turn resume, output continue, unfinished todos, and a rate-limit ladder that runs only after the official retry handler declines to act.
- **Lessons, into the next turn.** Evidence becomes candidate rules, repetition promotes them, neglect decays them, and only rules a person confirmed are injected. `/lessons-digest` distils this session's negative feedback on demand.
- **One pending-check channel.** A failed gate and an unclosed todo list from the same turn leave as one message instead of one message per source, and the next turn opens with it.
- **One settings surface.** Five `settings.section` entries — overview, guard, gate, rescue, lessons — plus a compact detail card under `plugins.bundle.config`. Each section saves only its own field whitelist through the `sentinel` namespace.
- **One data namespace.** `sentinel` over Typert Remote: `state`, `stats`, `run`, `cancel`, `toggle`, `resume`, `reask`, `rules`, `lessonAction`, `lessonDetail`, `restore`, `restoreDecide`. Every refusal is data (`{ok, code, status}`), never a thrown exception; `restore` is the one stream and takes a `signal`, and `reask` deduplicates on the caller’s `requestId`.
- **A lesson store under `$DSH_HOME`.** One database file for rules and evidence at `data/sentinel/lessons.db`, one JSONL event log written line by line at `cache/sentinel/lessons.jsonl`.

### Changed

- **The file-read gate is the host's.** `fs-observation-policy` already refuses an edit of a file the session never read. The bundle patch enables that official row in place; this package keeps the evidence collection, the preflight context and the statistics around it and does not add a second refusal.
- **Request retry is the host's.** `llm-retry` is a base row and already covers rate limiting. The rescue page reports which layer retried. Rescue still only acts after the official handler declines, so the ladder is never the first responder.
- **Restart resume is the host's.** `@deepseek-ai/dsh-session-auto-resume` is an optional bundle. When it is present the rescue page shows its queue and forwards `decide` to it; when it is absent the page hides that block and states that the official service is not enabled.
- **There is no dev-server rule.** A dev server that outlives its timeout is `promoteOnTimeout` on the host's shell tool, so this package keeps neither a rule nor the two extension points that would only serve one (`extraDevServerWords`, `extraDevRunArgs`).
- **Keys carry a segment prefix.** `guard*` / `gate*` / `rescue*` / `lessons*` — the prefix is what lets four segments each have an `enabled` without colliding. Thirty-five of the forty carry one; the other five are deployment values shared across segments and are left unprefixed on purpose. The full list is in `docs/DETAIL.md` and `docs/DETAIL.zh.md`.
- **Five keys are deployment values.** `maxRootDepth`, `gateStdoutMaxBytes`, `digestTimeoutMs`, `decayIntervalMs` and `maxInjectedRules` are hot-reloadable row config, shown read-only, and never enter a form whitelist. Because the host projects only volatile knobs into the settings form snapshot, the data-plane `state.deployment` carries the runtime values the cards display. Only form knobs are volatile.
- **The runtime half carries no `Config`.** A settings row holds the strict schema; the runtime row has none. When the settings entry fails to apply, the runtime falls back to a frozen built-in base and warns rather than starting on half a configuration.
- **Coexisting plugins win their segment.** If a same-capability plugin already publishes one of the four service keys, that segment yields and says so in `state.yielded`; the other three keep working.
- **One package, one surface.** Four segments in one install, one settings card, one namespace, one instance lock.

### Fixed

- **A refused host now says how to get in.** The window note names the exact `allow-version` command, so a host outside `^0.2.3-alpha.4` is a readable refusal rather than a silent absence from the layer stack.

### Tests

- The four-preset decision matrix is pinned cell by cell against independently written expectations, not derived from the implementation.
- The settings schema and the `cordis.patch.yml` row id must match verbatim; a rename in one place is caught by a test that reads both.
- The five section whitelists plus the five deployment keys must add up to exactly the forty keys in the schema, written out independently in the test.

### Not changed, deliberately

- **Profiles are not edited.** A profile that wants the host to own rate limiting outright can exclude the rate-limit codes from the official policy — that is the user's decision, and this package does not write into a profile's patch file on its own.

### Docs

- `README.md` and `README.zh-CN.md` state up front what this package deliberately does not build, because that is the single most likely source of a wrong expectation.
- `docs/DETAIL.md` and `docs/DETAIL.zh.md` carry the full key table, the namespace table, the coexistence rules and the deprecation commands.
- `THIRD_PARTY_NOTICES.md` records where each mechanism came from, including the one part that descends from ECC (MIT, Affaan Mustafa).
