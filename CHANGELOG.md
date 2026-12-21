# Changelog

All notable changes to this package are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the version numbers follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The newest version is at the top.

Two deviations are deliberate. A version heading carries the version number only, never a release date: the date a version actually shipped is the npm registry's record (`npm view @jayyuen66/dsh-sentinel time`), and a date copied into this file goes stale the moment a publish is retried. And sections beyond the six standard ones (`Tests`, `Docs`, `Not changed, deliberately`) may appear where they say something the standard six cannot.

## 0.1.1

### Added

- **Model-facing read-only tools.** `sentinel_status` reports the plugin version, each segment's `active` / `disabled` / `yielded` state, the segment switches and counters. `sentinel_preview` evaluates a hypothetical tool call through the guard and approval rules without executing it or writing counters, lessons or denied-pattern records.
- **Runtime skill `dsh-sentinel`.** Registered when the host exposes the `skills` service; covers the four segments, denial handling, the preview tool's limits and `/lessons-digest`.
- **Final tool-result counters.** `sentinel_status`, `state`, `stats` and the overview page expose `results.total`, `results.succeeded` and `results.failed`, accumulated from the final outcomes the host reports on `tools/result`. An outcome with `isError: true` counts as failed; a refused pre-execute call is delivered as an error result and is counted. The counts stay process-local and do not attribute a failure to a segment.

### Tests

- Host assembly tests cover tool registration, preview leaving runtime state unchanged, status-only registration when the guard yields, skill registration, tool disposal and result counting while all four segments yield. Unit tests cover status shape, preview input validation, skill metadata, final result counting and the `state` / `stats` projections.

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
