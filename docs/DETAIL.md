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

![Twelve namespace methods, refusal codes, per-segment yielding at assembly and privacy](images/namespace-flow.svg)

`state` and `stats` carry `results`: the `total`, `succeeded` and `failed` counts of the final outcomes the host reports on `tools/result`. An outcome with `isError: true` increments `failed`; a call refused during pre-execute is delivered as an error result and is counted. The counters are process-local and restart at zero. They do not attribute a failure to a segment or to a source.

## Coexisting and retiring the four old plugins

![Per-segment yielding at assembly, re-assembly to resume, installing before removing, and the four deprecate commands](images/retire-flow.svg)

Issues and PRs: https://github.com/JayYuen666/dsh-sentinel/issues
