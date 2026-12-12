# Copperline router for Pi

A Pi plugin that decides, call by call and sub-task by sub-task, whether the next piece of work runs on a strong model (A, Gemini 3.5 Flash-Lite) or a cheap one (B, Nemotron 3.5 Lightning). It prices every switch against the warm cache before it happens, and it logs every decision. An engineer can read it with `/route` and switch it off with `/route off`.

Built for TRP2 Week 1, "The Routed Harness". The rules are in [POLICY.md](POLICY.md), the design is in [DESIGN.md](DESIGN.md), and a one-page overview (errors, costs, logs, keys) is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Versions
- Pi: `@earendil-works/pi-coding-agent` **1.8.0**
- Harbor: **0.28.0**, agent adapter `harbor_adapter.copperline_pi:CopperlinePi`, a subclass of Harbor's built-in Pi adapter (`harbor.agents.installed.pi.Pi`)
- Node 22 (for the tests)

## Install (inside a container, never where your own credentials live)
```bash
scripts/install.sh            # installs Pi 1.8.0 globally and this plugin with `pi install`
cp .env.example .env          # add your keys; .env is git-ignored
pi --model copperline/auto    # interactive; try /route, /route off, /route on
```

## Run a configuration through Harbor on a list of task ids
```bash
scripts/run-harbor.sh Best                       # all 5 held-out tasks in HELDOUT.md, one at a time
scripts/run-harbor.sh A HELDOUT.md copier-org__copier-2646   # just one task
```
The script reads the task ids from the hub links in `HELDOUT.md` (left exactly as shared) and runs `harbor run -t swe-rebench/<id>` for each, with its own job folder `runs/<config>/<id>/`.
- **A** runs Pi pinned to Gemini 3.5 Flash-Lite (Google AI Studio).
- **B** runs Pi pinned to Nemotron 3.5 Lightning: NVIDIA's free API first, then OpenRouter's free listing, then OpenRouter's **paid** listing as a last resort (real money, recorded as `actual_cost_usd`).
- **Best** runs the router with the engine in `ENGINE`. Our best engine is `rules`, the default.
- A and B load the plugin in pinned mode (`COPPERLINE_PIN`), so all three configurations use the same key rotation and the same usage records. The plugin never switches models in A or B.
- No turn cap: Harbor's `max_turns` is not set.
- Traces land in `runs/<config>/…/agent/copperline/*.jsonl`. Each one opens with a `start` event (policy, engine, keys by slot) and an `autoselect` event, which show the plugin was loaded in that Harbor run.
- **Effort in A and B:** all counted A and B runs used the plugin's effort rule (medium, or high while a trouble signal lasts), so A did not run at Pi's untouched default effort. After the runs, the code was changed so that a pinned run passes Pi's own thinking level through (its default is `medium`), and only Best applies the effort rule. The runs were not repeated, because the Gemini quota was spent (KNOWN_GAPS.md).
- Attempts broken by a plugin bug or by Harbor setup are kept outside the counted folders, under `runs/broken/<config>/`. Last night's policy 1.4.0 Best runs, replaced by reruns on the fixed plugin, are under `runs/superseded/Best/`. They are listed in FAILURES.md.

## Environment variables
| Variable | Meaning |
|---|---|
| `GEMINI_API_KEYS`, `NVIDIA_API_KEYS`, `OPENROUTER_API_KEYS` | Comma-separated keys. Never commit them. Google counts quota per project, so extra Gemini keys help only if they come from different projects. |
| `COPPERLINE_ENGINE` | `rules` (default) or `logistic` |
| `COPPERLINE_ROUTING=off` | Pins every call to A |
| `COPPERLINE_PIN=A` or `COPPERLINE_PIN=B` | Pinned configurations, with the same logging |
| `COPPERLINE_AUTOSELECT=1` | Switches a session started on a physical model over to the router (used by Harbor) |
| `COPPERLINE_POLICY`, `COPPERLINE_TRACE_DIR` | Override the policy file and the trace folder |

## After the runs: results, traces, predictions
```bash
scripts/check-no-keys.sh runs traces                                                  # run before committing runs/ or traces/; checks your actual key values from .env and the environment, plus key patterns
node --experimental-strip-types scripts/build-results.ts runs HELDOUT.md RESULTS.md   # every figure in RESULTS.md
node --experimental-strip-types scripts/export-traces.ts runs HELDOUT.md traces       # traces/<config>/<id>/: one record per decision, with reported usage and task outcome
node --experimental-strip-types scripts/brier.ts PREDICTIONS.md FAILURES.md            # Brier score
```
`build-results.ts` reads only the folders of the ids in HELDOUT.md. It marks any missing run as MISSING, and it computes cost per passed task as total cost ÷ tasks passed.

## Tests (no API calls, no quota)
```bash
npm install
npm test                          # unit tests: policy, floors, cost model, signals, keys, traces
npx tsc --noEmit                  # type check
tests/integration/run.sh          # real Pi + plugin + a local mock provider
GEMINI_A=1 tests/integration/run.sh  # same, with model A speaking the Gemini API (B to A switch check)
GEMINI_A=1 MOCK_429=minute tests/integration/run.sh  # Gemini per-minute 429: waits, resends to the same model
MOCK_429=bare COPPERLINE_PIN=B AUTOSELECT=1 tests/integration/run.sh  # NVIDIA-style bare 429: waits, same model
GEMINI_A=1 MOCK_429=day tests/integration/run.sh  # A's per-day limit in Best: carries on on B (pinned A stops)
MOCK_SUBTASK=1 tests/integration/run.sh  # a sub-task that loops without progress is stopped; parent finishes
node --experimental-strip-types scripts/replay.ts policy/policy.yaml traces/Best/*/*.jsonl
```

## Decision engines
Two engines share one interface: `rules` and `logistic`. Neither uses an LLM. We did not use Jev or any hosted decision model, because free-tier quota was the binding limit and every engine call would have spent it. The brief allows this.

## Findings
Provider behaviour we found that the documentation does not make clear is collected in [FINDINGS.md](FINDINGS.md).

## Credits and what is ours
- `src/subtask.ts` `piInvocation()` follows the approach of Pi's `examples/extensions/subagent` (MIT, Earendil Works).
- The virtual-model routing pattern follows Pi's `examples/extensions/jev-router.ts` and `docs/virtual-models.md` (MIT). No code was copied from it.
- `harbor_adapter/copperline_pi.py` subclasses Harbor's Pi adapter (Apache-2.0) and adds only the plugin install step.
- Key rotation and 413/429/503 handling follow the tutors' "Free API keys menu" guide (10 Academy, 8 December 2026).
- Everything else is ours: policy, engines, cost model, signals, traces, receipt, `/route`, the sub-task spec, replay, and the tests. The code was written with Claude (Anthropic) as a coding agent and reviewed by Kenan.
- Third-party runtime dependency: `yaml` 2.9.0 (ISC).
