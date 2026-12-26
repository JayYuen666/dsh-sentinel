<p align="center">
  <img src="https://cdn.jsdelivr.net/gh/JayYuen666/dsh-sentinel@main/icon.svg" width="96" height="96" alt="dsh-sentinel logo" />
</p>

<h1 align="center">dsh-sentinel</h1>

<p align="center"><em>Guard before dispatch, gate before closing, rescue after a break, lessons into the next turn — four segments in one package.</em></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@jayyuen66/dsh-sentinel"><img alt="npm version" src="https://img.shields.io/npm/v/@jayyuen66/dsh-sentinel?style=flat-square&logo=npm&logoColor=white" /></a>
  <a href="https://www.npmjs.com/package/@jayyuen66/dsh-sentinel"><img alt="npm downloads" src="https://img.shields.io/npm/d18m/@jayyuen66/dsh-sentinel?style=flat-square" /></a>
  <a href="https://github.com/JayYuen666/dsh-sentinel/actions/workflows/ci.yml"><img alt="ci" src="https://img.shields.io/github/actions/workflow/status/JayYuen666/dsh-sentinel/ci.yml?branch=main&style=flat-square&label=ci" /></a>
  <a href="./LICENSE"><img alt="license MIT" src="https://img.shields.io/badge/license-MIT-4c1?style=flat-square" /></a>
  <a href="https://nodejs.org"><img alt="node ^24.22.3 || >=26.13.1" src="https://img.shields.io/badge/node-%5E24.22.3%20%7C%7C%20%3E%3D26.13.1-4c1?style=flat-square&logo=nodedotjs&logoColor=white" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="dsh ^0.4.0-alpha.2" src="https://img.shields.io/badge/dsh-%5E0.4.0--alpha.2-658EFF?style=flat-square" /></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="powered by dsh" src="https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white" /></a>
</p>

<p align="center">
  <img src="https://skillicons.dev/icons?i=typescript,nodejs,react,vitest,githubactions" alt="tech stack" />
</p>

<p align="center">
  <a href="https://github.com/JayYuen666"><img alt="GitHub" src="https://img.shields.io/badge/GitHub-JayYuen666-181717?style=flat-square&logo=github&logoColor=white" /></a>
  <a href="mailto:cqwkkj@gmail.com"><img alt="email" src="https://img.shields.io/badge/email-cqwkkj%40gmail.com-EA4335?style=flat-square&logo=gmail&logoColor=white" /></a>
  <a href="https://x.com/JayYuen666"><img alt="X" src="https://img.shields.io/badge/X-JayYuen666-000000?style=flat-square&logo=x&logoColor=white" /></a>
  <a href="./README.zh-CN.md"><img alt="language 简体中文" src="https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-658EFF?style=flat-square" /></a>
</p>

