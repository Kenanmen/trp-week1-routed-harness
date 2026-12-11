# Failures

TEMPLATE, to be filled from the held-out runs only. Nothing below is a result yet.

Every failure of the plugin seen in the runs, each with the run it was seen in and the prediction it matches, where one fits.

## Failures seen

| # | What failed | Run (config / task id / trace file) | Matches prediction | Mechanism |
|---|---|---|---|---|
| 1 | _e.g. 429 stall: all NVIDIA keys cooling, OpenRouter free also out_ | _runs/Best/<id>/.../agent/copperline/<session>.jsonl, events `http-429`_ | _Sessions stall on rate-limit errors at the afternoon peak_ | _why it happened_ |

## Prediction outcomes

One row per prediction in PREDICTIONS.md (the 3 interim rows and the 7 rows of the 2026-12-11 addendum). Use the name exactly as written there. Outcome is 1 if it happened in the held-out runs and 0 if not. `scripts/brier.ts` reads this table.

| Prediction | Outcome (1/0) | Evidence | Why it did or did not happen |
|---|---|---|---|
| Routing was off, but the cheap model still ran | ? | | |
| Cache hit rate fell to zero overnight | ? | | |
| Sessions stall on rate-limit errors at the afternoon peak | ? | | |
| NVIDIA's free route rate-limits B and the router falls back to OpenRouter in at least one held-out run | ? | | |
| At least one call goes to the paid OpenRouter listing (actual spend > $0) | ? | | |
| B's reported cache hit rate is 0 across a whole run | ? | | |
| Best fails a held-out task that A passes | ? | | |
| The subtask tool is never called in any Best run | ? | | |
| The strong-call budget (40) or the $1 cost ceiling stops a step-up in at least one Best run | ? | | |
| The switch estimates miss the reported input cost by more than 50% on average in Best | ? | | |

Brier score: _run `node --experimental-strip-types scripts/brier.ts` once every outcome is 0 or 1, and paste the line it prints._

## Failures nobody predicted
_Each one, with its run and its mechanism._
