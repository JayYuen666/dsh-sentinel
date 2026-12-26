# dsh-sentinel in detail

![Sentinel’s four segments and the official baseline each one hands over to](images/capability-map.svg)

The diagrams below are the detail. Each one ships with the package and renders locally; the only prose kept is what must be copied as text.

## Settings sections

![Five settings sections ordered 33..37, plus the detail card](images/settings-pages.svg)

## Where the guard decides

![Four steps from one tool call to one verdict, the permission matrix, and the evidence gate](images/guard-flow.svg)

## What the gate adds to a host with no gate engine

![Declared checks, nine language families plus Bazel and Makefile test entries, three outcomes per check, same-turn steer retry and eight places where a gate lies](images/gate-flow.svg)

## Where rescue stops

![Rescue delay tables, request-retry order and the optional host resume service](images/rescue-flow.svg)

## What the lessons store keeps

![The lesson lifecycle, what moves a rule and what the store holds](images/lessons-flow.svg)

## The forty settings keys

![All forty settings keys with defaults, segment and deployment mark](images/keys-flow.svg)

## The data namespace

![Twelve namespace methods, refusal codes, per-segment yielding with live re-wiring and privacy](images/namespace-flow.svg)

`state` and `stats` carry `results`: the `total`, `succeeded` and `failed` counts of the final outcomes the host reports on `tools/result`. An outcome with `isError: true` increments `failed`; a call refused during pre-execute is delivered as an error result and is counted. The counters are process-local and restart at zero. They do not attribute a failure to a segment or to a source.

`run` starts a manual gate batch for a session. It clears that session’s repair-chain quota before the batch starts, and records the running, passed or failed result, with the first failed command when present, under `state.gate.lastManual`; the overview shows the latest result.

`stats.lessons` returns the persisted per-status rule stock and lesson record count from the lesson store, and the overview renders that stock separately from the process-local counters. Each row on the Lessons page calls `lessonAction` for arm, reject, demote, archive, revive, edit or delete, reloads the stock after success and refreshes periodically. Gate failures and rescue transient failures, max-tokens continues and unfinished turns are reported to the lesson bus as `gate-failure`, `transient-failure`, `max-tokens` and `unfinished-turn` lesson signals.

## Coexisting and retiring the four old plugins

![Per-segment yielding that follows host services live, installing before removing, and the four deprecate commands](images/retire-flow.svg)

Issues and PRs: https://github.com/JayYuen666/dsh-sentinel/issues