**A [dsh](https://github.com/deepseek-ai/deepseek-harness) plugin: four segments that close the gaps the host deliberately leaves open — destructive commands before they run, a red gate before a turn closes, a broken turn after it breaks, and the evidence from both turned into rules.**

## <img src="https://api.iconify.design/lucide/shield.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> What it does

Four segments, each one doing only what the host does not already do:

- **Guard** — decides before dispatch. Dangerous command text (recursive deletion of the whole tree, `--no-verify`, forced pushes, shell wrapped in interpreters, infra teardown, database drops), secret and credential paths, and a first-edit evidence gate: the first edit of a file needs reference evidence and layer evidence for test, e2e and docs where those layers exist. The prior-read check belongs to the host’s `fs-observation-policy`; sentinel keeps its own file-level fact gate, denying edits that lack reference or layer evidence and passing undeterminable cases. The decision is a pure function over permission facts (mode, askable, auto review, sandbox coverage) with three full-access exits, and every cell is pinned by a test.
- **Gate** — decides when a turn ends. It runs the project’s own declaration first, then falls back to nine language families plus Bazel and Makefile test entries. A red gate does not end the work quietly: the failure joins the turn’s pending checks, and an `agent.steer` message resumes the same turn and retries the batch.
- **Rescue** — decides after an interruption. Failure classification, turn resume, output continue, unfinished todos, and a rate-limit ladder that runs only after the official retry handler declines.
- **Lessons** — injects confirmed rules at the first step of each turn. Evidence becomes candidate rules, repetition promotes them, neglect decays them, and only rules a person confirmed get injected.

The four meet in one place. Everything a turn ends up owing — a failed gate, an unfinished todo list — leaves as **one** pending-check message, not one message per source, so a turn that failed twice still costs one read.

The single most important thing about this package is what it does **not** build. See the next section.

## <img src="https://api.iconify.design/lucide/circle-slash.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> What it deliberately does not provide

The host already ships three of the four mechanisms this package would otherwise have to build. Rebuilding them would mean two sources of truth for one decision, and the loser would always be the one the user is looking at.

- **The file-read gate is the host’s.** `fs-observation-policy` already refuses an edit of a file the session never read. The bundle patch enables that official row in place instead of implementing a second one. This package keeps the evidence collection, the preflight context and the statistics around it, and adds its own file-level fact gate: edits lacking reference or layer evidence are denied, undeterminable cases pass.
- **Request retry starts with the host.** `llm-retry` is a base row and already covers rate limiting. Only after it declines does Sentinel add a limited rate-limit ladder on `agent/request-finish`; the window is a constant, and it does not retry first.
- **Restart resume is the host’s.** That is `@deepseek-ai/dsh-session-auto-resume`, an optional bundle. When it is installed the overview shows its queue and forwards decisions to it. When it is absent the overview keeps the recovery-queue section and says the official service is not enabled, rather than offering a queue it cannot service.
- **The dev-server rule is gone entirely.** A dev server that outlives its timeout is `promoteOnTimeout` on the host’s shell tool, so a rule of our own would be a second opinion on a question the host already answers.

So the guard owns network, process and git — the surface the sandbox cannot see at all, because its own type comment puts network and process visibility outside its vocabulary. Nothing here is a second opinion on a file write the sandbox can already stop.

## <img src="https://api.iconify.design/lucide/package.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Install

```sh
dsh plugin --profile web add @jayyuen66/dsh-sentinel
```

Remove with `dsh plugin --profile web remove @jayyuen66/dsh-sentinel`.

### <img src="https://api.iconify.design/lucide/arrow-down-to-line.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Requirements

**Requires Node.js `^24.22.3 || >=26.13.1` (24.22.3 or newer in the 24.x line, or 26.13.1 or newer) and host `dsh` `^0.4.0-alpha.2`.** The range is read from `engines.dsh`; prereleases inside the window count (`0.4.0` satisfies; `0.5.0-alpha.1` does not). A refused host needs `dsh plugin --profile <p> allow-version <pkg>@<ver> --dsh-version <exact> --accept-risk`. The support window rolls: this package is verified against every released host version inside the window at publish time and re-verified once the window moves, so the version number in this bullet is not a standing promise.

**Key naming.** Every settings key carries its segment as a prefix — `guardEnabled`, `gateMaxInjectsPerTurn`, `rescueMaxResumes`, `lessonsEnabled` — so a name always says which of the four owns it and no two segments can collide on a shared word like `enabled`. `docs/DETAIL.md` lists every key with its default and its ceiling.

**Package shape:** direct value imports and the shared modules actually loaded (for example output retention and the patch helpers) stay externalized through peers; type-only and testkit packages are pinned in `devDependencies` instead. The official `fs-observation-policy` row enabled by `cordis.patch.yml` is supplied by the host meta package; this package does not import it and only pins it in `devDependencies`. Artifacts are minified on purpose; no TypeScript declarations ship, because the host loads `host.js`, `settings.js` and `client.js` by package name; `locale/` and `docs/` ship for the plugin page.

## <img src="https://api.iconify.design/lucide/circle-check.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Verify it took

Four checks, in increasing cost:

1. `dsh --profile web --dump-config` should end with this package’s layer, `# == @jayyuen66/dsh-sentinel`, plus the `- id: sentinel` row it inserts. That command is not read-only — it rewrites the profile’s assembly file — and the layer line goes to stdout while an unmatched patch target goes to stderr, so a zero exit code on its own proves nothing. Accept either `# == <layer>` or `# == <layer>, patched by <path>`. The `sentinel-settings` row should be listed beside it; if only one of the two appears, that row failed to apply and the runtime half is on its built-in defaults.
2. Open the settings card. Five sections should render live data, not a skeleton; the detail card under `plugins.bundle.config` draws a one-line subtitle and opens the overview in page view. Change a value, watch Save go from disabled to enabled, click it, and see the write land.
3. Trigger the behaviour: run a command the guard refuses, or close a turn with a failing check and watch the next turn open with the pending-check message. The counters on the overview section move when either happens. Each final tool result reported through `tools/result` also increments the tool-result counters; a pre-execute refusal is delivered as an error result, so it counts as failed.
4. In a model session, ask for `sentinel_status`; it should return the four segment states and counters, including `results`. Use `sentinel_preview` on a hypothetical call and confirm the state and counters stay unchanged.

## <img src="https://api.iconify.design/lucide/plug.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Enabling it in dsh

- **Bundle form:** the package declares `dsh.bundle.patch`, so the host reconciles it into the layer stack on install. There is no separate enable step.
- **Two rows plus a supplier:** the patch inserts a settings row that owns the strict schema and a runtime row that keeps no `Config` of its own, and it enables the official `fs-observation-policy` row in place. The `@jayyuen66/dsh-plugin-shared` row is inserted by fixed id and must stay enabled — disabling it and reloading the page leaves the settings card unable to activate and reports `missed the module table`.
- **Scope:** one instance lock for the process. Two copies in one profile is a configuration error, not a supported shape.
- **Defaults and failure:** deployment defaults live in the settings row’s `config:` block; a value saved on the card wins over it. If the settings row fails to apply, only the settings entry goes FAILED — the runtime half falls back to a frozen built-in base and logs a warning.

### Tools and skill exposed to the model

- `sentinel_status` returns the plugin version, whether each of the four segments is `active`, `disabled` or `yielded`, the four segment switches, and a snapshot of the counters, including the host-reported final tool result totals under `results`.
- `sentinel_preview` takes a hypothetical tool name and argument object and returns `allow`, `ask` or `deny` with a reason. It runs only the guard segment’s decision and approval rules; it does not execute the target tool and writes no counters, lessons or denied-pattern records. It is not registered when the guard segment is disabled or yielded.
- When the host provides the `skills` service, assembly also registers the runtime skill `dsh-sentinel`, covering the four segments, how to read a denial, the preview tool’s limits and `/lessons-digest`. The skill body enters context only when the model loads it on demand.

## <img src="https://api.iconify.design/lucide/sliders-horizontal.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Settings

Five sections, in order:

| Section | What lives there |
|---|---|
| Overview | Per-segment process counters, persistent rule stock, final tool result totals, the latest manual gate run, the yielded-segment list, and the official recovery queue. The four segment switches live on their own segment sections |
| Guard | The breaking switch, the judge-cost counter switch, and extra secret and credential patterns |
| Gate | The gate switch, the per-turn inject quota, the per-batch shared budget, extra pnpm scripts, the security audit switch, and the two deployment values |
| Rescue | In-turn resume delays and caps, continue delays and caps, and the unfinished-todo policy |
| Lessons | Promote and demote marks, the decay window, the injected rule statement ceiling, the rule table with per-row actions (arm, reject, demote, archive, revive, edit, delete), automatic and manual refresh, and the evidence panel |

Plus a detail card under `plugins.bundle.config`, keyed by the package name. Its card view draws only a one-line subtitle; its page view renders the Overview page. It never submits.

**Forty keys, of which five are deployment values rather than knobs:** `maxRootDepth`, `gateStdoutMaxBytes`, `digestTimeoutMs`, `decayIntervalMs` and `maxInjectedRules`. They are shown read-only on the section that owns them and never enter a form whitelist; editing the settings row’s `config:` block hot-reloads them, and out-of-range values warn and fall back to the built-in default. Everything else saves from its own section, and each section submits only its own field whitelist. Settings cards and forms use the `sentinel-settings` namespace; the data plane stays `sentinel`.

## <img src="https://api.iconify.design/lucide/radio.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Data namespace

Twelve methods under one namespace, `sentinel`: `state`, `stats`, `run`, `cancel`, `toggle`, `resume`, `reask`, `rules`, `lessonAction`, `lessonDetail`, `restore`, `restoreDecide`. `restore` is a stream: it forwards the official auto-resume view and takes a `signal` to stop. `reask` stops the running turn and asks the same thing again, deduplicated by the caller's `requestId`. Every refusal comes back as data — `{ok: false, code, status}` — rather than as an exception, so a card can render the reason without catching anything. `state` and `stats` carry `results`: the `total`, `succeeded` and `failed` counts of the final outcomes the host reports on `tools/result`. An outcome with `isError: true` increments `failed`. A call refused during pre-execute is delivered as an error result and is counted. These counters are process-local and restart at zero; the counts do not attribute a failure to a segment. `run` starts a manual gate batch for a session: it clears that session’s repair-chain quota before the batch starts, and its running, passed or failed result is recorded under `state.gate.lastManual`. `stats.lessons` reads the persisted per-status rule stock and lesson record count from the lesson store and survives restarts; the four segment counters in `state` are process-local. Gate batch failures and rescue transient failures, max-tokens continues and unfinished turns are reported to the lesson bus as lesson signals.

## <img src="https://api.iconify.design/lucide/arrow-down-to-line.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Shared version floor

The `@jayyuen66/dsh-plugin-shared` dependency is declared as `^0.3.9`. That is not decoration: the build scripts use `./tool/gates`, the client uses the card components, and the settings cards call `useInvalidFields.clear({ guard })`. A profile override that pins an older shared leaves the card unable to activate, with `N entries did not activate` and a `does not provide an export named ...` line in the console. This release imports `remoteServiceKey` from `./client`, first exported in shared `0.3.8`; shared `0.3.9` is published and the umbrella catalog carries `^0.3.9`.

## <img src="https://api.iconify.design/lucide/lock.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Data and privacy

Everything is stored under `$DSH_HOME`: `data/sentinel/lessons.db` holds the rules and their evidence, `cache/sentinel/lessons.jsonl` is the event log written beside it (used only when the database cannot be opened), and the gate retains captured output under `cache/sentinel/gate-spills` (7 days, at most 50 files). Nothing is uploaded. The security audit is off by default because turning it on runs networked checks per lockfile.

## <img src="https://api.iconify.design/lucide/triangle-alert.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Known boundaries

- **A restart is not a resume.** This package resumes a turn inside one process. A process that died needs the official auto-resume bundle; without it, the rescue page says so and nothing else happens.
- **The gate retries within the same turn.** A failed batch steers the agent via `agent.steer` and retries in the same turn; `gateMaxInjectsPerTurn` caps retries per turn under the key `gate:<sid>:<turn>`, cleared when the repair chain passes. A manual run clears that session’s quota before starting and keeps its latest result in `state.gate.lastManual`. `gateBudgetMs` is a per-batch budget and each same-turn retry takes a fresh one.
- **The guard sees command text, not intent.** A destructive action hidden behind a program that builds its own arguments at runtime is out of reach. It raises the cost of an accident; it does not make one impossible.

## <img src="https://api.iconify.design/lucide/circle-help.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> FAQ

**Can I turn off one segment and keep the other three?** Yes. Each segment has its own switch on its own section (Guard, Gate, Rescue, Lessons), and switching one off leaves the other three running exactly as before.

**Why does the settings card say a value is read-only?** That is one of the five deployment values. Edit the settings row’s `config:` block; it hot-reloads, and out-of-range values warn and fall back to the built-in default.

**Why did my rule not get injected?** Rules only inject after a person confirms them. Look at the rule table; a candidate still waiting for confirmation is not armed and can be armed from its row. The overview's “Armed at last digest” reading is a process snapshot that resets on restart, while “Rule stock” reads persisted per-status counts from the lesson store.

**Why does the Lessons page show a single candidate?** Guard denials, gate failures and rescue events first accumulate as lesson evidence; crossing the threshold creates a candidate rule, and a candidate becomes armed only after manual confirmation on the Lessons page.

**Why does the overview say a segment stepped aside?** The host currently exposes a same-named service published by another plugin of the same capability. The whole segment skips wiring and names the plugin it yielded to; `state.yielded` reflects it live. When that service is removed the segment wires itself back, and when the service returns it yields again, without a restart or entry reload.

## <img src="https://api.iconify.design/lucide/wrench.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> Development

```sh
pnpm install --ignore-scripts
pnpm run check
```

The full details — where the guard decides, what the gate adds, where rescue stops, and the complete key table — are in [docs/DETAIL.md](./docs/DETAIL.md).

## Feedback

Issues and pull requests are welcome: [github.com/JayYuen666/dsh-sentinel/issues](https://github.com/JayYuen666/dsh-sentinel/issues).

If a plugin fails to boot, include the dsh host version, the profile install shape, and the browser console line. The `missed the module table` line is especially useful: it tells us whether the shared client row was materialized.

## <img src="https://api.iconify.design/lucide/scale.svg?color=%23658EFF&height=22" height="22" width="22" align="absmiddle" alt="" /> License

MIT. Source at [github.com/JayYuen666/dsh-sentinel](https://github.com/JayYuen666/dsh-sentinel). The guard’s mechanism descends from ECC (MIT, Affaan Mustafa); [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) records what was taken and what was not.
